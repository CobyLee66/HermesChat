/**
 * 聊天 store：每 session 的 TimelineItem[]、流式更新、审批卡状态。
 * 聚合器实例放模块级 Map（非响应式），zustand 里存快照引用驱动渲染。
 */

import {AppState} from 'react-native';
import {create} from 'zustand';

import {TimelineAggregator, type InflightSnapshot} from '../rpc/aggregator';
import {RpcError} from '../rpc/client';
import {getRpc} from '../rpc/runtime';
import {
  executeSlash,
  looksLikeSlashCommand,
  parseReasoningLevelArg,
  parseSlash,
} from '../rpc/slash';
import {t} from '../i18n';
import type {
  ApprovalChoice,
  ApprovalRequestPayload,
  ClarifyRequestPayload,
  FileAttachResult,
  ImageAttachResult,
  ModelOptionsResult,
  OneOrMany,
  ProjectedMessage,
  SessionCreateResult,
  SessionInfoPayload,
  SessionResumeResult,
  TimelineItem,
  UsageInfo,
} from '../rpc/types';
import {getExecRemote} from '../ssh/execRemote';
import {fetchRemoteHistory, toSeedMessages} from '../ssh/remoteHistory';
import {dlog} from '../utils/desktopLog';
import {useDraftStore} from './drafts';
import {getFork, setFork} from './forkMap';
import {useQueuedPromptsStore} from './queuedPrompts';
import {sessionIdentityFor} from './sessionIdentity';
import {useProfilesStore} from './profiles';
import {useSessionsStore} from './sessions';
import {
  prepareImageForUpload,
  prepareOriginalImageForUpload,
  readFileAsDataUrl,
} from '../utils/media';

/** 已 attach 到 session、待下一条 prompt 带上的图片。 */
export interface PendingAttachment {
  /** gateway 侧绝对路径（image.attach_bytes 返回） */
  path: string;
  /** 原始文件或压缩产物的本地 URI（待发横条预览与自愈重传） */
  localUri: string;
  name: string;
  /** true = 原图直读上传；缺省/false = 2048 JPEG 80 压缩 */
  original?: boolean;
}

export interface SessionChatState {
  items: TimelineItem[];
  /**
   * 会话标题（本地已知的最新值）。undefined = 未知（头部回退到路由参数）。
   * 来源：attach 种子 / session.title 事件（首轮自动命名）/ session.info
   * 事件 / /title 命令后主动读回（见 refreshTitle）。
   */
  title?: string;
  /** 最近一次 status.update（状态条） */
  status: {kind: string; text: string} | null;
  /** 最近一次 thinking.delta 占位（busy 指示器文本，空串已清除时为 null） */
  thinkingHint: string | null;
  info: SessionInfoPayload | null;
  /** turn 进行中（message.start ~ message.complete/error） */
  busy: boolean;
  /** 所属 profile（resume 需要） */
  profile: string;
  /** 持久化会话 id（session.resume 用它；live sid 可能变） */
  storedSessionId: string;
  /** 重连后 resume 失败标记（UI 提示重进） */
  resumeFailed?: boolean;
  /**
   * live sid 已被服务端回收（session.reclaimed 广播 / 空会话 resume 4007）。
   * 不直接打扰 UI：下次发送走自愈（resume / 空会话重建）后再提交。
   */
  staleLive?: boolean;
  /**
   * createSessionFlow 新建、尚未成功发出过 prompt 的空会话。限定「发送时
   * 重建会话」自愈只作用于这类会话——服务端空会话在首次 prompt.submit 前
   * 不落库，被回收后 resume 必 4007 且 session.list 看不见（重进无门）；
   * 有库行的会话不允许重建，防止误复活他端已删除的会话。
   */
  pendingFirstSubmit?: boolean;
  /**
   * foreign 只读视图：multiplex 大库里归属本 profile、但物理在其它库的会话。
   * 不 resume（避免错人格 agent），历史经 SSH exec 只读 sqlite 展示；
   * 首次发送时派生（session.create parent_session_id）到当前 profile。
   */
  foreign?: {originId: string; hostProfile: string} | null;
  /** 派生进行中（fork-on-send） */
  forking?: boolean;
  /** 已派生迁移：本 key 的会话已迁到新的 own 会话 sid（UI 据此换路由） */
  migratedTo?: string;
  /** 首次打开会话的历史尚未就绪（UI 显示加载态；有缓存 items 时也可只显示顶部细条） */
  historyLoading?: boolean;
  /** 首次打开失败原因（items 为空时 UI 显示错误 + 重试，不再静默白屏） */
  historyError?: string | null;
  /** session.transcript 向更早翻页的 next_cursor（null/缺省 = 无更早页或非分页会话） */
  historyCursor?: string | null;
  /** 发起 session.transcript 用的 session_id 字符串（游标绑定校验要求翻页保持一致） */
  historySessionId?: string;
  /** 正在加载更早一页历史 */
  loadingOlder?: boolean;
  /** 待发送图片（已上传到 gateway，随下一条 prompt 进上下文） */
  pendingAttachments: PendingAttachment[];
}

const EMPTY: SessionChatState = {
  items: [],
  status: null,
  thinkingHint: null,
  info: null,
  busy: false,
  profile: '',
  storedSessionId: '',
  foreign: null,
  pendingAttachments: [],
};

const aggregators = new Map<string, TimelineAggregator>();

// ─── 乐观打开会话（先跳页显示加载态，后台轻量 resume + 分页拉历史） ──────────
interface OpenEventBuffer {
  events: Array<{type: string; payload: unknown}>;
  /** 共享同一缓冲的 key（占位 key 与 resume 学到的 live sid） */
  keys: Set<string>;
}
/** session key → 打开期间暂存的实时事件（hydrate 完成后按序重放，防被快照覆盖） */
const openEventBuffers = new Map<string, OpenEventBuffer>();
/** 占位 key → 打开 Promise（加载期间用户点发送时先等它拿到真实会话 key 再提交） */
const openPromises = new Map<string, Promise<string>>();
/** 当前有聊天视图挂载的 session key 引用计数（重连只需重挂这些会话，不风暴 resume 历史会话） */
const mountedChatCounts = new Map<string, number>();

/** 当前挂载中的聊天会话 key 列表（SshManager 重连恢复用）。 */
export function getMountedChatSids(): string[] {
  return [...mountedChatCounts.keys()];
}

function dropOpenBuffer(key: string): OpenEventBuffer | null {
  const buf = openEventBuffers.get(key);
  if (!buf) {
    return null;
  }
  for (const k of buf.keys) {
    openEventBuffers.delete(k);
  }
  return buf;
}

function aggFor(sid: string): TimelineAggregator {
  let agg = aggregators.get(sid);
  if (!agg) {
    agg = new TimelineAggregator();
    aggregators.set(sid, agg);
  }
  return agg;
}

// ─── 后台渲染闸门 ─────────────────────────────────────────────
// 用户报障「流式输出中切后台、回前台偶发崩溃」：Android Fabric（new arch）在
// activity 停止状态下持续挂载/更新视图是间歇性崩溃类，回前台瞬间的积压挂载
// 爆发放大触发面。聚合器照常收事件（协议状态机不断流），但 bySession 投影
// 在后台期间不落 zustand（不驱动渲染），回前台一次性重放（每会话一次 set，
// 语义等价于现有的 resume 重建）。
let uiForeground = AppState.currentState !== 'background';
/** 待按聚合器重算的会话 */
const deferredSids = new Set<string>();
/** 各会话待合并的 snapshot patch（同键后写覆盖先写，与时序语义一致） */
const deferredPatches = new Map<string, Partial<SessionChatState>>();
/** session.usage 的 1Hz 增量合并：只留最新值，flush 时读当下 info 再合 */
const deferredUsage = new Map<string, UsageInfo>();
/** create 闭包内的 flush 实现（模块级 AppState 监听经它触发） */
let flushImpl: () => void = () => {};

