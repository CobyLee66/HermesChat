/**
 * 会话打开提速与加载态回归（canonical 轻量 resume + transcript 分页 + 乐观跳页）：
 * - beginOpenSession 同步返回占位 key 并置 historyLoading，点击无需等 resume 即可导航；
 * - session.resume 走 omit_messages:true + display_projection:false，首屏历史取 session.transcript；
 * - resume 订阅生效后、首页 transcript 返回前到达的实时事件被缓冲并在 hydrate 后重放；
 * - 占位 key ≠ liveSid 时经 migratedTo 迁移；加载期间发送消息等打开完成后打到真实 liveSid；
 * - 更早历史按 next_cursor 向前拼接（reset:true 时替换而非重复 prepend）；
 * - 失败落 historyError 可 retrySessionOpen；TimelineView 三态与 SessionListPanel 行内 spinner。
 */

import React from 'react';
import {
  ActivityIndicator,
  FlatList,
  TouchableOpacity,
  View,
} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {TimelineView} from '../src/panels/TimelineView';
import {SessionListPanel} from '../src/panels/SessionListPanel';
import {
  beginOpenSession,
  loadOlderSessionMessages,
  retrySessionOpen,
} from '../src/panels/sessionFlows';
import {t} from '../src/i18n';
import {OLDER_TRANSCRIPT_LIMIT} from '../src/rpc/transcript';
import type {ProjectedMessage, SessionListRow} from '../src/rpc/types';
import {
  _resetChatAggregators,
  getMountedChatSids,
  useChatStore,
} from '../src/store/chat';
import {useConnectionStore} from '../src/store/connection';
import {useProfilesStore} from '../src/store/profiles';
import {useSessionsStore} from '../src/store/sessions';

jest.mock('../src/components/MarkdownText', () => ({
  MarkdownText: () => null,
}));

const mockCall = jest.fn<Promise<unknown>, [string, Record<string, unknown>?]>();
const mockRpc = {call: mockCall, isCanonical: true};

jest.mock('../src/rpc/runtime', () => ({
  getRpc: () => mockRpc,
  setRpc: jest.fn(),
  hasRpc: () => true,
}));

