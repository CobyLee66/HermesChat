/**
 * sessionFlows — 会话打开/新建的业务流程（手机 SessionListScreen 与桌面
 * 会话列共用）。只做 store 操作与 foreign/fork 分流，不碰导航：
 * 成功后返回 {sessionId, title}，由调用方决定导航（手机 push / 桌面选中）。
 */

import {t} from '../i18n';
import {getRpc} from '../rpc/runtime';
import {
  fetchCanonicalInitialPage,
  fetchTranscriptPage,
  OLDER_TRANSCRIPT_LIMIT,
} from '../rpc/transcript';
import type {SessionResumeResult} from '../rpc/types';
import {getExecRemote} from '../ssh/execRemote';
import {fetchRemoteHistory} from '../ssh/remoteHistory';
import {useChatStore, type AttachOptions} from '../store/chat';
import {useConnectionStore} from '../store/connection';
import {getFork} from '../store/forkMap';
import {useProfilesStore} from '../store/profiles';
import {useSessionsStore} from '../store/sessions';
import {alertError, confirmDialog} from '../utils/alert';
import type {SessionListRow} from '../rpc/types';

export interface OpenedSession {
  sessionId: string;
  title: string;
}

/**
 * 连接类错误（客户端侧瞬时失败，非服务端 RpcError）：
 * WS 断开 reject 的 "connection lost: …"、未连接时的 "not connected" /
 * "rpc not connected"（rpc/client.ts 与 rpc/runtime.ts 的明文约定）。
 */
function isConnectionError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return (
    m.startsWith('connection lost') ||
    m === 'not connected' ||
    m === 'rpc not connected'
  );
}

/**
 * 「state=ready 但 WS 恰好死亡」（1006 等异常关闭）竞态：入口 waitReady 放行后
 * RPC 才撞上断线。等重连就绪重试一次；仍失败才抛给调用方弹错。
 */
async function retryOnConnectionLost<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isConnectionError(e)) {
      throw e;
    }
    await useConnectionStore.getState().waitReady();
    return fn();
  }
}

/** 新建会话（session.create + chat store attach）。 */
export async function createSessionFlow(profile: string): Promise<OpenedSession> {
  // 点击瞬间可能正处断线重连窗口（回前台探活判死 / WS 被后台掐断）：
  // 等连接就绪再发 RPC，否则偶发 "rpc not connected"
  await useConnectionStore.getState().waitReady();
  const result = await retryOnConnectionLost(() =>
    useSessionsStore.getState().create(profile),
  );
  useChatStore.getState().attach(result.session_id, {
    messages: result.messages ?? [],
    info: result.info,
    profile,
    storedSessionId: result.stored_session_id,
    title: t('session.newTitle'),
    // 空会话标记：服务端首次 prompt.submit 前不落库，等待期间被回收的话
    // resume 必 4007 且列表不可见——发送时允许自愈路径「重建会话」
    pendingFirstSubmit: true,
  });
  return {sessionId: result.session_id, title: t('session.newTitle')};
}

/**
 * own 会话（含 foreign 已派生的 fork）的 resume + 首屏历史装配。
 * canonical 用 omit_messages:true 轻量 resume（只挂载订阅、拿挂起交互与围栏），
 * 紧接 session.transcript 拉最近一页显示行；旧 standalone 保持原全量 resume。
 */
