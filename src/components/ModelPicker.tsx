import React, {useEffect, useRef, useState} from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  useWindowDimensions,
  View,
} from 'react-native';

import type {LayoutChangeEvent} from 'react-native';
import type {ModelOptionsResult, ModelProviderRow} from '../rpc/types';
import {useT} from '../i18n';
import {useModelPreferencesStore} from '../store/modelPreferences';
import {
  nearestReasoningLevel,
  sameModelIdentity,
  supportedReasoningLevels,
} from '../utils/modelOptions';
import {Colors} from './theme';

export interface ModelPickerData {
  models: ModelOptionsResult;
  /** 当前生效思考等级（config.get reasoning 的 value；'' = 读取失败/老服务端） */
  reasoning: string;
}

interface PendingSelection {
  model: string;
  provider: string;
  reasoning: string;
}

interface Props {
  visible: boolean;
  profile: string;
  onClose: () => void;
  load: () => Promise<ModelPickerData>;
  onPick: (model: string, provider: string) => void;
  onPickReasoning: (level: string) => void;
}

/** 模型与思考等级的两步选择；收藏和 profile 默认值只写本地偏好。 */
export function ModelPicker({
  visible,
  profile,
  onClose,
  load,
  onPick,
  onPickReasoning,
}: Props) {
  const [data, setData] = useState<ModelPickerData | null>(null);
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const centered = Platform.OS === 'web';

  const loadRef = useRef(load);
  loadRef.current = load;
  const seqRef = useRef(0);
  const committedRef = useRef(false);

  useEffect(() => {
    if (!visible) {
      return;
    }
    committedRef.current = false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    loadRef
      .current()
      .then(d => {
        if (seqRef.current === seq) {
          setData(d);
          setPending({
            model: d.models.model ?? '',
            provider: d.models.provider ?? '',
            reasoning: d.reasoning,
          });
        }
      })
      .catch(e => {
        if (seqRef.current === seq) {
          setError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (seqRef.current === seq) {
          setLoading(false);
        }
      });
  }, [visible]);

  const rows = (data?.models.providers ?? []).filter(
    p => (p.models?.length ?? 0) > 0 || p.is_current,
  );
  const providers = [
    ...rows.filter(p => p.is_user_defined),
    ...rows.filter(p => !p.is_user_defined),
  ];

  const selectModel = (model: string, provider: string) =>
    setPending(p => {
      if (!p || !data) {
        return p;
      }
      const levels = supportedReasoningLevels(data.models, provider, model);
      return {
        ...p,
        model,
        provider,
        reasoning: nearestReasoningLevel(p.reasoning, levels),
      };
    });
  const selectReasoning = (reasoning: string) =>
    setPending(p => (p ? {...p, reasoning} : p));

  const canConfirm = !loading && !error && data !== null && pending !== null;

  const confirm = () => {
    if (committedRef.current || !data || !pending) {
      return;
    }
    committedRef.current = true;
    const modelChanged =
      pending.model !== (data.models.model ?? '') ||
      pending.provider !== (data.models.provider ?? '');
    if (modelChanged) {
      onPick(pending.model, pending.provider);
    }
    if (pending.reasoning !== data.reasoning) {
      onPickReasoning(pending.reasoning);
    }
    onClose();
  };

  const body = (
    <ListBody
      models={data?.models ?? null}
      providers={providers}
      profile={profile}
      pending={pending}
      loading={loading}
      error={error}
      canConfirm={canConfirm}
      onSelectModel={selectModel}
      onSelectReasoning={selectReasoning}
      onConfirm={confirm}
      onCancel={onClose}
    />
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType={centered ? 'fade' : 'slide'}
      onRequestClose={onClose}>
      {centered ? (
        <View style={styles.centerBackdrop}>
          <TouchableWithoutFeedback onPress={onClose}>
            <View style={StyleSheet.absoluteFill} />
          </TouchableWithoutFeedback>
          <View style={[styles.card, styles.centerCard, styles.modalCardOnTop]}>
            {body}
          </View>
        </View>
      ) : (
        <>
          <TouchableOpacity style={styles.backdrop} activeOpacity={1} onPress={onClose} />
          <View style={styles.sheet}>
            <View style={styles.handle} />
            {body}
          </View>
        </>
      )}
    </Modal>
  );
}

function ListBody({
  models,
  providers,
  profile,
  pending,
  loading,
  error,
  canConfirm,
  onSelectModel,
  onSelectReasoning,
  onConfirm,
  onCancel,
}: {
  models: ModelOptionsResult | null;
  providers: ModelProviderRow[];
  profile: string;
  pending: PendingSelection | null;
  loading: boolean;
  error: string | null;
  canConfirm: boolean;
  onSelectModel: (model: string, provider: string) => void;
  onSelectReasoning: (level: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const {width: windowWidth} = useWindowDimensions();
  const compact = windowWidth < 640;
  const compactButtonWidthsRef = useRef<Partial<Record<'set' | 'clear', number>>>({});
  const [compactButtonWidth, setCompactButtonWidth] = useState<number | null>(null);
  const onCompactButtonLayout = (key: 'set' | 'clear', event: LayoutChangeEvent) => {
    if (!compact) {
      return;
    }
    compactButtonWidthsRef.current[key] = Math.ceil(event.nativeEvent.layout.width);
    const width = Math.max(...Object.values(compactButtonWidthsRef.current));
    setCompactButtonWidth(previous => (previous === width ? previous : width));
  };
  const favorites = useModelPreferencesStore(s => s.favorites);
  const defaultSelection = useModelPreferencesStore(
    s => s.defaultsByProfile[profile] ?? null,
  );
  const toggleFavorite = useModelPreferencesStore(s => s.toggleFavorite);
  const setDefault = useModelPreferencesStore(s => s.setDefault);
  const clearDefault = useModelPreferencesStore(s => s.clearDefault);
  const levels =
    models && pending
      ? supportedReasoningLevels(models, pending.provider, pending.model)
      : [];
  const favoriteRows = favorites.flatMap(identity => {
    const provider = models?.providers.find(p => p.slug === identity.provider);
    return provider?.models.includes(identity.model)
      ? [{identity, provider}]
      : [];
  });

  const saveDefault = () => {
    if (!canConfirm || !models || !pending || !pending.model || !pending.provider) {
      return;
    }
    const reasoning = nearestReasoningLevel(pending.reasoning, levels);
    if (reasoning !== pending.reasoning) {
      onSelectReasoning(reasoning);
    }
    setDefault(profile, {...pending, reasoning});
  };
  const isDefault = Boolean(
    defaultSelection &&
      pending &&
      sameModelIdentity(defaultSelection, pending) &&
      defaultSelection.reasoning === pending.reasoning,
  );

  return (
    <>
      <Text style={styles.title}>{t('model.switchTitle')}</Text>
      {loading ? (
        <ActivityIndicator style={styles.loading} color={Colors.accent} />
      ) : error ? (
        <Text style={styles.error}>{t('model.loadFailed', {error})}</Text>
      ) : (
        <>
          <View style={styles.reasoningPanel} testID="model-reasoning-panel">
            <View style={styles.sectionHeadingRow}>
              <Text style={styles.sectionTitle}>{t('model.reasoningTitle')}</Text>
              <Text style={styles.reasoningModel} numberOfLines={1}>
                {pending?.model ?? ''}
              </Text>
            </View>
            <View style={styles.chipRow}>
              {levels.map(level => {
                const active = level === pending?.reasoning;
                return (
                  <TouchableOpacity
                    key={level}
                    testID={`reasoning-chip-${level}`}
                    accessibilityRole="button"
                    accessibilityState={{selected: active}}
                    style={[styles.chip, active ? styles.chipActive : null]}
                    onPress={() => onSelectReasoning(level)}>
                    <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                      {level}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>

          <ScrollView style={styles.list} testID="model-options-scroll">
            {favoriteRows.length > 0 ? (
              <View style={styles.modelSection}>
                <Text style={styles.providerHeader}>{t('model.favoritesTitle')}</Text>
                {favoriteRows.map(({identity, provider}) => (
                  <ModelRow
                    key={`${identity.provider}/${identity.model}`}
                    provider={provider}
                    model={identity.model}
                    selected={
                      pending?.model === identity.model &&
                      pending?.provider === identity.provider
                    }
                    favorite
                    favoriteSection
                    onSelect={onSelectModel}
                    onToggleFavorite={toggleFavorite}
                  />
                ))}
              </View>
            ) : null}

            {providers.map(provider => (
              <View key={provider.slug} style={styles.modelSection}>
                <Text style={styles.providerHeader}>
                  {provider.name}
                  {provider.is_current ? t('chat.currentModel') : ''}
                </Text>
                {(provider.models ?? []).slice(0, 30).map(model => (
                  <ModelRow
                    key={`${provider.slug}/${model}`}
                    provider={provider}
                    model={model}
                    selected={pending?.model === model && pending?.provider === provider.slug}
                    favorite={favorites.some(
                      row => row.provider === provider.slug && row.model === model,
                    )}
                    onSelect={onSelectModel}
                    onToggleFavorite={toggleFavorite}
                  />
                ))}
                {(provider.total_models ?? 0) > (provider.models?.length ?? 0) ? (
                  <Text style={styles.more}>
                    {t('model.more', {count: provider.total_models ?? 0})}
                  </Text>
                ) : null}
              </View>
            ))}
            {providers.length === 0 ? (
              <Text style={styles.error}>{t('model.empty')}</Text>
            ) : null}
          </ScrollView>
        </>
      )}
      <View
        style={[styles.footer, compact ? styles.footerCompact : null]}
        testID="model-picker-footer">
        <View
          style={[
            styles.footerDefaultGroup,
            compact ? styles.footerDefaultGroupCompact : null,
          ]}
          testID="model-default-footer">
          <View
            style={[
              styles.footerDefaultButtons,
              compact ? styles.footerDefaultButtonsCompact : null,
            ]}
            testID="model-default-actions">
            <TouchableOpacity
              testID="model-set-default"
              accessibilityRole="button"
              style={[
                styles.footerDefaultButton,
                isDefault ? styles.footerDefaultButtonSaved : null,
                compact ? styles.footerDefaultButtonCompact : null,
                compact && compactButtonWidth !== null
                  ? {width: compactButtonWidth}
                  : null,
                !canConfirm || !pending?.model || !pending.provider
                  ? styles.defaultButtonDisabled
                  : null,
              ]}
              disabled={!canConfirm || !pending?.model || !pending.provider}
              onLayout={event => onCompactButtonLayout('set', event)}
              onPress={saveDefault}>
              <Text
                numberOfLines={1}
                style={[
                  styles.footerDefaultButtonText,
                  isDefault ? styles.footerDefaultButtonTextSaved : null,
                ]}>
                {t(isDefault ? 'model.defaultSaved' : 'model.setDefault')}
              </Text>
            </TouchableOpacity>
            {defaultSelection ? (
              <TouchableOpacity
                testID="model-clear-default"
                accessibilityRole="button"
                accessibilityLabel={t('model.clearDefault')}
                style={[
                  styles.footerDefaultButton,
                  compact ? styles.footerDefaultButtonCompact : null,
                  compact && compactButtonWidth !== null
                    ? {width: compactButtonWidth}
                    : null,
                  !canConfirm || !pending?.model || !pending.provider
                    ? styles.defaultButtonDisabled
                    : null,
                ]}
                disabled={!canConfirm || !pending?.model || !pending.provider}
                onLayout={event => onCompactButtonLayout('clear', event)}
                onPress={() => clearDefault(profile)}>
                <Text numberOfLines={1} style={styles.footerDefaultButtonText}>
                  {t('model.clearDefault')}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
          <Text
            style={[
              styles.footerDefaultText,
              compact ? styles.footerDefaultTextCompact : null,
            ]}
            numberOfLines={2}
            testID="model-default-summary">
            {defaultSelection
              ? t('model.defaultSummary', {
                  model: defaultSelection.model,
                  reasoning: defaultSelection.reasoning,
                })
              : t('model.defaultInherited')}
          </Text>
        </View>
        <View
          style={[styles.footerActions, compact ? styles.footerActionsCompact : null]}
          testID="model-picker-actions">
          <TouchableOpacity
            testID="model-picker-cancel"
            style={styles.footerBtn}
            activeOpacity={0.8}
            onPress={onCancel}>
            <Text style={styles.footerBtnText}>{t('common.cancel')}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="model-picker-confirm"
            style={[styles.footerBtnPrimary, canConfirm ? null : styles.footerBtnPrimaryDisabled]}
            activeOpacity={0.8}
            disabled={!canConfirm}
            onPress={onConfirm}>
            <Text style={styles.footerBtnPrimaryText}>{t('common.ok')}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </>
  );
}

function ModelRow({
  provider,
  model,
  selected,
  favorite,
  favoriteSection = false,
  onSelect,
  onToggleFavorite,
}: {
  provider: ModelProviderRow;
  model: string;
  selected: boolean;
  favorite: boolean;
  favoriteSection?: boolean;
  onSelect: (model: string, provider: string) => void;
  onToggleFavorite: (provider: string, model: string) => void;
}) {
  const t = useT();
  return (
    <View style={[styles.modelRow, selected ? styles.modelRowSelected : null]}>
      <TouchableOpacity
        testID={`${favoriteSection ? 'favorite-' : ''}model-row-${provider.slug}/${model}`}
        accessibilityRole="button"
        accessibilityState={{selected}}
        style={styles.modelSelect}
        onPress={() => onSelect(model, provider.slug)}>
        <Text style={[styles.modelName, selected ? styles.modelSelected : null]}>
          {model}
        </Text>
        {selected ? <Text style={styles.check}>✓</Text> : null}
      </TouchableOpacity>
      <TouchableOpacity
        testID={`${favoriteSection ? 'favorite-' : ''}model-favorite-${provider.slug}/${model}`}
        accessibilityRole="button"
        accessibilityLabel={t(favorite ? 'model.favoriteRemove' : 'model.favoriteAdd', {
          model,
        })}
        style={styles.favoriteButton}
        hitSlop={6}
        onPress={() => onToggleFavorite(provider.slug, model)}>
        <Text style={[styles.favoriteIcon, favorite ? styles.favoriteIconActive : null]}>
          {favorite ? '★' : '☆'}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {flex: 1, backgroundColor: 'rgba(0,0,0,0.35)'},
  centerBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  card: {backgroundColor: Colors.card, paddingBottom: 16},
  centerCard: {
    borderRadius: 12,
    width: 560,
    maxWidth: '90%',
    maxHeight: '80%',
    overflow: 'hidden',
  },
  modalCardOnTop: {position: 'relative'},
  sheet: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    maxHeight: '82%',
    paddingBottom: 16,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.border,
    marginTop: 8,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    color: Colors.text,
    textAlign: 'center',
    paddingVertical: 12,
  },
  loading: {marginVertical: 48},
  error: {
    color: Colors.danger,
    textAlign: 'center',
    marginVertical: 20,
    paddingHorizontal: 16,
  },
  reasoningPanel: {
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
    backgroundColor: Colors.card,
  },
  sectionHeadingRow: {flexDirection: 'row', alignItems: 'center', gap: 10},
  sectionTitle: {fontSize: 13, fontWeight: '600', color: Colors.textSecondary},
  reasoningModel: {flex: 1, fontSize: 12, color: Colors.textSecondary, textAlign: 'right'},
  chipRow: {flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10},
  chip: {
    minHeight: 36,
    justifyContent: 'center',
    borderRadius: 18,
    paddingVertical: 7,
    paddingHorizontal: 13,
    backgroundColor: Colors.fillSubtle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.fillBorder,
  },
  chipActive: {backgroundColor: Colors.accent, borderColor: Colors.accent},
  chipText: {fontSize: 13, color: Colors.text},
  chipTextActive: {color: '#FFFFFF', fontWeight: '600'},
  list: {flexShrink: 1, paddingHorizontal: 16},
  footerDefaultGroup: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    flexGrow: 1,
    flexShrink: 1,
  },
  footerDefaultButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  footerDefaultButtonsCompact: {alignSelf: 'center', flexWrap: 'nowrap'},
  footerDefaultGroupCompact: {
    width: '100%',
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  footerDefaultButton: {
    minHeight: 36,
    justifyContent: 'center',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: Colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.accent,
  },
  footerDefaultButtonCompact: {
    flexShrink: 0,
    minWidth: 0,
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  footerDefaultButtonSaved: {backgroundColor: Colors.fill, borderColor: Colors.border},
  footerDefaultButtonText: {fontSize: 12, color: Colors.accentDark, fontWeight: '600'},
  footerDefaultButtonTextSaved: {color: Colors.textSecondary},
  footerDefaultText: {
    flexShrink: 1,
    maxWidth: 230,
    fontSize: 11,
    lineHeight: 16,
    color: Colors.textSecondary,
  },
  footerDefaultTextCompact: {width: '100%', maxWidth: '100%', marginTop: 2},
  defaultButtonDisabled: {opacity: 0.45},
  modelSection: {marginTop: 8},
  providerHeader: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.textSecondary,
    marginTop: 8,
    marginBottom: 4,
    paddingHorizontal: 4,
  },
  modelRow: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    paddingLeft: 4,
  },
  modelRowSelected: {backgroundColor: Colors.fill},
  modelSelect: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 6,
  },
  modelName: {fontSize: 15, color: Colors.text, flex: 1},
  modelSelected: {color: Colors.accentDark, fontWeight: '600'},
  check: {color: Colors.accentDark, fontSize: 15, marginLeft: 8},
  favoriteButton: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  favoriteIcon: {fontSize: 22, color: Colors.textSecondary},
  favoriteIconActive: {color: Colors.favorite},
  more: {fontSize: 12, color: Colors.textSecondary, paddingHorizontal: 8, paddingBottom: 6},
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    marginTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: Colors.border,
  },
  footerCompact: {flexDirection: 'column', alignItems: 'stretch'},
  footerActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginLeft: 'auto',
  },
  footerActionsCompact: {alignSelf: 'flex-end'},
  footerBtn: {
    minHeight: 38,
    justifyContent: 'center',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
  },
  footerBtnText: {fontSize: 14, color: Colors.textSecondary},
  footerBtnPrimary: {
    minHeight: 38,
    justifyContent: 'center',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 18,
    backgroundColor: Colors.accent,
  },
  footerBtnPrimaryDisabled: {opacity: 0.45},
  footerBtnPrimaryText: {fontSize: 14, color: '#FFFFFF', fontWeight: '600'},
});