AppState.addEventListener('change', s => {
  uiForeground = s !== 'background';
  if (uiForeground) {
    flushImpl();
  }
});

/**
 * 后台期间的 snapshot 攒批：patch 按键合并。无 patch 的调用表示「按聚合器
 * 重算 busy」，作废此前攒下的 busy 键——否则 turn 在后台结束后，重放还会
 * 把过期的 busy:true（doSubmit 的补丁）盖回去。
 */
function deferSnapshot(sid: string, patch?: Partial<SessionChatState>) {
  deferredSids.add(sid);
  if (patch) {
    deferredPatches.set(sid, {...deferredPatches.get(sid), ...patch});
    return;
  }
  const pending = deferredPatches.get(sid);
  if (pending && 'busy' in pending) {
    const rest: Partial<SessionChatState> = {...pending};
    delete rest.busy;
    if (Object.keys(rest).length > 0) {
      deferredPatches.set(sid, rest);
    } else {
      deferredPatches.delete(sid);
    }
  }
}

/**
 * resume 挂起交互归一化为数组：服务端 `pending_approval` / `pending_clarify`
 * 是**单个对象**（dict）而非列表。直接 `for...of` 一个 plain object 会抛
 * TypeError——Android Hermes 的报错文案正是
 * 「iterator method is not callable」（表现为「打开会话失败」），
 * 2026-09-11 clarify 挂起期间打不开会话即此因。
 */
function asPendingList<T>(v: OneOrMany<T> | undefined | null): T[] {
  if (!v) {
    return [];
  }
  return Array.isArray(v) ? v : [v];
}

/** resume 挂起的审批/澄清补进时间线（走正常事件路径，自带 request_id 去重）。 */
function applyPending(
  agg: TimelineAggregator,
  approvals?: OneOrMany<ApprovalRequestPayload>,
  clarifies?: OneOrMany<ClarifyRequestPayload>,
) {
  for (const p of asPendingList(approvals)) {
    agg.applyEvent('approval.request', p);
  }
  for (const p of asPendingList(clarifies)) {
    agg.applyEvent('clarify.request', p);
  }
}

/** 历史投影按 role 计数（诊断：重进后工具卡缺失时先看 tool 行到没到）。 */
function countRoles(messages: ProjectedMessage[]): string {
  const c = {user: 0, assistant: 0, tool: 0, other: 0};
  for (const m of messages) {
    if (m?.role === 'user' || m?.role === 'assistant' || m?.role === 'tool') {
      c[m.role] += 1;
    } else {
      c.other += 1;
    }
  }
  return `user=${c.user} assistant=${c.assistant} tool=${c.tool} other=${c.other}`;
}

export interface AttachOptions {
  messages?: ProjectedMessage[];
  info?: SessionInfoPayload;
  profile?: string;
  storedSessionId?: string;
  /** foreign 只读视图标记（own 会话不传/传 null） */
  foreign?: {originId: string; hostProfile: string} | null;
  /** 标题种子（会话列表行/新建会话标题）；缺省保留本地已有值 */
  title?: string;
  /** resume 返回的挂起审批（事件单播给旧 transport，靠它补卡） */
  pendingApprovals?: OneOrMany<ApprovalRequestPayload>;
  /** resume 返回的挂起澄清提问 */
  pendingClarifies?: OneOrMany<ClarifyRequestPayload>;
  /** resume 结果的 running（turn 进行中） */
  running?: boolean;
  /** resume 结果的 turn 进行中快照（部分流出的助手文本等） */
  inflight?: InflightSnapshot | null;
  /** createSessionFlow 新建的空会话：允许发送自愈走「重建会话」路径 */
  pendingFirstSubmit?: boolean;
  /** 首页向更早翻页的游标（canonical 分页会话） */
  historyCursor?: string | null;
  /** session.transcript 游标绑定的 session_id 字符串 */
  historySessionId?: string;
}

interface ChatStore {
  bySession: Record<string, SessionChatState>;