async function openLiveSession(
  profile: string,
  targetId: string,
  storedFallback: string,
  title: string,
  placeholderKey: string,
  hasPlaceholder: boolean,
): Promise<OpenedSession> {
  const chat = useChatStore.getState();
  const rpc = getRpc();

  if (rpc.isCanonical) {
    const result = await retryOnConnectionLost(() =>
      rpc.call<SessionResumeResult>('session.resume', {
        session_id: targetId,
        profile,
        cols: 100,
        omit_messages: true,
        display_projection: false,
      }),
    );
    const liveSid = result.session_id;
    // resume 订阅在服务端已生效：立刻把 liveSid 纳入事件缓冲，再拉首页历史
    chat.bindSessionOpenSid(placeholderKey, liveSid);
    const page = await fetchCanonicalInitialPage(rpc, profile, targetId);
    const attachOpts: AttachOptions = {
      messages: page.messages,
      info: result.info,
      profile,
      storedSessionId: result.stored_session_id ?? storedFallback,
      title,
      pendingApprovals: result.pending_approval,
      pendingClarifies: result.pending_clarify,
      running: result.running,
      inflight: result.inflight,
      historyCursor: page.nextCursor,
      historySessionId: targetId,
    };
    if (hasPlaceholder) {
      chat.completeSessionOpen(placeholderKey, liveSid, attachOpts);
    } else {
      chat.attach(liveSid, attachOpts);
    }
    chat.syncSessionInfo(liveSid).catch(() => {});
    return {sessionId: liveSid, title};
  }

  const result = await retryOnConnectionLost(() =>
    useSessionsStore.getState().resume(profile, targetId),
  );
  const liveSid = result.session_id;
  const attachOpts: AttachOptions = {
    messages: result.messages ?? [],
    info: result.info,
    profile,
    storedSessionId: result.stored_session_id ?? storedFallback,
    title,
    pendingApprovals: result.pending_approval,
    pendingClarifies: result.pending_clarify,
    // turn 进行中（如 cron/QQ 侧发起的回合）：恢复流式尾部实时续流
    running: result.running,
    inflight: result.inflight,
    historyCursor: null,
  };
  if (hasPlaceholder) {
    chat.completeSessionOpen(placeholderKey, liveSid, attachOpts);
  } else {
    chat.attach(liveSid, attachOpts);
  }
  chat.syncSessionInfo(liveSid).catch(() => {});
  return {sessionId: liveSid, title};
}

/**
 * 打开已有会话。foreign 会话（multiplex 大库，物理不在本 profile 库）：
 * 有 fork 记录 → fork 是 own 会话，走正常 resume；否则不 resume（避免错
 * 人格 agent），经 SSH exec 只读 sqlite 展示，首次发送时再派生。
 *
 * opts.placeholderKey：调用方已用 beginOpenSession 建占位状态并先跳页时传入，
 * 完成后经 completeSessionOpen 迁移 key（或原地更新）并关闭加载态。
 */
export async function openSessionFlow(
  profile: string,
  row: SessionListRow,
  opts?: {placeholderKey?: string},
): Promise<OpenedSession> {
  // 点击瞬间可能正处断线重连窗口（回前台探活判死 / WS 被后台掐断）：
  // 等连接就绪再发 RPC，否则偶发 "rpc not connected"（再点才好的根因）
  await useConnectionStore.getState().waitReady();
  const title = row.title || t('chat.defaultTitle');
  const placeholderKey = opts?.placeholderKey ?? row.id;
  const hasPlaceholder =
    opts?.placeholderKey !== undefined &&
    useChatStore.getState().bySession[placeholderKey]?.historyLoading === true;

  if (row.namespaced && row.hostProfile && row.hostProfile !== profile) {
    const fork = await getFork(row.id, profile);
    if (fork) {
      return openLiveSession(
        profile,
        fork.forkId,
        fork.forkId,
        title,
        placeholderKey,
        hasPlaceholder,
      );
    }
    const exec = getExecRemote();
    const hostPath = useProfilesStore
      .getState()
      .list.find(p => p.name === row.hostProfile)?.path;
    if (!exec || !hostPath) {
      throw new Error(t('chat.sshRequiredForHistory'));
    }
    const messages = await fetchRemoteHistory(exec, `${hostPath}/state.db`, row.id);
    const attachOpts: AttachOptions = {
      messages,
      profile,
      storedSessionId: row.id,
      title,
      foreign: {originId: row.id, hostProfile: row.hostProfile},
      historyCursor: null,
    };
    if (hasPlaceholder) {
      useChatStore.getState().completeSessionOpen(placeholderKey, row.id, attachOpts);
    } else {
      useChatStore.getState().attach(row.id, attachOpts);
    }
    return {sessionId: row.id, title};
  }

  return openLiveSession(
    profile,
    row.id,
    row.id,
    title,
    placeholderKey,
    hasPlaceholder,
  );
}

