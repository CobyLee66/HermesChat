/**
 * ChatOverlays — 聊天弹层集合（顶栏菜单 / ModelPicker / 会话信息卡 / 重命名）。
 * 手机 ChatScreen 与桌面 ChatPane 共用；开关状态由调用方持有。
 */

import React, {useCallback, useEffect, useState} from 'react';
import {
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from 'react-native';

import {ModelPicker} from '../components/ModelPicker';
import {Colors} from '../components/theme';
import {useT} from '../i18n';
import {useChatStore} from '../store/chat';
import {alertError} from '../utils/alert';
import {deleteSessionFlow} from './sessionFlows';

export interface ChatOverlaysState {
  menuVisible: boolean;
  modelPickerVisible: boolean;
  infoVisible: boolean;
  renameVisible: boolean;
}

export function ChatOverlays({
  sessionId,
  profile,
  state,
  setState,
  showDetail,
  onToggleShowDetail,
  onSessionDeleted,
  onOpenSearch,
}: {
  sessionId: string;
  profile: string;
  state: ChatOverlaysState;
  setState: (patch: Partial<ChatOverlaysState>) => void;
  /** 是否显示工具调用/思考（菜单项展示切换文案） */
  showDetail: boolean;
  onToggleShowDetail: () => void;
  /** 会话被删除后调用（手机 goBack / 桌面关聊天列） */
  onSessionDeleted?: () => void;
  /** 打开顶部聊天记录搜索栏（foreign 只读会话历史完整，同样可用） */
  onOpenSearch?: () => void;
}) {
  const t = useT();
  const info = useChatStore(s => s.bySession[sessionId]?.info ?? null);
  // foreign 只读会话（未 resume 的 multiplex 大库行）：改名/删除 RPC 都够不到，
  // 菜单里隐藏这两项
  const foreign = useChatStore(s => s.bySession[sessionId]?.foreign ?? null);
  const currentTitle = useChatStore(s => s.bySession[sessionId]?.title ?? '');
  // 逐个 action 选择器（引用稳定）：全 store 订阅会让本组件在任意会话流式
  // 期间每 delta 重渲染，进而把内联回调打成新引用（ModelPicker 风暴根因）
  const switchModel = useChatStore(s => s.switchModel);
  const fetchModelOptions = useChatStore(s => s.fetchModelOptions);
  const setReasoningLevel = useChatStore(s => s.setReasoningLevel);
  const fetchReasoningLevel = useChatStore(s => s.fetchReasoningLevel);

  const [renameText, setRenameText] = useState<string | null>(null);

  useEffect(() => {
    setRenameText(null);
  }, [state.renameVisible, sessionId]);

  const openRename = useCallback(() => {
    setState({menuVisible: false, renameVisible: true});
  }, [setState]);

  const closeRename = useCallback(
    () => setState({renameVisible: false}),
    [setState],
  );

  const submitRename = useCallback(() => {
    const next = (renameText ?? currentTitle).trim();
    setState({renameVisible: false});
    if (!next) {
      return;
    }
    useChatStore
      .getState()
      .renameSession(sessionId, next)
      .catch(e =>
        alertError(t('session.renameFailed'), e instanceof Error ? e.message : String(e)),
      );
  }, [renameText, currentTitle, sessionId, setState, t]);

  const onDelete = useCallback(() => {
    setState({menuVisible: false});
    void (async () => {
      const current = useChatStore.getState().bySession[sessionId]?.title ?? '';
      const deleted = await deleteSessionFlow(profile, sessionId, current);
      if (deleted) {
        onSessionDeleted?.();
      }
    })();
  }, [sessionId, profile, setState, onSessionDeleted]);

  const usage = info?.usage;
  // total：本 gateway 进程累计 token（resume 历史会话后从 0 重计，服务端口径）
  const totalTokens = usage?.total ?? usage?.total_tokens;
  // context_*：模型上下文窗口占用，本进程至少跑过一轮后才出现
  const contextText =
    typeof usage?.context_max === 'number' && usage.context_max > 0
      ? `${usage?.context_used ?? 0} / ${usage.context_max}${
          typeof usage?.context_percent === 'number'
            ? t('chat.contextPercent', {percent: usage.context_percent})
            : ''
        }`
      : null;

  // 稳定引用：ModelPicker 打开期间父级重渲染不能产生新 load（弹层内 effect
  // 只按 visible 触发，这里再兜一层避免未来重构引入依赖回调的效应）
  const loadModelPicker = useCallback(
    () =>
      // 思考等级读取失败（老服务端无此 key）不拖垮整个面板，仅无当前态高亮
      Promise.all([
        fetchModelOptions(sessionId),
        fetchReasoningLevel(sessionId).catch(() => ''),
      ]).then(([models, reasoning]) => ({models, reasoning})),
    [sessionId, fetchModelOptions, fetchReasoningLevel],
  );

  return (
    <>
      {/* 顶栏菜单 */}
      <Modal
        visible={state.menuVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setState({menuVisible: false})}>
        <TouchableOpacity
          style={styles.menuBackdrop}
          activeOpacity={1}
          onPress={() => setState({menuVisible: false})}>
          <View style={styles.menu}>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setState({menuVisible: false, modelPickerVisible: true});
              }}>
              <Text style={styles.menuText}>{t('model.switchTitle')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setState({menuVisible: false, infoVisible: true});
              }}>
              <Text style={styles.menuText}>{t('chat.infoTitle')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setState({menuVisible: false});
                onOpenSearch?.();
              }}>
              <Text style={styles.menuText}>{t('chat.menuSearch')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setState({menuVisible: false});
                onToggleShowDetail();
              }}>
              <Text style={styles.menuText}>
                {showDetail ? t('chat.toggleDetailHide') : t('chat.toggleDetailShow')}
              </Text>
            </TouchableOpacity>
            {foreign ? null : (
              <>
                <TouchableOpacity style={styles.menuItem} onPress={openRename}>
                  <Text style={styles.menuText}>{t('chat.rename')}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.menuItem} onPress={onDelete}>
                  <Text style={styles.menuTextDanger}>{t('session.deleteTitle')}</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </TouchableOpacity>
      </Modal>

      <ModelPicker
        visible={state.modelPickerVisible}
        profile={profile}
        onClose={() => setState({modelPickerVisible: false})}
        load={loadModelPicker}
        onPick={(model, provider) => {
          switchModel(sessionId, model, provider).catch(e =>
            alertError(t('chat.switchFailed'), e instanceof Error ? e.message : String(e)),
          );
        }}
        onPickReasoning={level => {
          setReasoningLevel(sessionId, level).catch(e =>
            alertError(
              t('chat.reasoningSetFailed'),
              e instanceof Error ? e.message : String(e),
            ),
          );
        }}
      />

      {/* 会话信息弹层（数据来自 session.info 事件/create-resume 结果） */}
      <Modal
        visible={state.infoVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setState({infoVisible: false})}>
        <TouchableOpacity
          style={styles.menuBackdrop}
          activeOpacity={1}
          onPress={() => setState({infoVisible: false})}>
          <View style={styles.infoCard}>
            <Text style={styles.infoTitle}>{t('chat.infoTitle')}</Text>
            <InfoRow label={t('chat.infoModel')} value={info?.model || t('chat.unknown')} />
            <InfoRow
              label={t('chat.infoProvider')}
              value={info?.provider || t('chat.unknown')}
            />
            <InfoRow
              label={t('chat.infoTokenUsage')}
              value={
                totalTokens !== undefined
                  ? t('chat.tokenSessionTotal', {count: totalTokens})
                  : t('chat.unknown')
              }
            />
            {contextText ? (
              <InfoRow label={t('chat.infoContextWindow')} value={contextText} />
            ) : null}
            <InfoRow
              label={t('chat.infoWorkdir')}
              value={info?.cwd || t('chat.unknown')}
            />
            <InfoRow label={t('chat.infoBranch')} value={info?.branch || '—'} />
            <InfoRow label="Profile" value={info?.profile_name || profile} />
          </View>
        </TouchableOpacity>
      </Modal>

      {/* 重命名弹窗：session.title RPC 写形式，成功后头部/列表即时刷新（D032） */}
      <Modal
        visible={state.renameVisible}
        transparent
        animationType="fade"
        onRequestClose={closeRename}>
        <View style={styles.menuBackdrop}>
          {/*
           * 点卡片外收起。背景层与卡片做成兄弟节点而非包裹关系：RNW 的
           * onPress 由 DOM click 冒泡触发（调用于 click 目标的首个
           * PressResponder 祖先），卡片若嵌在背景 TouchableOpacity 内，
           * 点 TextInput 会先命中背景的 onPress 直接关弹窗（原生端
           * TextInput 抢占 responder 无此问题，故仅桌面/web 复现）。
           * 卡片显式 position 才能稳定压在 absoluteFill 背景层之上。
           */}
          <TouchableWithoutFeedback onPress={closeRename}>
            <View style={StyleSheet.absoluteFill} />
          </TouchableWithoutFeedback>
          <View style={[styles.infoCard, styles.modalCardOnTop]}>
            <Text style={styles.infoTitle}>{t('chat.rename')}</Text>
            <TextInput
              style={styles.renameInput}
              value={renameText ?? currentTitle}
              onChangeText={setRenameText}
              placeholder={t('chat.renamePlaceholder')}
              placeholderTextColor={Colors.textSecondary}
              autoFocus
              selectTextOnFocus
              onSubmitEditing={submitRename}
              returnKeyType="done"
            />
            <View style={styles.renameActions}>
              <TouchableOpacity
                style={styles.renameBtn}
                activeOpacity={0.8}
                onPress={closeRename}>
                <Text style={styles.renameBtnText}>{t('common.cancel')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.renameBtnPrimary}
                activeOpacity={0.8}
                onPress={submitRename}>
                <Text style={styles.renameBtnPrimaryText}>
                  {t('common.rename')}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

function InfoRow({label, value}: {label: string; value: string}) {
  return (
    <View style={styles.infoRow}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue} selectable numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  menuBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.3)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  menu: {
    backgroundColor: Colors.card,
    borderRadius: 12,
    minWidth: 200,
    overflow: 'hidden',
  },
  menuItem: {paddingVertical: 14, paddingHorizontal: 20},
  menuText: {fontSize: 15, color: Colors.text},
  menuTextDanger: {fontSize: 15, color: Colors.danger},
  infoCard: {
    backgroundColor: Colors.card,
    borderRadius: 12,
    padding: 18,
    minWidth: 280,
    maxWidth: '85%',
  },
  infoTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: Colors.text,
    marginBottom: 10,
  },
  infoRow: {flexDirection: 'row', marginVertical: 3},
  infoLabel: {width: 80, fontSize: 13, color: Colors.textSecondary},
  infoValue: {flex: 1, fontSize: 13, color: Colors.text},
  // 弹窗卡片与 absoluteFill 背景层是兄弟节点：web 上定位元素绘制层级高于
  // 普通流内元素，卡片显式 relative 才能稳定压在背景层之上（原生端无差异）
  modalCardOnTop: {position: 'relative'},
  renameInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
    borderRadius: 8,
    backgroundColor: Colors.bg,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    color: Colors.text,
    marginBottom: 14,
  },
  renameActions: {flexDirection: 'row', justifyContent: 'flex-end', gap: 10},
  renameBtn: {
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
  },
  renameBtnText: {fontSize: 14, color: Colors.textSecondary},
  renameBtnPrimary: {
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 18,
    backgroundColor: Colors.accent,
  },
  renameBtnPrimaryText: {fontSize: 14, color: '#FFFFFF', fontWeight: '600'},
});