  /** 进入会话：建聚合器 + 历史投影；重进时以服务端消息为准重建。 */
  attach(sid: string, opts?: AttachOptions): void;
  /** 乐观打开：同步写入占位状态（historyLoading=true）并开启事件缓冲。 */
  beginSessionOpen(
    sid: string,
    opts: {
      profile: string;
      storedSessionId: string;
      title?: string;
      foreign?: {originId: string; hostProfile: string} | null;
    },
  ): void;
  /** resume 返回 live sid 后立即把它并入同一事件缓冲（覆盖拉历史窗口期）。 */
  bindSessionOpenSid(key: string, liveSid: string): void;
  /** 登记占位 key 的打开 Promise，供加载中发送等待真实会话 key。 */
  trackSessionOpenPromise(key: string, promise: Promise<string>): void;
  /** 乐观打开失败：停加载态并记录错误（UI 展示重试入口）。 */
  failSessionOpen(key: string, message: string): void;
  /** 乐观打开成功：hydrate 历史 + 迁移占位 key 到 live sid + 重放缓冲事件。 */
  completeSessionOpen(
    placeholderKey: string,
    liveSid: string,
    opts: AttachOptions,
  ): void;
  /** 拼接一页更早历史（reset=true 表示游标失效，服务端已重发首页，直接替换）。 */
  applyOlderPage(
    sid: string,
    messages: ProjectedMessage[],
    nextCursor: string | null,
    reset?: boolean,
  ): void;
  setOlderLoading(sid: string, loading: boolean): void;
  retainChatView(sid: string): void;
  releaseChatView(sid: string): void;
  detach(sid: string): void;
  applyEvent(sid: string, type: string, payload: unknown): void;
  /** 重连 resume 成功：用服务端历史重建（live sid 变化时迁移 key）。 */
  reattachAfterResume(
    oldSid: string,
    liveSid: string,
    opts: {
      messages: ProjectedMessage[];
      /** resume 返回的 info（重连后刷新模型/思考等级；usage 缺失时靠 syncSessionInfo 读回） */
      info?: SessionInfoPayload;
      running?: boolean;
      inflight?: InflightSnapshot | null;
      pendingApprovals?: OneOrMany<ApprovalRequestPayload>;
      pendingClarifies?: OneOrMany<ClarifyRequestPayload>;
      historyCursor?: string | null;
      historySessionId?: string;
    },
  ): void;
  /** resume 失败（服务端已回收）：标记，不清数据。 */
  markResumeFailed(sid: string): void;
  /** live sid 已失效但不打扰 UI：置 staleLive，等发送时自愈。 */
  markStaleLive(sid: string): void;
  /**
   * 服务端 session.reclaimed 全局广播（帧级无 session_id，身份在 payload：
   * {session_id: live sid, stored_session_id, reason}）。按 key 匹配、
   * miss 时按 storedSessionId 兜底；命中且未迁移/非 foreign 则置 staleLive。
   */
  markSessionReclaimed(
    liveSid: string,
    storedId: string,
    reason: string,
  ): void;
  /**
   * 发送一条 prompt。`opts.queued=true` 是「客户端排队排水」语义：忙态下
   * 服务端只入队不打断（见 docs/protocol.md §2 `prompt.submit`）。
   * 返回值 = **本条是否已被尝试发出**（排队引擎据此决定出队）：false 表示
   * 什么都没提交（空文本 / 自愈失败），条目可安全重试。
   */
  sendPrompt(sid: string, text: string, opts?: {queued?: boolean}): Promise<boolean>;
  /**
   * 斜杠命令执行（dashboard 同款客户端流水线）：slash.exec 主通道，
   * 失败回退 command.dispatch（skill/send 型转 prompt.submit）。
   * 命令回显/输出走系统灰条，不产生用户气泡。
   */
  sendSlashCommand(sid: string, command: string): Promise<void>;
  /**
   * 读回权威标题：`session.title` RPC 只读形式（不带 title 参数，服务端返回
   * 库中 sanitize 后的值），同时刷新本会话头部与会话列表行。
   * /title 命令执行后调用——该命令由服务端 slash worker 写库，**不推任何
   * 事件**（见 docs/protocol.md §2），只能主动读回。
   */
  refreshTitle(sid: string): Promise<void>;
  /**
   * 主动同步会话上下文信息：`session.usage` RPC 只读形式（与 session.usage
   * 事件 / message.complete 同源口径，返回 model + context_used/max/percent）。
   * 重进会话后调用——resume 返回的 info 普遍缺 usage（计数器是 gateway 进程
   * 内状态，见 docs/protocol.md §3），不主动读回则顶栏「上下文用量」要等新
   * 消息输出才出现。只认 live sid（持久化 id 一律 4001），须在 resume 之后调。
   */
  syncSessionInfo(sid: string): Promise<void>;
  /**
   * 重命名会话：`session.title` RPC 写形式（对齐官方 desktop 的 rename 路径，
   * 优先 RPC 而非 slash 命令——结果结构化、无需读回），成功后本地落地标题
   * （头部 + 会话列表行）；sanitize 被拒（4022 等）时抛错由调用方提示。
   */
  renameSession(sid: string, title: string): Promise<void>;
  /**
   * foreign 会话的首次发送：forkMap 命中 → resume 派生会话；否则
   * 只读 sqlite 取全量历史 → session.create(parent_session_id) 派生 →
   * attach 切到派生会话 → prompt.submit。旧 key 标记 migratedTo。
   */
  forkForeignAndSend(sid: string, trimmed: string): Promise<void>;
  interrupt(sid: string): Promise<void>;
  /**
   * 选图 → 原图直读或压缩（长边 2048 JPEG 80）→ image.attach_bytes 逐张上传。
   * options.original=true 时不重采样/重编码；单张失败记错误条，不影响其余。
   */
  attachImages(
    sid: string,
    picks: {uri: string; name?: string | null; mimeType?: string | null}[],
    options?: {original?: boolean},
  ): Promise<void>;
  /** 从待发横条移除（同时 image.detach 从 session 队列里摘除）。 */
  removeAttachment(sid: string, path: string): Promise<void>;
  /** 文件上传（file.attach），返回追加到输入框的 @file: 引用文本。 */
  attachFile(
    sid: string,
    file: {uri: string; name?: string | null; mimeType?: string | null},
  ): Promise<string>;
  respondApproval(
    sid: string,
    requestId: string,
    choice: ApprovalChoice,
  ): Promise<void>;
  /**
   * 澄清提问整体提交：answers 为本次要发的问题草稿（qid → 答案文本）。
   * 协议是逐题 `clarify.respond`（批量问题带 question_id），整体提交 =
   * 按题目顺序连发；成功一题标记一题，中途失败停住（已锁定题不丢，
   * 重试只补发未答题）。
   */
  submitClarify(
    sid: string,
    requestId: string,
    answers: {qid: string; answer: string}[],
  ): Promise<void>;
  switchModel(sid: string, model: string, provider?: string): Promise<string>;
  fetchModelOptions(sid?: string): Promise<ModelOptionsResult>;
  /**
   * 切换思考等级：`config.set {key:'reasoning'}`（官方 desktop 模型菜单同款
   * 路径）。有 live agent 时服务端会推 session.info 整体刷新顶栏；无 agent
   * 时不推事件，成功后本地合并 info.reasoning_effort 兜底。
   * globalScope=true 带 scope:'global'（额外写 config.yaml 全局持久化）。
   */
  setReasoningLevel(
    sid: string,
    level: string,
    globalScope?: boolean,
  ): Promise<void>;
  /** 读当前生效思考等级：`config.get {key:'reasoning'}` → value（服务端回落链：会话 override → live agent → config.yaml → "medium"）。 */
  fetchReasoningLevel(sid: string): Promise<string>;
}