function startOpenAt(
  profile: string,
  row: SessionListRow,
  placeholderKey: string,
): OpenedSession {
  const title = row.title || t('chat.defaultTitle');
  const foreign =
    row.namespaced && row.hostProfile && row.hostProfile !== profile
      ? {originId: row.id, hostProfile: row.hostProfile}
      : null;
  useChatStore.getState().beginSessionOpen(placeholderKey, {
    profile,
    storedSessionId: row.id,
    title,
    foreign,
  });
  const task = openSessionFlow(profile, row, {placeholderKey});
  useChatStore.getState().trackSessionOpenPromise(
    placeholderKey,
    task.then(opened => opened.sessionId),
  );
  task.catch(e => {
    useChatStore
      .getState()
      .failSessionOpen(placeholderKey, e instanceof Error ? e.message : String(e));
  });
  return {sessionId: placeholderKey, title};
}

/**
 * 列表点击会话的乐观入口：同步写入加载占位并立即返回（调用方直接导航），
 * 后台并行完成 resume + 首屏历史后再落到聊天 store。
 */
export function beginOpenSession(
  profile: string,
  row: SessionListRow,
): OpenedSession {
  return startOpenAt(profile, row, row.id);
}

/** 聊天页内「加载失败 → 重试」：沿用原占位 key 重新发起打开。 */
export function retrySessionOpen(key: string): void {
  const st = useChatStore.getState().bySession[key];
  if (!st || !st.profile || st.historyLoading) {
    return;
  }
  const id = st.storedSessionId || key;
  const row: SessionListRow = {
    id,
    title: st.title || '',
    preview: '',
    started_at: 0,
    message_count: 0,
    source: '',
    ...(st.foreign
      ? {namespaced: true, hostProfile: st.foreign.hostProfile}
      : {}),
  };
  startOpenAt(st.profile, row, key);
}

/** 向上滚到已加载历史顶端时加载更早一页（session.transcript cursor 翻页）。 */
export async function loadOlderSessionMessages(
  sessionId: string,
): Promise<void> {
  const st = useChatStore.getState().bySession[sessionId];
  if (
    !st ||
    st.loadingOlder ||
    st.historyLoading ||
    !st.historyCursor ||
    !st.profile
  ) {
    return;
  }
  const rpc = getRpc();
  if (!rpc.isCanonical) {
    return;
  }
  const transcriptSessionId =
    st.historySessionId || st.storedSessionId || sessionId;
  useChatStore.getState().setOlderLoading(sessionId, true);
  try {
    const page = await fetchTranscriptPage(rpc, st.profile, transcriptSessionId, {
      limit: OLDER_TRANSCRIPT_LIMIT,
      cursor: st.historyCursor,
    });
    useChatStore
      .getState()
      .applyOlderPage(
        sessionId,
        page.messages,
        page.nextCursor,
        page.reset,
      );
  } catch {
    useChatStore.getState().setOlderLoading(sessionId, false);
  }
}

/** 删除会话（确认框 → remove），返回是否已删除（确认取消/失败均 false）。 */
export async function deleteSessionFlow(
  profile: string,
  sessionId: string,
  title: string,
): Promise<boolean> {
  const ok = await confirmDialog(
    t('session.deleteTitle'),
    t('session.deleteConfirm', {name: title || t('session.untitled')}),
  );
  if (!ok) {
    return false;
  }
  // 确认框停留期间可能断线（用户犹豫时 App 切后台高发）：同 openSessionFlow
  try {
    await useConnectionStore.getState().waitReady();
    await useSessionsStore.getState().remove(profile, sessionId);
  } catch (e) {
    alertError(t('session.deleteFailed'), e instanceof Error ? e.message : String(e));
    return false;
  }
  return true;
}
