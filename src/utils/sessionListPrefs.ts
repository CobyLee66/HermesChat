/**
 * 会话列表偏好（按 profile 记忆的筛选类别 + 排序档位）的持久化格式。
 *
 * 一个 AsyncStorage key 存 `{sort: {profile: mode}, filter: {profile: category}}`。
 * 读取时逐项校验，坏值单个丢弃（不因一条脏数据丢掉整份偏好）。
 * v0.2.8 以前的全局排序键 `hermes.sessionSort.v1` 仍只读作为未设
 * profile 选择时的兜底迁移，新写入不再使用它。
 */

import {
  isSessionFilterCategory,
  type SessionFilterCategory,
} from './sessionSources';
import {
  DEFAULT_SESSION_SORT_MODE,
  isSessionSortMode,
  type SessionSortMode,
} from './sessionSort';

export const SESSION_LIST_PREFS_STORAGE_KEY = 'hermes.sessionListPrefs.v1';
/** 旧版全局排序档位（仅升级兜底读取） */
export const LEGACY_SESSION_SORT_STORAGE_KEY = 'hermes.sessionSort.v1';

export const DEFAULT_SESSION_FILTER: SessionFilterCategory = 'all';

export interface SessionListPrefs {
  sort: Record<string, SessionSortMode>;
  filter: Record<string, SessionFilterCategory>;
}

export function emptySessionListPrefs(): SessionListPrefs {
  return { sort: {}, filter: {} };
}

function validEntries<T>(
  value: unknown,
  guard: (entry: unknown) => entry is T,
): Record<string, T> {
  const out: Record<string, T> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return out;
  }
  for (const [profile, entry] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (profile && guard(entry)) {
      out[profile] = entry;
    }
  }
  return out;
}

/** 解析持久化字符串；空/损坏/形状不对 → 空偏好（调用方保留默认档）。 */
export function parseSessionListPrefs(raw: string | null): SessionListPrefs {
  if (!raw) {
    return emptySessionListPrefs();
  }
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return emptySessionListPrefs();
    }
    const record = data as Record<string, unknown>;
    return {
      sort: validEntries(record.sort, isSessionSortMode),
      filter: validEntries(record.filter, isSessionFilterCategory),
    };
  } catch {
    return emptySessionListPrefs();
  }
}

export function serializeSessionListPrefs(prefs: SessionListPrefs): string {
  return JSON.stringify(prefs);
}

/** 该 profile 生效的排序档位：profile 选择 → 旧版全局兜底 → 默认「最近活跃」。 */
export function sessionSortModeFor(
  profile: string,
  sortByProfile: Record<string, SessionSortMode>,
  legacySortMode: SessionSortMode | null,
): SessionSortMode {
  return sortByProfile[profile] ?? legacySortMode ?? DEFAULT_SESSION_SORT_MODE;
}

/** 该 profile 生效的筛选类别：选择过就用它，否则默认「全部」。 */
export function sessionFilterFor(
  profile: string,
  filterByProfile: Record<string, SessionFilterCategory>,
): SessionFilterCategory {
  return filterByProfile[profile] ?? DEFAULT_SESSION_FILTER;
}
