/**
 * 会话列表四档排序 + 按 profile 的筛选/排序偏好持久化测试：
 * - sortSessionRows：recent 保持引用、oldestActive 反转、created 升/降序
 * - isSessionSortMode：只认四档
 * - setSortMode/setFilter 按 profile 落盘、load 恢复、坏值逐项丢弃、
 *   旧版全局 hermes.sessionSort.v1 仅作未设 profile 值的兜底
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import type {SessionListRow} from '../src/rpc/types';
import {useSessionsStore} from '../src/store/sessions';
import {
  DEFAULT_SESSION_FILTER,
  LEGACY_SESSION_SORT_STORAGE_KEY,
  SESSION_LIST_PREFS_STORAGE_KEY,
  parseSessionListPrefs,
  sessionFilterFor,
  sessionSortModeFor,
} from '../src/utils/sessionListPrefs';
import {
  DEFAULT_SESSION_SORT_MODE,
  isSessionSortMode,
  sortSessionRows,
} from '../src/utils/sessionSort';

function row(id: string, startedAt: number): SessionListRow {
  return {
    id,
    title: `t-${id}`,
    preview: '',
    started_at: startedAt,
    message_count: 1,
    source: 'tui',
  };
}

describe('sortSessionRows', () => {
  const rows = [row('a', 100), row('b', 300), row('c', 200)];

  it('recent：原样返回（同一引用，store 已按最近活跃排序）', () => {
    expect(sortSessionRows(rows, 'recent')).toBe(rows);
  });

  it('oldestActive：把最近活跃序反过来，不改输入数组', () => {
    const out = sortSessionRows(rows, 'oldestActive');
    expect(out.map(r => r.id)).toEqual(['c', 'b', 'a']);
    expect(rows.map(r => r.id)).toEqual(['a', 'b', 'c']);
    expect(out).not.toBe(rows);
  });

  it('created：started_at 降序，不改输入数组', () => {
    const out = sortSessionRows(rows, 'created');
    expect(out.map(r => r.id)).toEqual(['b', 'c', 'a']);
    expect(rows.map(r => r.id)).toEqual(['a', 'b', 'c']);
    expect(out).not.toBe(rows);
  });

  it('oldestCreated：started_at 升序', () => {
    const out = sortSessionRows(rows, 'oldestCreated');
    expect(out.map(r => r.id)).toEqual(['a', 'c', 'b']);
    expect(rows.map(r => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('created / oldestCreated：started_at 缺失/0 兜底', () => {
    const input = [row('x', 0), row('y', 5), row('z', 3)];
    expect(sortSessionRows(input, 'created').map(r => r.id)).toEqual(['y', 'z', 'x']);
    expect(sortSessionRows(input, 'oldestCreated').map(r => r.id)).toEqual([
      'x',
      'z',
      'y',
    ]);
  });
});

describe('isSessionSortMode', () => {
  it('只认四档排序', () => {
    expect(isSessionSortMode('recent')).toBe(true);
    expect(isSessionSortMode('oldestActive')).toBe(true);
    expect(isSessionSortMode('created')).toBe(true);
    expect(isSessionSortMode('oldestCreated')).toBe(true);
    expect(isSessionSortMode('both')).toBe(false);
    expect(isSessionSortMode('')).toBe(false);
    expect(isSessionSortMode(null)).toBe(false);
    expect(isSessionSortMode(undefined)).toBe(false);
  });
});

describe('per-profile 筛选/排序取值', () => {
  it('默认 = 最近活跃 / 全部（recent / all）', () => {
    expect(sessionSortModeFor('main', {}, null)).toBe('recent');
    expect(DEFAULT_SESSION_SORT_MODE).toBe('recent');
    expect(sessionFilterFor('main', {})).toBe('all');
    expect(DEFAULT_SESSION_FILTER).toBe('all');
  });

  it('profile 自己的选择优先，互不影响；未设时才用旧版全局兜底', () => {
    const sort = {main: 'oldestCreated'} as const;
    expect(sessionSortModeFor('main', sort, 'created')).toBe('oldestCreated');
    expect(sessionSortModeFor('work', sort, 'created')).toBe('created');
    expect(sessionFilterFor('main', {main: 'chats'})).toBe('chats');
    expect(sessionFilterFor('work', {main: 'chats'})).toBe('all');
  });

  it('parseSessionListPrefs 逐项过滤坏值，JSON 损坏返回空偏好', () => {
    const parsed = parseSessionListPrefs(
      JSON.stringify({
        sort: {main: 'oldestActive', bad: 'nope'},
        filter: {main: 'automation', bad: 'invalid'},
      }),
    );
    expect(parsed).toEqual({
      sort: {main: 'oldestActive'},
      filter: {main: 'automation'},
    });
    expect(parseSessionListPrefs('{broken')).toEqual({sort: {}, filter: {}});
    expect(parseSessionListPrefs('[]')).toEqual({sort: {}, filter: {}});
    expect(parseSessionListPrefs(null)).toEqual({sort: {}, filter: {}});
  });
});

describe('按 profile 的筛选/排序偏好持久化', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    useSessionsStore.setState({
      byProfile: {},
      loading: false,
      error: null,
      stale: false,
      nsMap: null,
      sortModeByProfile: {},
      filterByProfile: {},
      legacySortMode: null,
    });
  });

  it('setSortMode / setFilter：只改当前 profile，立即生效并落盘', async () => {
    useSessionsStore.getState().setSortMode('main', 'oldestActive');
    useSessionsStore.getState().setFilter('main', 'chats');

    expect(useSessionsStore.getState().sortModeByProfile).toEqual({
      main: 'oldestActive',
    });
    expect(useSessionsStore.getState().filterByProfile).toEqual({main: 'chats'});
    await Promise.resolve();
    expect(
      JSON.parse((await AsyncStorage.getItem(SESSION_LIST_PREFS_STORAGE_KEY)) || ''),
    ).toEqual({
      sort: {main: 'oldestActive'},
      filter: {main: 'chats'},
    });

    useSessionsStore.getState().setSortMode('work', 'oldestCreated');
    useSessionsStore.getState().setFilter('work', 'automation');
    expect(useSessionsStore.getState().sortModeByProfile).toEqual({
      main: 'oldestActive',
      work: 'oldestCreated',
    });
    expect(useSessionsStore.getState().filterByProfile).toEqual({
      main: 'chats',
      work: 'automation',
    });
  });

  it('loadSessionListPreferences：恢复每个 profile 的筛选与排序', async () => {
    await AsyncStorage.setItem(
      SESSION_LIST_PREFS_STORAGE_KEY,
      JSON.stringify({
        sort: {main: 'oldestActive', work: 'created'},
        filter: {main: 'chats', work: 'automation'},
      }),
    );
    await useSessionsStore.getState().loadSessionListPreferences();
    const state = useSessionsStore.getState();
    expect(state.sortModeByProfile).toEqual({
      main: 'oldestActive',
      work: 'created',
    });
    expect(state.filterByProfile).toEqual({main: 'chats', work: 'automation'});
  });

  it('load 时坏 JSON / 坏条目被忽略，保留默认值', async () => {
    await AsyncStorage.setItem(SESSION_LIST_PREFS_STORAGE_KEY, '{broken');
    await useSessionsStore.getState().loadSessionListPreferences();
    expect(useSessionsStore.getState().sortModeByProfile).toEqual({});
    expect(useSessionsStore.getState().filterByProfile).toEqual({});

    await AsyncStorage.setItem(
      SESSION_LIST_PREFS_STORAGE_KEY,
      JSON.stringify({
        sort: {main: 'created', bad: 'no'},
        filter: {main: 'all', bad: 'no'},
      }),
    );
    await useSessionsStore.getState().loadSessionListPreferences();
    expect(useSessionsStore.getState().sortModeByProfile).toEqual({main: 'created'});
    expect(useSessionsStore.getState().filterByProfile).toEqual({main: 'all'});
  });

  it('旧版全局排序偏好只作未设 profile 值的兜底（升级迁移）', async () => {
    await AsyncStorage.setItem(LEGACY_SESSION_SORT_STORAGE_KEY, 'created');
    await useSessionsStore.getState().loadSessionListPreferences();
    const state = useSessionsStore.getState();
    expect(state.legacySortMode).toBe('created');
    expect(sessionSortModeFor('main', state.sortModeByProfile, state.legacySortMode)).toBe(
      'created',
    );
    useSessionsStore.getState().setSortMode('main', 'oldestActive');
    const next = useSessionsStore.getState();
    expect(sessionSortModeFor('main', next.sortModeByProfile, next.legacySortMode)).toBe(
      'oldestActive',
    );
    expect(sessionSortModeFor('work', next.sortModeByProfile, next.legacySortMode)).toBe(
      'created',
    );
  });
});