export const useChatStore = create<ChatStore>((set, get) => {
  function snapshot(sid: string, patch?: Partial<SessionChatState>) {
    // 后台渲染闸门：非前台只攒批不发射（见模块级注释）
    if (!uiForeground) {
      deferSnapshot(sid, patch);
      return;
    }
    const agg = aggFor(sid);
    const prev = get().bySession[sid] ?? EMPTY;
    set(s => ({
      bySession: {
        ...s.bySession,
        [sid]: {
          ...prev,
          items: agg.getItems(),
          status: agg.lastStatus,
          thinkingHint: agg.lastThinkingHint,
          busy: agg.isStreaming(),
          ...patch,
        },
      },
    }));
  }

  /** session.usage / message.complete 的 usage 合并（前后台共用） */
  function mergeUsage(sid: string, usage: UsageInfo) {
    const prev = get().bySession[sid] ?? EMPTY;
    set(s => ({
      bySession: {
        ...s.bySession,
        [sid]: {
          ...prev,
          info: {...(prev.info ?? {}), usage},
        },
      },
    }));
  }

  // 回前台重放：先按聚合器重算各脏会话（一次 set 呈现最新时间线），
  // 再合 usage（读重放后的当下 info）。已 detach 的会话跳过。
  flushImpl = () => {
    if (deferredSids.size === 0 && deferredUsage.size === 0) {
      return;
    }
    dlog(
      'INFO',
      `回前台重放攒批：会话快照 ${deferredSids.size} 个、usage ${deferredUsage.size} 个`,
    );
    const sids = [...deferredSids];
    deferredSids.clear();
    const patches = new Map(deferredPatches);
    deferredPatches.clear();
    for (const sid of sids) {
      if (aggregators.has(sid)) {
        snapshot(sid, patches.get(sid));
      }
    }
    const usages = [...deferredUsage];
    deferredUsage.clear();
    for (const [sid, usage] of usages) {
      if (get().bySession[sid]) {
        mergeUsage(sid, usage);
      }
    }
  };

  /** chat store ↔ connection store 环依赖：惰性 require（SshManager 同款先例）。 */
  function waitReadyForRpc(): Promise<void> {
    const {useConnectionStore} =
      require('./connection') as typeof import('./connection');
    return useConnectionStore.getState().waitReady();
  }

  /** 服务端「会话不存在」错误：4007（live/stored 均查无）。 */
  function isSessionMissingError(e: unknown): boolean {
    return e instanceof RpcError && e.code === 4007;
  }

  type RecoveryResult =
    | {ok: true; sid: string; images: {path: string}[]}
    | {ok: false; reason: string};

  /** 发送本体：用户气泡回显 + prompt.submit + 成功后关闭自愈窗口。 */
  async function doSubmit(
    sid: string,
    text: string,
    images: {path: string}[],
    clearAttachments: boolean,
    queued = false,
  ) {
    const agg = aggFor(sid);
    agg.appendUserMessage(text, images);
    // 发送即清空待发横条；若 submit 失败图片仍排在服务端队列里，
    // 会随下一条 prompt 进上下文（时间线里有错误条提示）。
    snapshot(
      sid,
      clearAttachments ? {busy: true, pendingAttachments: []} : {busy: true},
    );
    await getRpc().call('prompt.submit', {
      session_id: sid,
      text,
      // 客户端排队排水契约：忙态下服务端只入队、不把这条打成当前轮的
      // correction/interrupt（空闲时该参数被忽略）——见 docs/protocol.md
      ...(queued ? {queued: true} : null),
    });
    // 提交成功 = 会话在服务端已真实存在（首条 prompt 才落库），此后 resume
    // 有库行可走，「重建会话」自愈分支不再允许。busy 显式保持 true：
    // snapshot 会从聚合器重算（此刻流式事件还没到，重算会闪断），原有语义
    // 是提交后保持 busy 直到首个流式事件/complete 落地。
    snapshot(sid, {staleLive: false, pendingFirstSubmit: false, busy: true});
  }

  /** 自愈后把待发图片尽力重传到新会话（旧会话的服务端队列已销毁）。 */
  async function reuploadAttachments(
    sid: string,
    images: PendingAttachment[],
  ): Promise<{path: string}[]> {
    const ok: {path: string}[] = [];
    for (const att of images) {
      try {
        const prep = att.original
          ? await prepareOriginalImageForUpload(att.localUri, att.name)
          : await prepareImageForUpload(att.localUri, att.name);
        const res = await getRpc().call<ImageAttachResult>(
          'image.attach_bytes',
          {
            session_id: sid,
            content_base64: prep.base64,
            filename: prep.filename,
          },
        );
        ok.push({path: res.path});
      } catch (e) {
        aggFor(sid).applyEvent('error', {
          message: t('chat.imageUploadFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid);
      }
    }
    return ok;
  }

  /**
   * 发送自愈：live sid 已失效（4007 / staleLive）时恢复出一个可用会话。
   * - resume 持久化 id：服务端给回 live sid（刚 4007 过，几乎必然是冷路径
   *   的新 sid），reattachAfterResume 让挂载中的页面经 migratedTo 跟随迁移；
   * - resume 也 4007 且是「新建未发过消息」的空会话：服务端根本没落库
   *   （回收后列表也不可见、重进无门）→ session.create 重建同名会话，
   *   首条消息发出后自然落库。
   * 恢复不了返回 {ok:false, reason}，调用方回退错误红条。
   */
  async function recoverLiveSession(
    sid: string,
    images: PendingAttachment[],
  ): Promise<RecoveryResult> {
    try {
      await waitReadyForRpc();
    } catch (e) {
      return {ok: false, reason: e instanceof Error ? e.message : String(e)};
    }
    const st = get().bySession[sid];
    if (!st || st.migratedTo) {
      return {ok: false, reason: 'session state gone'};
    }
    const rpc = getRpc();
    const storedId = st.storedSessionId || sid;
    try {
      const r = await rpc.call<SessionResumeResult>('session.resume', {
        session_id: storedId,
        profile: st.profile,
        cols: 100,
      });
      const liveSid = r?.session_id || sid;
      get().reattachAfterResume(sid, liveSid, {
        messages: r?.messages ?? [],
        info: r?.info,
        running: r?.running,
        inflight: r?.inflight,
        pendingApprovals: r?.pending_approval,
        pendingClarifies: r?.pending_clarify,
      });
      void get().syncSessionInfo(liveSid);
      const uploaded = await reuploadAttachments(liveSid, images);
      aggFor(liveSid).appendSystemMessage(t('chat.sessionRecovered'));
      snapshot(liveSid, {});
      return {ok: true, sid: liveSid, images: uploaded};
    } catch (resumeErr) {
      const reason =
        resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
      if (!isSessionMissingError(resumeErr) || !st.pendingFirstSubmit) {
        dlog('WARN', `发送自愈 resume 失败 ${sid.slice(0, 8)}: ${reason}`);
        return {ok: false, reason};
      }
      // 空会话重建：服务端无库行，resume 永远 4007。同 profile 同标题重建，
      // 旧 key 标 migratedTo 让页面跟随；列表置 stale，首条消息后自然出现。
      try {
        const created = await rpc.call<SessionCreateResult>('session.create', {
          profile: st.profile,
          cols: 100,
          title: st.title ?? '',
        });
        const liveSid = created.session_id;
        get().attach(liveSid, {
          messages: created.messages ?? [],
          info: created.info,
          profile: st.profile,
          storedSessionId: created.stored_session_id ?? liveSid,
          title: st.title,
          pendingFirstSubmit: true,
        });
        // 草稿与排队消息都按「会话跨重启身份」存（sessionIdentityFor）。换
        // live sid 不动 key；但这里是**重建会话**——持久身份真的换了（新库
        // 行），两者都要整表搬到新 key，页面经 migratedTo 换路由后才读得到。
        const oldIdentity = sessionIdentityFor(st.profile, sid, storedId);
        const newIdentity = sessionIdentityFor(
          st.profile,
          liveSid,
          created.stored_session_id ?? liveSid,
        );
        useDraftStore.getState().migrateDraft(oldIdentity, newIdentity);
        useQueuedPromptsStore.getState().migrateQueue(oldIdentity, newIdentity);
        set(s => ({
          bySession: {
            ...s.bySession,
            [sid]: {
              ...(s.bySession[sid] ?? EMPTY),
              migratedTo: liveSid,
              busy: false,
              staleLive: false,
            },
          },
        }));
        useSessionsStore.getState().markStale();
        const uploaded = await reuploadAttachments(liveSid, images);
        aggFor(liveSid).appendSystemMessage(t('chat.sessionRecovered'));
        snapshot(liveSid, {});
        return {ok: true, sid: liveSid, images: uploaded};
      } catch (createErr) {
        const createReason =
          createErr instanceof Error ? createErr.message : String(createErr);
        dlog(
          'WARN',
          `发送自愈重建会话失败 ${sid.slice(0, 8)}: ${createReason}`,
        );
        return {ok: false, reason: createReason};
      }
    }
  }

  /**
   * 普通 prompt 提交：发送本体 + live sid 失效时的一次性自愈重发。
   * 自愈只在 4007（会话不存在）时触发，且只重试一次，不循环。
   * 返回「本条是否已被尝试发出」（排队引擎据此判断是否出队）：自愈没能恢复
   * 会话时返回 false——那时用户气泡都还没回显，条目可安全重试。
   */
  async function submitPlain(
    sid: string,
    text: string,
    images: {path: string}[] = [],
    clearAttachments = false,
    opts?: {queued?: boolean},
  ): Promise<boolean> {
    const queued = opts?.queued === true;
    // 发送前留存待发横条：自愈后旧会话的服务端图片队列已销毁，
    // 要按 localUri 向新会话重传
    const pendingAtts =
      clearAttachments ? get().bySession[sid]?.pendingAttachments ?? [] : [];
    // live sid 已知失效（session.reclaimed / 重连时空会话 resume 4007）：
    // 跳过必败的首发，自愈后直接在新会话里发
    if (get().bySession[sid]?.staleLive) {
      const healed = await recoverLiveSession(sid, pendingAtts);
      if (!healed.ok) {
        aggFor(sid).applyEvent('error', {
          message: t('chat.sendFailed', {message: healed.reason}),
        });
        snapshot(sid, {busy: false});
        return false;
      }
      await doSubmit(healed.sid, text, healed.images, true, queued);
      return true;
    }
    try {
      await doSubmit(sid, text, images, clearAttachments, queued);
      return true;
    } catch (e) {
      let failMsg = e instanceof Error ? e.message : String(e);
      if (isSessionMissingError(e)) {
        const healed = await recoverLiveSession(sid, pendingAtts);
        if (healed.ok) {
          await doSubmit(healed.sid, text, healed.images, true, queued);
          return true;
        }
        failMsg = healed.reason;
      }
      // 已尝试（用户气泡已回显）：按「已消费」返回，只留错误红条，不自动重发
      // ——自动重发会再回显一条气泡，与本端手动发送失败的 UX 也不一致
      aggFor(sid).applyEvent('error', {
        message: t('chat.sendFailed', {message: failMsg}),
      });
      snapshot(sid, {busy: false});
      return true;
    }
  }

  /**
   * 标题落地：更新本会话头部 + 会话列表行。空标题忽略（服务端可能还没
   * 落库，用 "" 覆盖会把已有标题抹掉）。storedId 缺省用本地记录的持久化 id；
   * 本地没有该会话状态（未打开）时只回填列表行，不建幽灵状态。
   */
  function applyTitle(sid: string, rawTitle: unknown, storedId?: string) {
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!title) {
      return;
    }
    const prev = get().bySession[sid];
    if (prev && prev.title !== title) {
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {...(s.bySession[sid] ?? EMPTY), title},
        },
      }));
    }
    const rowId = storedId || prev?.storedSessionId;
    if (rowId) {
      useSessionsStore.getState().patchTitle(rowId, title);
    }
  }

  return {
    bySession: {},

    beginSessionOpen(sid, opts) {
      const agg = aggFor(sid);
      dropOpenBuffer(sid);
      const buf: OpenEventBuffer = {events: [], keys: new Set([sid])};
      openEventBuffers.set(sid, buf);
      const prev = get().bySession[sid] ?? EMPTY;
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {
            ...prev,
            items: agg.getItems(),
            profile: opts.profile,
            storedSessionId: opts.storedSessionId,
            ...(opts.title ? {title: opts.title} : null),
            foreign: opts.foreign ?? null,
            forking: false,
            migratedTo: undefined,
            historyLoading: true,
            historyError: null,
            loadingOlder: false,
            historyCursor: null,
            resumeFailed: false,
            staleLive: false,
          },
        },
      }));
    },

    bindSessionOpenSid(key, liveSid) {
      const buf = openEventBuffers.get(key);
      if (!buf || !liveSid || key === liveSid) {
        return;
      }
      const existing = openEventBuffers.get(liveSid);
      if (existing && existing !== buf) {
        return;
      }
      openEventBuffers.set(liveSid, buf);
      buf.keys.add(liveSid);
    },

    trackSessionOpenPromise(key, promise) {
      openPromises.set(key, promise);
      const cleanup = () => {
        if (openPromises.get(key) === promise) {
          openPromises.delete(key);
        }
      };
      promise.then(cleanup, cleanup);
    },

    failSessionOpen(key, message) {
      dropOpenBuffer(key);
      set(s => ({
        bySession: {
          ...s.bySession,
          [key]: {
            ...(s.bySession[key] ?? EMPTY),
            historyLoading: false,
            historyError: message,
            loadingOlder: false,
          },
        },
      }));
    },

    completeSessionOpen(placeholderKey, liveSid, opts) {
      const targetKey = liveSid || placeholderKey;
      const buf = dropOpenBuffer(placeholderKey);
      const events = buf ? buf.events : [];
      if (placeholderKey !== targetKey) {
        dropOpenBuffer(targetKey);
      }
      get().attach(targetKey, opts);
      if (placeholderKey !== targetKey) {
        set(s => {
          const shell = s.bySession[placeholderKey];
          if (!shell) {
            return s;
          }
          return {
            bySession: {
              ...s.bySession,
              [placeholderKey]: {
                ...shell,
                historyLoading: false,
                historyError: null,
                loadingOlder: false,
                migratedTo: targetKey,
              },
            },
          };
        });
      }
      // hydrate 之后按到达顺序重放拉历史窗口期暂存的实时事件
      for (const ev of events) {
        get().applyEvent(targetKey, ev.type, ev.payload);
      }
    },

    applyOlderPage(sid, messages, nextCursor, reset) {
      const agg = aggFor(sid);
      if (reset) {
        const prevTail = agg.takeLiveTail();
        const wasStreaming = agg.isStreaming();
        agg.hydrate(messages);
        if (wasStreaming || prevTail) {
          agg.restoreLiveTail(true, null, prevTail);
        }
      } else {
        agg.prependHistory(messages);
      }
      snapshot(sid, {loadingOlder: false, historyCursor: nextCursor});
    },

    setOlderLoading(sid, loading) {
      if (!get().bySession[sid]) {
        return;
      }
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {...s.bySession[sid], loadingOlder: loading},
        },
      }));
    },

    retainChatView(sid) {
      mountedChatCounts.set(sid, (mountedChatCounts.get(sid) ?? 0) + 1);
    },

    releaseChatView(sid) {
      const next = (mountedChatCounts.get(sid) ?? 0) - 1;
      if (next <= 0) {
        mountedChatCounts.delete(sid);
      } else {
        mountedChatCounts.set(sid, next);
      }
    },

    attach(sid, opts) {
      const agg = aggFor(sid);
      if (opts?.messages) {
        dlog(
          'INFO',
          `attach ${sid.slice(0, 8)}：历史 ${opts.messages.length} 条（${countRoles(opts.messages)}）`,
        );
        // 进入/重进会话：服务端历史是权威快照，始终重建时间线。
        // 此前只在聚合器为空时 hydrate——resume 快路径返回同一 live sid，
        // 重进就永远停在首次进入时的旧快照（其它端/断线期间的新消息全丢）。
        // 若重进时本地恰有流式尾部（同一 turn），恢复时保留它的结构块。
        const previousLiveTail = agg.takeLiveTail();
        agg.hydrate(opts.messages);
        agg.restoreLiveTail(opts.running === true, opts.inflight, previousLiveTail);
      }
      applyPending(agg, opts?.pendingApprovals, opts?.pendingClarifies);
      snapshot(sid, {
        ...(opts?.info ? {info: opts.info} : null),
        ...(opts?.profile !== undefined ? {profile: opts.profile} : null),
        ...(opts?.storedSessionId !== undefined
          ? {storedSessionId: opts.storedSessionId}
          : null),
        // 标题种子只在非空时覆盖：重进时列表行可能还是旧值，不能把
        // 已读回的新标题降级（空串保留本地已有标题）
        ...(opts?.title ? {title: opts.title} : null),
        // attach = 重新进入会话：foreign 标记以本次传入为准（own 会话清除）
        foreign: opts?.foreign ?? null,
        forking: false,
        migratedTo: undefined,
        resumeFailed: false,
        staleLive: false,
        pendingFirstSubmit: opts?.pendingFirstSubmit ?? false,
        ...(opts?.running !== undefined ? {busy: opts.running} : null),
        historyLoading: false,
        historyError: null,
        historyCursor: opts?.historyCursor ?? null,
        historySessionId: opts?.historySessionId,
      });
    },

    reattachAfterResume(oldSid, liveSid, opts) {
      const prev = get().bySession[oldSid];
      const oldAgg = aggregators.get(oldSid) ?? null;
      dlog(
        'INFO',
        `reattach ${oldSid.slice(0, 8)}→${liveSid.slice(0, 8)}：历史 ${opts.messages?.length ?? 0} 条（${countRoles(opts.messages ?? [])}）`,
      );
      // 断线前若有流式尾部，恢复时尽量保留（同 turn 判断见 restoreLiveTail）
      const previousLiveTail = oldAgg ? oldAgg.takeLiveTail() : null;
      const agg = new TimelineAggregator();
      agg.hydrate(opts.messages ?? []);
      agg.restoreLiveTail(opts.running === true, opts.inflight, previousLiveTail);
      applyPending(agg, opts.pendingApprovals, opts.pendingClarifies);
      if (liveSid !== oldSid) {
        aggregators.delete(oldSid);
        // 注：草稿与排队消息都按「profile:持久化 id」存（sessionIdentityFor），
        // 换 live sid 不动 key——页面经 migratedTo 换路由（replace 重建页面、
        // 组件内 state 清零）后，输入框/排队条从同一 key 读回，天然不丢
        set(s => {
          const next = {...s.bySession};
          const shell = next[oldSid];
          if (shell) {
            // 旧 key 保留 shell + migratedTo 标记：挂载中的聊天页路由参数
            // 还是旧 sid，靠 ChatScreen/ChatPane 的 migratedTo 跟随逻辑换到
            // 新 sid。整体删除会让页面读到 undefined → 时间线空白、发送仍打
            // 旧 sid 报「session not found」（2026-09-16 用户报障根因）。
            next[oldSid] = {
              ...shell,
              migratedTo: liveSid,
              busy: false,
              resumeFailed: false,
              staleLive: false,
            };
          }
          return {bySession: next};
        });
      }
      aggregators.set(liveSid, agg);
      // 结构/控制字段立即落（后台完成的重连里，resumeActiveSessions 依赖 key、
      // profile、storedSessionId 迭代重挂）；items/status/thinkingHint 经
      // snapshot 走后台渲染闸门——后台期间保留旧 items 引用，FlatList data
      // 不变即零挂载，回前台一次重放到最新。
      set(s => ({
        bySession: {
          ...s.bySession,
          [liveSid]: {
            ...(prev ?? EMPTY),
            busy: opts.running ?? false,
            resumeFailed: false,
            staleLive: false,
            migratedTo: undefined,
            // resume 返回的 info（模型/思考等级可能已变）：有则整体替换，
            // usage 缺口由调用方随后的 syncSessionInfo 读回补齐
            ...(opts.info ? {info: opts.info} : null),
            historyLoading: false,
            historyError: null,
            ...(opts.historyCursor !== undefined
              ? {historyCursor: opts.historyCursor}
              : null),
            ...(opts.historySessionId
              ? {historySessionId: opts.historySessionId}
              : null),
          },
        },
      }));
      snapshot(liveSid, {busy: opts.running ?? false});
    },

    markResumeFailed(sid) {
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {...(s.bySession[sid] ?? EMPTY), resumeFailed: true, busy: false},
        },
      }));
    },

    markStaleLive(sid) {
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {...(s.bySession[sid] ?? EMPTY), staleLive: true, busy: false},
        },
      }));
    },

    markSessionReclaimed(liveSid, storedId, reason) {
      const state = get();
      let key = liveSid && state.bySession[liveSid] ? liveSid : '';
      if (!key && storedId) {
        // resume/迁移后 state 的 key 可能已是新 live sid，按持久化 id 兜底
        key =
          Object.keys(state.bySession).find(
            k => state.bySession[k].storedSessionId === storedId,
          ) ?? '';
      }
      const hit = key ? state.bySession[key] : undefined;
      // 已迁移（migratedTo）与 foreign 只读视图不处理：前者页面已在跟随，
      // 后者本就不是本网关的 live 会话
      if (!hit || hit.migratedTo || hit.foreign) {
        return;
      }
      dlog(
        'INFO',
        `session.reclaimed ${liveSid.slice(0, 8)} reason=${reason} → staleLive`,
      );
      get().markStaleLive(key);
    },

    detach(sid) {
      aggregators.delete(sid);
      // 后台闸门里可能还攒着该会话的投影，一并清掉（flush 也有聚合器存在性兜底）
      deferredSids.delete(sid);
      deferredPatches.delete(sid);
      deferredUsage.delete(sid);
      set(s => {
        const next = {...s.bySession};
        delete next[sid];
        return {bySession: next};
      });
    },

    applyEvent(sid, type, payload) {
      // 乐观打开拉首页历史期间：暂存实时事件，等 hydrate 后统一重放，
      // 避免「resume 已订阅 → transcript 未返回」窗口内的事件被 hydrate 抹掉。
      const openBuf = openEventBuffers.get(sid);
      if (openBuf) {
        openBuf.events.push({type, payload});
        return;
      }
      // session.usage（turn 中每秒增量）与 message.complete 都带 usage：
      // 合并进 info，会话信息弹层才能显示实时 token 用量/上下文窗口。
      // 注：usage 是 gateway 进程内计数器，resume 历史会话后从 0 重计。
      if (type === 'session.usage' || type === 'message.complete') {
        const usage = (payload as {usage?: UsageInfo} | null)?.usage;
        if (usage) {
          // 1Hz 增量合并也走闸门：后台期间只留最新值，回前台一次落
          if (uiForeground) {
            mergeUsage(sid, usage);
          } else {
            deferredUsage.set(sid, usage);
          }
        }
        if (type === 'session.usage') {
          return;
        }
      }
      if (type === 'session.info') {
        const prev = get().bySession[sid] ?? EMPTY;
        const info = payload as SessionInfoPayload;
        set(s => ({
          bySession: {
            ...s.bySession,
            [sid]: {
              ...prev,
              info,
              busy: typeof info.running === 'boolean' ? info.running : prev.busy,
            },
          },
        }));
        // session.info 也带 title（服务端 _session_info）——改名 RPC/首轮命名
        // 后的 info 事件都靠它刷新头部与列表
        applyTitle(
          sid,
          info.title,
          typeof info.stored_session_id === 'string'
            ? info.stored_session_id
            : undefined,
        );
        return;
      }
      if (type === 'session.title') {
        // 首轮自动命名推送。注意 payload.session_id 是持久化 id（事件帧的
        // session_id 才是 live sid，wireEvents 已用它作 key）
        const p = (payload ?? {}) as {session_id?: string; title?: string};
        applyTitle(sid, p.title, p.session_id);
        return;
      }
      if (type === 'session.reclaimed') {
        set(s => ({
          bySession: {
            ...s.bySession,
            [sid]: {...(s.bySession[sid] ?? EMPTY), busy: false},
          },
        }));
        return;
      }
      const agg = aggFor(sid);
      const handled = agg.applyEvent(type, payload);
      if (handled) {
        snapshot(sid);
      }
      // 重进 mid-turn 会话时尾部是 inflight 纯文本投影（本轮工具卡/思考块
      // 缺失）；turn 结束后历史投影已含结构（tool 行/reasoning），重拉重建。
      if (type === 'message.complete' && agg.takeNeedsHistoryRefresh()) {
        getRpc()
          .call<{messages?: ProjectedMessage[]}>('session.history', {
            session_id: sid,
          })
          .then(r => {
            // 竞态：下一 turn 已开始（流式中）则让位，结构等下次 attach 重建
            if (agg.isStreaming()) {
              return;
            }
            agg.hydrate(r.messages ?? []);
            snapshot(sid, {busy: false});
          })
          .catch(e => {
            dlog(
              'WARN',
              `message.complete 后重拉历史失败 ${sid.slice(0, 8)}: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          });
      }
    },

    async sendPrompt(sid, text, opts) {
      // 乐观打开尚在拉历史：先等它拿到真实会话 key（foreign 派生判断也读最新 state）
      const pendingOpen = openPromises.get(sid);
      if (pendingOpen) {
        openPromises.delete(sid);
        try {
          const resolvedSid = await pendingOpen;
          return get().sendPrompt(resolvedSid, text, opts);
        } catch {
          // 打开失败：落到下方当前状态走正常错误提示
        }
      }
      const trimmed = text.trim();
      const pending =
        get().bySession[sid]?.pendingAttachments ?? EMPTY.pendingAttachments;
      // 有待发图片时允许空文本（服务端会补 "What do you see in this image?"）
      if (!trimmed && pending.length === 0) {
        return false;
      }
      // foreign 只读会话：首次发送先派生到当前 profile，再在派生会话里发
      if (get().bySession[sid]?.foreign) {
        await get().forkForeignAndSend(sid, trimmed);
        return true;
      }
      // 斜杠命令分流：prompt.submit 不拦截 "/" 文本（会当普通消息直达模型），
      // 走 dashboard 同款客户端执行流水线；命令不是消息，不回显气泡、不动待发横条。
      if (looksLikeSlashCommand(trimmed)) {
        // 命令流水线的失败以系统灰条呈现（不重跑，防副作用重复执行）
        await get().sendSlashCommand(sid, trimmed);
        return true;
      }
      return submitPlain(
        sid,
        trimmed,
        pending.map(a => ({path: a.path})),
        true,
        opts,
      );
    },

    async sendSlashCommand(sid, command) {
      const agg = aggFor(sid);
      agg.appendSystemMessage(command);
      snapshot(sid, {});
      const {name, arg} = parseSlash(command);
      // /reasoning <level> 拦截走 config.set（官方 desktop 同款）：服务端把
      // /reasoning 交给 slash worker 子进程执行（不在 _LIVE_SESSION_DIRECT_COMMANDS，
      // _mirror_slash_side_effects 无 reasoning 分支），worker 只改子进程自己的
      // reasoning_config——live 会话不生效、不推 session.info，顶栏因此永不刷新；
      // 且 worker 不落任何可读回状态，/title 式事后读回也救不了（读回的是旧值）。
      // config.set 则应用 live 会话并推 session.info，顶栏经事件路径自动同步。
      // 裸 /reasoning、show/hide/full/clamp 显示开关、未知参数仍走 slash 流水线。
      const reasoning = name === 'reasoning' ? parseReasoningLevelArg(arg) : null;
      if (reasoning) {
        try {
          await get().setReasoningLevel(sid, reasoning.level, reasoning.global);
          agg.appendSystemMessage(
            t(reasoning.global ? 'chat.reasoningSetGlobal' : 'chat.reasoningSet', {
              level: reasoning.level,
            }),
          );
        } catch (e) {
          agg.appendSystemMessage(
            t('chat.reasoningSetFailed', {
              error: e instanceof Error ? e.message : String(e),
            }),
          );
        }
        snapshot(sid, {});
        return;
      }
      await executeSlash({
        command,
        sessionId: sid,
        call: (method, params) => getRpc().call(method, params),
        callbacks: {
          sys: t => {
            agg.appendSystemMessage(t);
            snapshot(sid, {});
          },
          // skill/send 型指令的最终落点仍是普通 prompt；此处不再做斜杠
          // 判断——dispatch 下发的 message 恰以 / 开头时会无限递归。
          send: async msg => {
            await submitPlain(sid, msg);
          },
        },
      });
      // /title 由服务端 slash worker 直接写库（回显 "Session title set: …"），
      // 服务端不推 session.title/session.info 事件 → 主动读回权威标题，
      // 否则头部/列表要等重连或重进才刷新
      if (name === 'title') {
        await get().refreshTitle(sid);
      }
    },

    async refreshTitle(sid) {
      try {
        const r = await getRpc().call<{title?: string; session_key?: string}>(
          'session.title',
          {session_id: sid},
        );
        applyTitle(sid, r?.title, r?.session_key);
      } catch (e) {
        // 读回失败不打扰用户：命令输出已显示结果，头部保持旧标题
        dlog(
          'WARN',
          `读回会话标题失败 ${sid.slice(0, 8)}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    },

    async syncSessionInfo(sid) {
      try {
        // RPC 顶层即 usage dict（与 session.usage 事件 payload.usage 同源）；
        // agent 未建时服务端返回 {calls,input,output,total} 零计数（无 model、
        // 无 context_*——落地后顶栏用量段自然不显示，属服务端口径）
        const usage = await getRpc().call<UsageInfo>('session.usage', {
          session_id: sid,
        });
        if (!usage || typeof usage !== 'object') {
          return;
        }
        // turn 已开始则让位：ticker 每秒推 session.usage，读回值必是旧的
        if (aggregators.get(sid)?.isStreaming()) {
          return;
        }
        const prev = get().bySession[sid] ?? EMPTY;
        const model = typeof usage.model === 'string' ? usage.model : '';
        set(s => ({
          bySession: {
            ...s.bySession,
            [sid]: {
              ...prev,
              info: {
                ...(prev.info ?? {}),
                usage,
                // usage.model 是当前生效模型，顺带校正模型段（服务端侧
                // 切模型未推 session.info 事件时也能对齐）
                ...(model ? {model} : null),
              },
            },
          },
        }));
      } catch (e) {
        // 读回失败不打扰用户（服务端已回收/live sid 失效等），顶栏保持现状
        dlog(
          'WARN',
          `读回会话用量失败 ${sid.slice(0, 8)}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    },

    async renameSession(sid, title) {
      const trimmed = title.trim();
      if (!trimmed) {
        return;
      }
      const r = await getRpc().call<{title?: string}>('session.title', {
        session_id: sid,
        title: trimmed,
      });
      // 服务端 sanitize 后的值优先；缺省用提交值
      applyTitle(sid, r?.title ?? trimmed);
    },

    async forkForeignAndSend(sid, trimmed) {
      const st = get().bySession[sid];
      const foreign = st?.foreign;
      if (!foreign || st?.forking || !trimmed) {
        return;
      }
      const profile = st?.profile ?? '';
      if (!profile) {
        return;
      }
      const rpc = getRpc();
      snapshot(sid, {forking: true});
      try {
        let liveSid: string;
        let storedId: string;
        let messages: ProjectedMessage[];
        let info: SessionInfoPayload | undefined;
        let pendingApprovals: OneOrMany<ApprovalRequestPayload> | undefined;
        let pendingClarifies: OneOrMany<ClarifyRequestPayload> | undefined;
        let running: boolean | undefined;
        let inflight: InflightSnapshot | null | undefined;
        const existingFork = await getFork(foreign.originId, profile);
        if (existingFork) {
          // 之前已派生过（如派生后 App 重启再来）：直接 resume fork，走正常人格
          const r = await rpc.call<SessionResumeResult>('session.resume', {
            session_id: existingFork.forkId,
            profile,
            cols: 100,
          });
          liveSid = r.session_id;
          storedId = r.stored_session_id ?? existingFork.forkId;
          messages = r.messages ?? [];
          info = r.info;
          pendingApprovals = r.pending_approval;
          pendingClarifies = r.pending_clarify;
          running = r.running;
          inflight = r.inflight;
        } else {
          // session.history RPC 只认 live sid（持久化 id 实测 4001）→
          // 经 SSH exec 只读 sqlite 取全量历史做种子
          const exec = getExecRemote();
          const hostPath = useProfilesStore
            .getState()
            .list.find(p => p.name === foreign.hostProfile)?.path;
          if (!exec || !hostPath) {
            throw new Error(t('chat.sshRequiredForHistory'));
          }
          const history = await fetchRemoteHistory(
            exec,
            `${hostPath}/state.db`,
            foreign.originId,
          );
          const created = await rpc.call<SessionCreateResult>(
            'session.create',
            {
              profile,
              parent_session_id: foreign.originId,
              messages: toSeedMessages(history),
              cols: 100,
              title: '',
            },
          );
          storedId = created.stored_session_id ?? created.session_id;
          await setFork(foreign.originId, profile, storedId);
          liveSid = created.session_id;
          messages = created.messages ?? [];
          info = created.info;
        }
        // 派生会话挂正常 chat 状态；旧 key 标记迁移（ChatScreen 换路由过去）
        get().attach(liveSid, {
          messages,
          info,
          profile,
          storedSessionId: storedId,
          // 派生会话的服务端标题为空：先用来源会话标题占位（首轮自动命名后覆盖）
          title: st?.title,
          pendingApprovals,
          pendingClarifies,
          running,
          inflight,
        });
        // 注：foreign 视图的草稿在点发送时已被 composer 清空（本函数只由发送
        // 触发），且 foreign 不存在「输出中」状态、排队 store 里没有它的条目，
        // 因此源会话的本地数据无需随迁到派生会话
        set(s => ({
          bySession: {
            ...s.bySession,
            [sid]: {
              ...(s.bySession[sid] ?? EMPTY),
              forking: false,
              migratedTo: liveSid,
            },
          },
        }));
        // 会话列表出现新 fork（sessions.changed 也会触发，双保险）
        useSessionsStore.getState().markStale();
        // 在派生会话里发出这条（斜杠命令同样分流到执行流水线）
        if (looksLikeSlashCommand(trimmed)) {
          await get().sendSlashCommand(liveSid, trimmed);
        } else {
          await submitPlain(liveSid, trimmed);
        }
      } catch (e) {
        aggFor(sid).applyEvent('error', {
          message: t('chat.forkFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid, {forking: false});
      }
    },

    async attachImages(sid, picks, options = {}) {
      const rpc = getRpc();
      for (const p of picks) {
        try {
          const prep = options.original
            ? await prepareOriginalImageForUpload(p.uri, p.name, p.mimeType)
            : await prepareImageForUpload(p.uri, p.name);
          const res = await rpc.call<ImageAttachResult>('image.attach_bytes', {
            session_id: sid,
            content_base64: prep.base64,
            filename: prep.filename,
          });
          const item: PendingAttachment = {
            path: res.path,
            localUri: prep.localUri,
            name: res.name ?? prep.filename,
            ...(options.original ? {original: true} : {}),
          };
          set(s => {
            const prev = s.bySession[sid] ?? EMPTY;
            return {
              bySession: {
                ...s.bySession,
                [sid]: {
                  ...prev,
                  pendingAttachments: [...prev.pendingAttachments, item],
                },
              },
            };
          });
        } catch (e) {
          aggFor(sid).applyEvent('error', {
            message: t('chat.imageUploadFailed', {
              message: e instanceof Error ? e.message : String(e),
            }),
          });
          snapshot(sid);
        }
      }
    },

    async removeAttachment(sid, path) {
      set(s => {
        const prev = s.bySession[sid] ?? EMPTY;
        return {
          bySession: {
            ...s.bySession,
            [sid]: {
              ...prev,
              pendingAttachments: prev.pendingAttachments.filter(
                a => a.path !== path,
              ),
            },
          },
        };
      });
      try {
        await getRpc().call('image.detach', {session_id: sid, path});
      } catch (e) {
        aggFor(sid).applyEvent('error', {
          message: t('chat.imageRemoveFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid);
      }
    },

    async attachFile(sid, file) {
      const dataUrl = await readFileAsDataUrl(file.uri, file.mimeType);
      const res = await getRpc().call<FileAttachResult>('file.attach', {
        session_id: sid,
        data_url: dataUrl,
        name: file.name ?? '',
      });
      return res.ref_text ?? '';
    },

    async interrupt(sid) {
      try {
        await getRpc().call('session.interrupt', {session_id: sid});
      } catch (e) {
        aggFor(sid).applyEvent('error', {
          message: t('chat.interruptFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid);
      }
    },

    async respondApproval(sid, requestId, choice) {
      const agg = aggFor(sid);
      // 乐观更新：卡片立即标记/消失
      agg.resolveApproval(requestId, choice);
      snapshot(sid);
      try {
        await getRpc().call('approval.respond', {
          session_id: sid,
          request_id: requestId,
          choice,
        });
      } catch (e) {
        agg.applyEvent('error', {
          message: t('chat.approvalFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid);
      }
    },

    async submitClarify(sid, requestId, answers) {
      const agg = aggFor(sid);
      const card = agg
        .getItems()
        .find(it => it.kind === 'clarify' && it.requestId === requestId);
      if (!card || card.kind !== 'clarify' || card.submitting || card.expired) {
        return;
      }
      // 用户交互入口发 RPC：先等连接就绪（AGENTS 纪律，sessionFlows 同款）
      try {
        await waitReadyForRpc();
      } catch (e) {
        agg.applyEvent('error', {
          message: t('chat.clarifyFailed', {
            message: e instanceof Error ? e.message : String(e),
          }),
        });
        snapshot(sid);
        return;
      }
      // 按卡片题目顺序、只发未答题（重试/其他端已锁定的题不重发）；
      // 单问题 qid 为 ''，不带 question_id（服务端单问路径）
      const pending = card.questions
        .map(q => ({qid: q.qid ?? '', question: q.question}))
        .filter(q => !card.answeredQids.includes(q.qid));
      const toSend = pending
        .map(q => ({
          qid: q.qid,
          entry: answers.find(a => a.qid === q.qid),
        }))
        .filter((x): x is {qid: string; entry: {qid: string; answer: string}} =>
          Boolean(x.entry && x.entry.answer.trim()),
        );
      if (toSend.length === 0) {
        return;
      }
      agg.setClarifySubmitting(requestId, true);
      snapshot(sid);
      for (const {qid, entry} of toSend) {
        try {
          // clarify.respond 走全局 pending 注册表，不需要 session_id；
          // 逐题成功后标记（中途失败已锁定题不回滚，重试只补发剩余）
          await getRpc().call('clarify.respond', {
            request_id: requestId,
            answer: entry.answer,
            ...(qid ? {question_id: qid} : null),
          });
          agg.resolveClarify(requestId, qid, entry.answer);
          snapshot(sid);
        } catch (e) {
          agg.setClarifySubmitting(requestId, false);
          agg.applyEvent('error', {
            message: t('chat.clarifyFailed', {
              message: e instanceof Error ? e.message : String(e),
            }),
          });
          snapshot(sid);
          return;
        }
      }
      agg.setClarifySubmitting(requestId, false);
      snapshot(sid);
    },

    async switchModel(sid, model, provider) {
      const value = provider ? `${model} --provider ${provider}` : model;
      const result = await getRpc().call<{warning?: string; value?: string}>(
        'config.set',
        {key: 'model', value, session_id: sid},
      );
      return result?.warning ?? '';
    },

    async fetchModelOptions(sid) {
      return getRpc().call<ModelOptionsResult>(
        'model.options',
        sid ? {session_id: sid} : undefined,
      );
    },

    async setReasoningLevel(sid, level, globalScope) {
      await getRpc().call('config.set', {
        key: 'reasoning',
        value: level,
        session_id: sid,
        ...(globalScope ? {scope: 'global'} : null),
      });
      // 有 live agent 时服务端随后推 session.info 整体替换 info（同值，无闪烁）；
      // agent 未建（还没跑过 turn）时不推事件——本地合并让顶栏立即反映，
      // 等 lazy build 完成后服务端的 session.info 会按 override 回填同值。
      const prev = get().bySession[sid] ?? EMPTY;
      set(s => ({
        bySession: {
          ...s.bySession,
          [sid]: {
            ...prev,
            info: {...(prev.info ?? {}), reasoning_effort: level},
          },
        },
      }));
    },

    async fetchReasoningLevel(sid) {
      const r = await getRpc().call<{value?: string}>('config.get', {
        key: 'reasoning',
        session_id: sid,
      });
      return typeof r?.value === 'string' ? r.value : '';
    },
  };
});

/** 测试辅助：清空全部聚合器与后台闸门缓冲（并恢复前台）。 */
export function _resetChatAggregators() {
  aggregators.clear();
  deferredSids.clear();
  deferredPatches.clear();
  deferredUsage.clear();
  openEventBuffers.clear();
  openPromises.clear();
  mountedChatCounts.clear();
  uiForeground = true;
}

/** 测试辅助：模拟 App 切后台/回前台（回前台即触发攒批重放）。 */
export function _setChatUiForeground(v: boolean) {
  uiForeground = v;
  if (v) {
    flushImpl();
  }
}
