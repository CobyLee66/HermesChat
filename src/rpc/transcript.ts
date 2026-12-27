/**
 * session.transcript 分页读取（canonical Hermes 1.0.x）。
 *
 * 与 session.resume 的关系：resume 带 omit_messages:true 只负责挂载订阅、
 * 恢复挂起交互与 revision/generation 围栏（官方 Desktop 冷打开同款分工），
 * 聊天显示行由 session.transcript 按页拉取（order:'latest' 首页取最新，
 * 返回 rows 仍按时间正序，next_cursor 用于向更早历史翻页）。
 *
 * 相比 session.resume 全量回包（原始 messages + display_messages 两份、
 * 单会话可达数 MB），分页首页只传最近几十行显示投影，外网 VPS 隧道下
 * 首屏传输量通常降一个数量级以上。
 */

import type {ProjectedMessage} from './types';

/** 会话打开首屏拉取的显示行数（含工具行；服务端另会附带同组 tool 结果行）。 */
export const INITIAL_TRANSCRIPT_LIMIT = 40;
/** 向上滚动加载更早历史时的单页显示行数。 */
export const OLDER_TRANSCRIPT_LIMIT = 50;
/** 断线重连恢复当前查看会话时的近期历史行数。 */
export const RECONNECT_TRANSCRIPT_LIMIT = 100;

export interface TranscriptPage {
  messages: ProjectedMessage[];
  /** 向更早一页翻页的游标；null = 已到最早一页（latest order）。 */
  nextCursor: string | null;
  /** 服务端游标失效/历史形状已变，要求以本页作为新的首页替换本地历史。 */
  reset: boolean;
}

interface TranscriptWireResult {
  rows?: unknown;
  next_cursor?: unknown;
  reset?: unknown;
}

/** 过滤 compaction handoff 行与隐藏行，保留服务端给定的显示顺序（时间正序）。 */
export function projectTranscriptRows(rows: unknown): ProjectedMessage[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  const out: ProjectedMessage[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const row = raw as Record<string, unknown>;
    if (row.row_kind === 'compaction') {
      continue;
    }
    if (row.display_kind === 'hidden' || row.display_kind === 'compaction') {
      continue;
    }
    out.push(row as unknown as ProjectedMessage);
  }
  return out;
}

export function parseTranscriptPage(raw: unknown): TranscriptPage {
  const r = (raw && typeof raw === 'object' ? raw : {}) as TranscriptWireResult;
  return {
    messages: projectTranscriptRows(r.rows),
    nextCursor:
      typeof r.next_cursor === 'string' && r.next_cursor ? r.next_cursor : null,
    reset: r.reset === true,
  };
}

type RpcLike = {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
};

/**
 * 拉取最新方向的一页显示历史。session_id 必须使用持久化/逻辑 id 且在翻页间
 * 保持同一字符串：服务端 cursor 绑定 `(session_id, order)`，换 id 会判 invalid_params。
 */
export async function fetchTranscriptPage(
  rpc: RpcLike,
  profile: string,
  sessionId: string,
  opts: {limit: number; cursor?: string | null},
): Promise<TranscriptPage> {
  const raw = await rpc.call<TranscriptWireResult>('session.transcript', {
    session_id: sessionId,
    profile,
    limit: opts.limit,
    order: 'latest',
    inline_images: true,
    ...(opts.cursor ? {cursor: opts.cursor} : {}),
  });
  return parseTranscriptPage(raw);
}

/**
 * 首页读取（带降级）：优先 session.transcript；个别旧构建若未开放该 RPC，
 * 回退 session.history（canonical 适配层同样映射到分页 transcript）。
 */
export async function fetchCanonicalInitialPage(
  rpc: RpcLike,
  profile: string,
  sessionId: string,
  limit = INITIAL_TRANSCRIPT_LIMIT,
): Promise<TranscriptPage> {
  try {
    return await fetchTranscriptPage(rpc, profile, sessionId, {limit});
  } catch {
    const r = await rpc.call<{
      messages?: ProjectedMessage[];
      next_cursor?: unknown;
    }>('session.history', {session_id: sessionId, profile, limit});
    return {
      messages: Array.isArray(r?.messages) ? r.messages : [],
      nextCursor:
        typeof r?.next_cursor === 'string' && r.next_cursor
          ? r.next_cursor
          : null,
      reset: false,
    };
  }
}
