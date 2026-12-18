/**
 * sessionSort — 会话列表排序档位。
 *
 * - recent（默认，「最近活跃」）：store 里的列表已是该顺序（服务端
 *   last_active 降序 + canonical 适配层按 last_active_at 重排 + 跨库交错，
 *   见 projectProfileSessions），这里原样返回（保持引用稳定）。
 * - oldestActive（「最远活跃」）：把「最近活跃」序反过来（服务端序即权威，
 *   D033：无 last_active 数值时不用 started_at 冒充活跃时间）。
 * - created（「最近创建」）：按 started_at 降序。
 * - oldestCreated（「最早创建」）：按 started_at 升序。
 */

import type { SessionListRow } from '../rpc/types';

export type SessionSortMode =
  | 'recent'
  | 'oldestActive'
  | 'created'
  | 'oldestCreated';

export const DEFAULT_SESSION_SORT_MODE: SessionSortMode = 'recent';

export function isSessionSortMode(v: unknown): v is SessionSortMode {
  return (
    v === 'recent' ||
    v === 'oldestActive' ||
    v === 'created' ||
    v === 'oldestCreated'
  );
}

export function sortSessionRows(
  rows: SessionListRow[],
  mode: SessionSortMode,
): SessionListRow[] {
  if (mode === 'recent') {
    return rows;
  }
  if (mode === 'oldestActive') {
    return [...rows].reverse();
  }
  if (mode === 'created') {
    return [...rows].sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
  }
  return [...rows].sort((a, b) => (a.started_at || 0) - (b.started_at || 0));
}