function row(id: string): SessionListRow {
  return {
    id,
    title: `会话-${id}`,
    preview: '',
    started_at: 100,
    message_count: 10,
    source: 'local',
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function msgTexts(sid: string): string[] {
  const items = useChatStore.getState().bySession[sid]?.items ?? [];
  const out: string[] = [];
  for (const it of items) {
    if (it.kind === 'user') {
      out.push(it.text);
    } else if (it.kind === 'assistant') {
      for (const b of it.blocks) {
        if (b.type === 'text') {
          out.push(b.text);
        }
      }
    }
  }
  return out;
}

function wirePage(rows: ProjectedMessage[], nextCursor: string | null = null) {
  return {
    session_id: 'unused',
    rows: rows.map(r => ({...r, row_kind: 'message'})),
    next_cursor: nextCursor,
    reset: false,
  };
}

function mockOpenHappy(
  storedId: string,
  liveSid: string,
  pageRows: ProjectedMessage[],
  nextCursor: string | null = 'cursor-older',
) {
  mockCall.mockImplementation(async (method: string) => {
    if (method === 'session.resume') {
      return {
        session_id: liveSid,
        stored_session_id: storedId,
        messages: [],
        messages_omitted: true,
        running: false,
        info: {model: 'model-x'},
        revision: 3,
        execution_generation: 1,
        subscription_id: 'sub1',
      };
    }
    if (method === 'session.transcript') {
      return wirePage(pageRows, nextCursor);
    }
    return {model: 'model-x'};
  });
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

describe('会话打开提速与加载态', () => {
  beforeEach(() => {
    _resetChatAggregators();
    useChatStore.setState({bySession: {}});
    useConnectionStore.setState({state: 'ready'});
    useSessionsStore.setState({
      byProfile: {},
      loading: false,
      error: null,
      stale: false,
      nsMap: null,
    });
    useProfilesStore.setState({list: []});
    mockCall.mockReset();
    mockRpc.isCanonical = true;
  });

  it('beginOpenSession 同步返回占位并置加载态，轻量 resume + transcript 首页后清加载', async () => {
    const pageDef = deferred<unknown>();
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.resume') {
        return {
          session_id: 'row1',
          stored_session_id: 'row1',
          messages: [],
          messages_omitted: true,
          running: false,
          info: {model: 'm'},
          revision: 2,
          execution_generation: 1,
        };
      }
      if (method === 'session.transcript') {
        return pageDef.promise;
      }
      return {};
    });

    const opened = beginOpenSession('work', row('row1'));
    // 同步返回（不是 Promise），调用方当场即可跳转
    expect(opened).toEqual({sessionId: 'row1', title: '会话-row1'});
    expect(useChatStore.getState().bySession.row1?.historyLoading).toBe(true);
    expect(useChatStore.getState().bySession.row1?.historyCursor).toBeNull();

    await sleep(5);
    expect(mockCall).toHaveBeenCalledWith(
      'session.resume',
      expect.objectContaining({
        session_id: 'row1',
        profile: 'work',
        omit_messages: true,
        display_projection: false,
      }),
    );

    pageDef.resolve({
      rows: [
        {row_kind: 'compaction', role: 'system', text: '压缩 handoff 不进时间线'},
        {row_kind: 'message', role: 'user', text: '最新问题'},
        {row_kind: 'message', role: 'assistant', text: '最新回答'},
      ],
      next_cursor: 'cursor-old',
      reset: false,
    });
    await sleep(20);

    const st = useChatStore.getState().bySession.row1;
    expect(st?.historyLoading).toBe(false);
    expect(st?.historyError).toBeNull();
    expect(st?.historyCursor).toBe('cursor-old');
    expect(msgTexts('row1')).toEqual(['最新问题', '最新回答']);
  });

  it('拉首页期间到达的实时事件被缓冲并在 hydrate 后重放；占位 key 经 migratedTo 迁移', async () => {
    const pageDef = deferred<unknown>();
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.resume') {
        return {
          session_id: 'live-2',
          stored_session_id: 'stored-2',
          messages: [],
          running: false,
          info: {},
          revision: 1,
          execution_generation: 1,
        };
      }
      if (method === 'session.transcript') {
        return pageDef.promise;
      }
      return {};
    });

    beginOpenSession('work', row('stored-2'));
    await sleep(10);
    // resume 已完成、transcript 仍在飞：此时到达 live-2 的 delta 应被缓冲
    useChatStore.getState().applyEvent('live-2', 'message.delta', {text: '中途流出'});
    expect(useChatStore.getState().bySession['live-2']).toBeUndefined();

    pageDef.resolve(wirePage([{role: 'assistant', text: '已有回复'}], null));
    await sleep(20);

    expect(useChatStore.getState().bySession['stored-2']?.migratedTo).toBe('live-2');
    expect(useChatStore.getState().bySession['stored-2']?.historyLoading).toBe(false);
    expect(msgTexts('live-2')).toEqual(['已有回复', '中途流出']);
    expect(useChatStore.getState().bySession['live-2']?.busy).toBe(true);
  });

  it('加载期间发送消息会等打开完成并提交到真实 liveSid，不打占位 key', async () => {
    const pageDef = deferred<unknown>();
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.resume') {
        return {
          session_id: 'live-3',
          stored_session_id: 'stored-3',
          messages: [],
          running: false,
          info: {},
        };
      }
      if (method === 'session.transcript') {
        return pageDef.promise;
      }
      return {};
    });

    beginOpenSession('work', row('stored-3'));
    await sleep(10);
    const sendP = useChatStore.getState().sendPrompt('stored-3', '在吗');
    await sleep(10);
    expect(
      mockCall.mock.calls.some(c => c[0] === 'prompt.submit'),
    ).toBe(false);

    pageDef.resolve(wirePage([], null));
    await expect(sendP).resolves.toBe(true);
    expect(mockCall).toHaveBeenCalledWith(
      'prompt.submit',
      expect.objectContaining({session_id: 'live-3', text: '在吗'}),
    );
    expect(
      mockCall.mock.calls.some(
        c => c[0] === 'prompt.submit' && c[1]?.session_id === 'stored-3',
      ),
    ).toBe(false);
    expect(msgTexts('live-3')).toContain('在吗');
  });

  it('loadOlderSessionMessages 向前拼接更早历史，游标用尽或 reset 时行为正确', async () => {
    mockOpenHappy(
      'stored-4',
      'stored-4',
      [
        {role: 'user', text: 'u2'},
        {role: 'assistant', text: 'a2'},
      ],
      'c1',
    );
    await beginOpenAndSettle('stored-4');

    mockCall.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'session.transcript') {
        expect(params).toMatchObject({
          session_id: 'stored-4',
          profile: 'work',
          limit: OLDER_TRANSCRIPT_LIMIT,
          order: 'latest',
          cursor: 'c1',
        });
        return {
          rows: [
            {row_kind: 'message', role: 'user', text: 'u1'},
            {row_kind: 'message', role: 'assistant', text: 'a1'},
          ],
          next_cursor: null,
          reset: false,
        };
      }
      return {};
    });
    await loadOlderSessionMessages('stored-4');
    expect(msgTexts('stored-4')).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(useChatStore.getState().bySession['stored-4']?.historyCursor).toBeNull();
    expect(useChatStore.getState().bySession['stored-4']?.loadingOlder).toBe(false);

    const before = mockCall.mock.calls.filter(c => c[0] === 'session.transcript').length;
    await loadOlderSessionMessages('stored-4');
    const after = mockCall.mock.calls.filter(c => c[0] === 'session.transcript').length;
    expect(after).toBe(before);

    // reset=true：游标失效，服务端重发首页，本地替换而非 prepend 重复
    useChatStore.setState(s => ({
      bySession: {
        ...s.bySession,
        'stored-4': {...s.bySession['stored-4'], historyCursor: 'c-stale'},
      },
    }));
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.transcript') {
        return {
          ...wirePage([{role: 'user', text: '重发首页'}], 'c-fresh'),
          reset: true,
        };
      }
      return {};
    });
    await loadOlderSessionMessages('stored-4');
    expect(msgTexts('stored-4')).toEqual(['重发首页']);
    expect(useChatStore.getState().bySession['stored-4']?.historyCursor).toBe('c-fresh');
  });

  it('打开失败落 historyError，retrySessionOpen 重新加载成功恢复', async () => {
    mockCall.mockRejectedValue(new Error('rpc timeout: session.resume'));
    beginOpenSession('work', row('row5'));
    await sleep(20);
    let st = useChatStore.getState().bySession.row5;
    expect(st?.historyLoading).toBe(false);
    expect(st?.historyError).toContain('rpc timeout');

    mockOpenHappy('row5', 'row5', [{role: 'user', text: '恢复成功'}], null);
    retrySessionOpen('row5');
    expect(useChatStore.getState().bySession.row5?.historyLoading).toBe(true);
    await sleep(20);
    st = useChatStore.getState().bySession.row5;
    expect(st?.historyLoading).toBe(false);
    expect(st?.historyError).toBeNull();
    expect(msgTexts('row5')).toEqual(['恢复成功']);
  });

  it('TimelineView：首屏加载中显示转圈与文案、失败显示重试按钮、卸载释放挂载追踪', () => {
    useChatStore.getState().beginSessionOpen('t1', {
      profile: 'work',
      storedSessionId: 't1',
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<TimelineView sessionId="t1" showDetail />);
    });
    const hostWithTestId = (id: string) =>
      tree.root.findAll(n => n.type === View && n.props.testID === id);
    expect(hostWithTestId('chat-history-loading')).toHaveLength(1);
    expect(tree.root.findAllByType(FlatList)).toHaveLength(0);
    expect(getMountedChatSids()).toContain('t1');

    act(() => {
      useChatStore.getState().failSessionOpen('t1', 'network down');
    });
    expect(hostWithTestId('chat-history-error')).toHaveLength(1);

    act(() => tree.unmount());
    expect(getMountedChatSids()).not.toContain('t1');
  });

  it('TimelineView：有首页后 onEndReached 触发向更早翻页', async () => {
    mockOpenHappy('stored-t2', 'stored-t2', [{role: 'user', text: 'bottom'}], 'cur-x');
    await act(async () => {
      await beginOpenAndSettle('stored-t2');
      await sleep(5);
    });
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.transcript') {
        return wirePage([{role: 'user', text: 'older'}], null);
      }
      return {};
    });

    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<TimelineView sessionId="stored-t2" showDetail />);
    });
    const list = tree.root.findByType(FlatList);
    expect(list.props.initialNumToRender).toBe(8);
    await act(async () => {
      list.props.onEndReached();
      await sleep(10);
    });
    expect(msgTexts('stored-t2')).toEqual(['older', 'bottom']);
    act(() => tree.unmount());
  });

  it('SessionListPanel 点击会话行同步触发导航回调并显示行内转圈', async () => {
    const never = deferred<unknown>();
    mockCall.mockImplementation(async (method: string) => {
      if (method === 'session.resume' || method === 'session.transcript') {
        return never.promise;
      }
      return {};
    });
    const r7 = row('row7');
    useSessionsStore.setState({
      byProfile: {work: [r7]},
      loading: false,
      refresh: jest.fn(async () => {}),
    });
    const onOpenSession = jest.fn();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(
        <SessionListPanel profile="work" onOpenSession={onOpenSession} />,
      );
    });
    const rowBtn = tree.root
      .findAllByType(TouchableOpacity)
      .find(n => typeof n.props.onLongPress === 'function');
    expect(rowBtn).toBeDefined();

    act(() => {
      rowBtn!.props.onPress();
    });
    // 不等待任何 RPC resolve，onOpenSession 已经同步触发
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith({
      sessionId: 'row7',
      title: '会话-row7',
    });
    expect(useChatStore.getState().bySession.row7?.historyLoading).toBe(true);
    expect(tree.root.findAllByType(ActivityIndicator).length).toBeGreaterThanOrEqual(1);
    expect(t('chat.loadingHistory')).toBeTruthy();

    act(() => tree.unmount());
  });
});

async function beginOpenAndSettle(id: string): Promise<void> {
  beginOpenSession('work', row(id));
  await sleep(20);
}
