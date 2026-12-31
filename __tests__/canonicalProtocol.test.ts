import {
  CanonicalSessionProtocol,
  mergeCanonicalSessionListRows,
  usageFromCanonicalStats,
  type RpcCaller,
} from '../src/rpc/canonicalProtocol';
import {RpcClient} from '../src/rpc/client';
import {setRpc} from '../src/rpc/runtime';
import {createSessionFlow, openSessionFlow} from '../src/panels/sessionFlows';
import {_resetChatAggregators, useChatStore} from '../src/store/chat';
import {useConnectionStore} from '../src/store/connection';
import {useSessionsStore} from '../src/store/sessions';
import type {
  GatewayEventFrame,
  SessionListRow,
  SessionResumeResult,
} from '../src/rpc/types';

interface Call {
  method: string;
  params?: Record<string, unknown>;
}

function snapshot(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: 'stored1',
    stored_session_id: 'stored1',
    message_count: 2,
    messages: [
      {role: 'assistant', content: '模型原始消息', tool_calls: []},
      {role: 'tool', content: '原始工具结果', tool_call_id: 'call1'},
    ],
    display_messages: [
      {role: 'user', text: '查看文件'},
      {
        role: 'tool',
        name: 'exec',
        context: 'ls -la',
        args: {command: 'ls -la'},
        content: 'ok',
        row_id: 9,
      },
    ],
    info: {model: 'model-x'},
    running: false,
    revision: 3,
    execution_generation: 7,
    subscription_id: 'subscription1',
    prompts: [],
    ...extra,
  };
}

function mockNext(
  handler: (call: Call) => unknown,
): {next: RpcCaller; calls: Call[]} {
  const calls: Call[] = [];
  const next: RpcCaller = async <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> => {
    const call = {method, params};
    calls.push(call);
    return handler(call) as T;
  };
  return {next, calls};
}

describe('CanonicalSessionProtocol 会话与历史投影', () => {
  it('新建会话移除 cols 和空标题，带幂等 id 与 gui source', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => snapshot({display_messages: []}));
    await protocol.call('session.create', {profile: 'main', cols: 100, title: ''}, next);
    await protocol.call('session.create', {profile: 'main', cols: 100, title: '命名会话'}, next);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      method: 'session.create',
      params: {
        profile: 'main',
        request_id: expect.any(String),
        source: 'gui',
      },
    });
    expect(calls[0].params).not.toHaveProperty('cols');
    expect(calls[0].params).not.toHaveProperty('title');
    expect(calls[1].params).toMatchObject({title: '命名会话'});
  });

  it('默认模型创建把旧 reasoning_effort 转为 canonical reasoning', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => snapshot({display_messages: []}));

    await protocol.call(
      'session.create',
      {
        profile: 'main',
        model: 'm1',
        provider: 'openai',
        reasoning_effort: 'high',
      },
      next,
    );

    expect(calls[0].params).toMatchObject({
      model: 'm1',
      provider: 'openai',
      reasoning: 'high',
    });
    expect(calls[0].params).not.toHaveProperty('reasoning_effort');
  });

  it('resume 请求 display_projection，工具名称/参数来自 display_messages', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => snapshot());
    const result = await protocol.call<SessionResumeResult>(
      'session.resume',
      {session_id: 'stored1', profile: 'main', cols: 100},
      next,
    );

    expect(calls[0]).toEqual({
      method: 'session.resume',
      params: {
        session_id: 'stored1',
        profile: 'main',
        cols: 100,
        display_projection: true,
      },
    });
    expect(result.messages).toHaveLength(2);
    expect(result.messages?.[1]).toMatchObject({
      role: 'tool',
      name: 'exec',
      context: 'ls -la',
      args: {command: 'ls -la'},
    });
    expect(result.messages?.[1]).not.toHaveProperty('tool_call_id');
    expect(result.info).toMatchObject({
      model: 'model-x',
      revision: 3,
      execution_generation: 7,
    });
  });

  it('session.resume omit_messages:true 关闭 display_projection，session.transcript 按 profile 透传', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call =>
      call.method === 'session.resume'
        ? {
            session_id: 'stored1',
            stored_session_id: 'stored1',
            messages: [],
            messages_omitted: true,
            message_count: 180,
            running: false,
            revision: 9,
            execution_generation: 4,
            subscription_id: 'sub9',
            info: {model: 'model-x'},
          }
        : {session_id: 'stored1', rows: [{role: 'user', text: 'hi'}], next_cursor: null},
    );
    const r = await protocol.call<SessionResumeResult>(
      'session.resume',
      {session_id: 'stored1', profile: 'work', cols: 100, omit_messages: true},
      next,
    );
    expect(calls[0]).toEqual({
      method: 'session.resume',
      params: {
        session_id: 'stored1',
        profile: 'work',
        cols: 100,
        omit_messages: true,
        display_projection: false,
      },
    });
    expect(r.messages).toEqual([]);
    expect(r.info?.revision).toBe(9);

    await protocol.call(
      'session.transcript',
      {session_id: 'stored1', limit: 40, order: 'latest', inline_images: true},
      next,
    );
    expect(calls[1]).toEqual({
      method: 'session.transcript',
      params: {
        session_id: 'stored1',
        profile: 'work',
        limit: 40,
        order: 'latest',
        inline_images: true,
      },
    });
  });

  it('历史重拉改走 session.transcript，并滤掉 compaction 行', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => ({
      rows: [
        {row_kind: 'message', role: 'tool', name: 'exec', context: 'pwd'},
        {row_kind: 'compaction', role: 'system', text: '摘要'},
      ],
    }));
    const result = await protocol.call<{messages: unknown[]}>(
      'session.history',
      {session_id: 'stored1'},
      next,
    );
    expect(calls[0]).toEqual({
      method: 'session.transcript',
      params: {
        session_id: 'stored1',
        limit: 500,
        order: 'latest',
        inline_images: true,
      },
    });
    expect(result.messages).toEqual([
      {row_kind: 'message', role: 'tool', name: 'exec', context: 'pwd'},
    ]);
  });
});

describe('CanonicalSessionProtocol 挂起交互与控制', () => {
  it('resume prompts 恢复旧卡片形状，中断/审批/澄清带 generation 与 prompt_id', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot({
          prompts: [
            {
              kind: 'approval',
              prompt_id: 'approval1',
              execution_generation: 7,
              command: 'ls',
              choices: ['once', 'deny'],
            },
            {
              kind: 'clarify',
              prompt_id: 'clarify1',
              execution_generation: 7,
              question: '继续吗？',
              choices: ['是', '否'],
            },
          ],
        });
      }
      return {ok: true};
    });
    const resumed = await protocol.call<SessionResumeResult>(
      'session.resume',
      {session_id: 'stored1', profile: 'main'},
      next,
    );
    expect(resumed.pending_approval).toEqual([
      expect.objectContaining({request_id: 'approval1', prompt_id: 'approval1'}),
    ]);
    expect(resumed.pending_clarify).toEqual([
      expect.objectContaining({request_id: 'clarify1', prompt_id: 'clarify1'}),
    ]);

    await protocol.call('session.interrupt', {session_id: 'stored1'}, next);
    await protocol.call(
      'approval.respond',
      {session_id: 'stored1', request_id: 'approval1', choice: 'once'},
      next,
    );
    await protocol.call(
      'clarify.respond',
      {request_id: 'clarify1', question_id: 'q0', answer: '是'},
      next,
    );

    expect(calls.slice(1).map(call => call.params)).toEqual([
      {session_id: 'stored1', execution_generation: 7, profile: 'main'},
      {
        session_id: 'stored1',
        choice: 'once',
        execution_generation: 7,
        prompt_id: 'approval1',
        profile: 'main',
      },
      {
        session_id: 'stored1',
        answer: '是',
        execution_generation: 7,
        prompt_id: 'clarify1',
        profile: 'main',
      },
    ]);
  });

  it('live prompt_id 事件归一化为 request_id，settled 后拒绝迟到应答', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call =>
      call.method === 'session.resume' ? snapshot() : {ok: true},
    );
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    const event: GatewayEventFrame['params'] = {
      type: 'approval.request',
      session_id: 'stored1',
      payload: {
        prompt_id: 'approval-live',
        execution_generation: 8,
        command: 'pwd',
        choices: ['once', 'deny'],
      },
    };
    const normalized = protocol.normalizeEvent(event);
    expect(normalized.payload).toMatchObject({
      prompt_id: 'approval-live',
      request_id: 'approval-live',
    });

    await protocol.call(
      'approval.respond',
      {session_id: 'stored1', request_id: 'approval-live', choice: 'once'},
      next,
    );
    expect(calls.at(-1)?.params).toEqual({
      session_id: 'stored1',
      choice: 'once',
      execution_generation: 8,
      prompt_id: 'approval-live',
      profile: 'main',
    });

    protocol.normalizeEvent({
      type: 'approval.settled',
      session_id: 'stored1',
      payload: {prompt_id: 'approval-live'},
    });
    await expect(
      protocol.call(
        'approval.respond',
        {session_id: 'stored1', request_id: 'approval-live', choice: 'deny'},
        next,
      ),
    ).rejects.toThrow('Prompt is stale');
  });
});

describe('CanonicalSessionProtocol 用量、改名、删除与模型设置', () => {
  it('session.stats 转成旧 usage 字段', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => ({
      model: 'model-y',
      input_tokens: 100,
      output_tokens: 40,
      prompt_tokens: 160,
      completion_tokens: 40,
      total_tokens: 140,
      reasoning_tokens: 5,
      api_calls: 2,
      last_prompt_tokens: 90,
      context_length: 200,
      context_source: 'provider_usage',
      compression_count: 1,
      active_subagents: 3,
    }));
    const usage = await protocol.call<ReturnType<typeof usageFromCanonicalStats>>(
      'session.usage',
      {session_id: 'stored1'},
      next,
    );
    expect(calls[0].method).toBe('session.stats');
    expect(usage).toMatchObject({
      model: 'model-y',
      input: 100,
      output: 40,
      total: 140,
      calls: 2,
      context_used: 90,
      context_max: 200,
      context_percent: 45,
      compressions: 1,
      active_subagents: 3,
    });
  });

  it('只读标题走 session.info；改名走 revision 围栏并采用新 revision', async () => {
    const protocol = new CanonicalSessionProtocol();
    let revision = 3;
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'session.info') {
        return {title: '权威标题'};
      }
      if (call.method === 'session.mutate') {
        revision += 1;
        return {session_id: 'stored1', revision, title: '新标题'};
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    const read = await protocol.call<{title?: string; session_key?: string}>(
      'session.title',
      {session_id: 'stored1'},
      next,
    );
    expect(read).toEqual({title: '权威标题', session_key: 'stored1'});

    await protocol.call('session.title', {session_id: 'stored1', title: '新标题'}, next);
    await protocol.call('session.title', {session_id: 'stored1', title: '再改名'}, next);
    const mutations = calls.filter(call => call.method === 'session.mutate');
    expect(mutations[0].params).toMatchObject({
      session_id: 'stored1',
      expected_revision: 3,
      operation: 'rename',
      payload: {title: '新标题'},
    });
    expect(mutations[0].params).not.toHaveProperty('expected_generation');
    expect(mutations[1].params).toMatchObject({expected_revision: 4});
  });

  it('未打开会话删除时先补 revision/generation，再发 delete mutation', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot({revision: 12, execution_generation: 4});
      }
      if (call.method === 'session.mutate') {
        return {session_id: 'stored1', operation: 'delete', revision: 13};
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.delete', {session_id: 'stored1', profile: 'main'}, next);

    expect(calls[0]).toEqual({
      method: 'session.resume',
      params: {
        session_id: 'stored1',
        profile: 'main',
        omit_messages: true,
        display_projection: true,
      },
    });
    expect(calls[1].params).toMatchObject({
      session_id: 'stored1',
      expected_revision: 12,
      expected_generation: 4,
      operation: 'delete',
      payload: {},
    });
  });

  it('模型列表与思考等级读取复用 resume 学到的 owner profile', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'model.options') {
        return {providers: [], model: 'model-x', provider: 'custom:test'};
      }
      if (call.method === 'config.get') {
        return {value: 'medium'};
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    await protocol.call('model.options', {session_id: 'stored1'}, next);
    await protocol.call(
      'config.get',
      {key: 'reasoning', session_id: 'stored1'},
      next,
    );

    expect(calls.slice(1)).toEqual([
      {
        method: 'model.options',
        params: {session_id: 'stored1', profile: 'main'},
      },
      {
        method: 'config.get',
        params: {key: 'reasoning', session_id: 'stored1', profile: 'main'},
      },
    ]);
  });

  it('切模型与会话级 reasoning 走 mutation，并推进 generation', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'session.mutate') {
        return {
          session_id: 'stored1',
          revision: 4,
          execution_generation: 8,
          status: 'complete',
          effort: call.params?.payload && (call.params.payload as {effort?: string}).effort,
        };
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    await protocol.call(
      'config.set',
      {key: 'model', value: 'model-z --provider custom:test', session_id: 'stored1'},
      next,
    );
    await protocol.call(
      'config.set',
      {key: 'reasoning', value: 'high', session_id: 'stored1'},
      next,
    );
    const mutations = calls.filter(call => call.method === 'session.mutate');
    expect(mutations[0].params).toMatchObject({
      expected_revision: 3,
      expected_generation: 7,
      operation: 'model',
      payload: {model: 'model-z', provider: 'custom:test'},
    });
    expect(mutations[1].params).toMatchObject({
      expected_revision: 4,
      expected_generation: 8,
      operation: 'reasoning',
      payload: {effort: 'high'},
    });
  });

  it('围栏冲突按服务端新值重试一次，连续拒绝不循环', async () => {
    const protocol = new CanonicalSessionProtocol();
    let modelAttempts = 0;
    let reasoningAttempts = 0;
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'session.mutate') {
        const operation = call.params?.operation;
        if (operation === 'model') {
          modelAttempts += 1;
          if (modelAttempts === 1) {
            throw Object.assign(new Error('revision_conflict'), {
              data: {reason: 'revision_conflict', revision: 5, execution_generation: 8},
            });
          }
          return {
            session_id: 'stored1',
            operation: 'model',
            model: 'model-z',
            revision: 6,
            execution_generation: 8,
          };
        }
        reasoningAttempts += 1;
        throw Object.assign(new Error('stale_generation'), {
          data: {reason: 'stale_generation', revision: 6, execution_generation: 9},
        });
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    await protocol.call(
      'config.set',
      {key: 'model', value: 'model-z --provider custom:test', session_id: 'stored1'},
      next,
    );
    await expect(
      protocol.call(
        'config.set',
        {key: 'reasoning', value: 'high', session_id: 'stored1'},
        next,
      ),
    ).rejects.toThrow('stale_generation');

    const mutations = calls.filter(call => call.method === 'session.mutate');
    expect(modelAttempts).toBe(2);
    expect(reasoningAttempts).toBe(2);
    expect(mutations.map(call => call.params?.expected_revision)).toEqual([3, 5, 6, 6]);
    expect(mutations.map(call => call.params?.expected_generation)).toEqual([7, 8, 8, 9]);
    expect(mutations[1].params?.request_id).not.toBe(mutations[0].params?.request_id);
    expect(mutations[3].params?.request_id).not.toBe(mutations[2].params?.request_id);
  });

  it('模型与思考等级同时提交时，后提交者冲突重试且回执不倒退', async () => {
    const protocol = new CanonicalSessionProtocol();
    let completeModel!: (value: Record<string, unknown>) => void;
    let reasoningAttempts = 0;
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'session.mutate') {
        if (call.params?.operation === 'model') {
          return new Promise(resolve => {
            completeModel = resolve;
          });
        }
        reasoningAttempts += 1;
        if (reasoningAttempts === 1) {
          throw Object.assign(new Error('revision_conflict'), {
            data: {reason: 'revision_conflict', revision: 4, execution_generation: 8},
          });
        }
        return {
          session_id: 'stored1',
          operation: 'reasoning',
          effort: 'high',
          revision: 5,
          execution_generation: 8,
        };
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    const model = protocol.call(
      'config.set',
      {key: 'model', value: 'model-z --provider custom:test', session_id: 'stored1'},
      next,
    );
    await Promise.resolve();
    await Promise.resolve();
    await protocol.call(
      'config.set',
      {key: 'reasoning', value: 'high', session_id: 'stored1'},
      next,
    );
    completeModel({
      session_id: 'stored1',
      operation: 'model',
      model: 'model-z',
      revision: 4,
      execution_generation: 8,
    });
    await model;

    const mutations = calls.filter(call => call.method === 'session.mutate');
    expect(reasoningAttempts).toBe(2);
    expect(mutations.map(call => call.params?.expected_revision)).toEqual([3, 3, 4]);
    expect(mutations.map(call => call.params?.expected_generation)).toEqual([7, 7, 8]);
    await protocol.call(
      'config.set',
      {key: 'reasoning', value: 'max', session_id: 'stored1'},
      next,
    );
    expect(calls.at(-1)?.params).toMatchObject({
      expected_revision: 5,
      expected_generation: 8,
    });
  });

  it('旧 mutation 的迟到冲突不重试，也不倒退新请求的围栏', async () => {
    const protocol = new CanonicalSessionProtocol();
    let rejectA!: (error: unknown) => void;
    const {next, calls} = mockNext(call => {
      if (call.method === 'session.resume') {
        return snapshot();
      }
      if (call.method === 'session.mutate') {
        const payload = call.params?.payload as {model?: string};
        if (payload.model === 'a') {
          return new Promise((_resolve, reject) => {
            rejectA = reject;
          });
        }
        return {
          session_id: 'stored1',
          operation: 'model',
          model: payload.model,
          revision: 7,
          execution_generation: 9,
        };
      }
      throw new Error(`unexpected: ${call.method}`);
    });
    await protocol.call('session.resume', {session_id: 'stored1', profile: 'main'}, next);
    const setModel = (model: string) =>
      protocol.call('config.set', {key: 'model', value: model, session_id: 'stored1'}, next);

    const a = setModel('a');
    await Promise.resolve();
    await Promise.resolve();
    await setModel('b');
    rejectA(
      Object.assign(new Error('revision_conflict'), {
        data: {reason: 'revision_conflict', revision: 5, execution_generation: 8},
      }),
    );
    await expect(a).rejects.toThrow('revision_conflict');
    await setModel('c');

    const mutations = calls.filter(call => call.method === 'session.mutate');
    expect(mutations.map(call => (call.params?.payload as {model?: string}).model)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(mutations[2].params).toMatchObject({
      expected_revision: 7,
      expected_generation: 9,
    });
  });

  it('prompt.submit 自动带 submission_id', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(() => ({status: 'queued'}));
    await protocol.call('prompt.submit', {session_id: 'stored1', text: 'hello'}, next);
    expect(calls[0].params).toEqual({
      session_id: 'stored1',
      text: 'hello',
      submission_id: expect.any(String),
    });
    expect(calls[0].params).not.toHaveProperty('attachments');
  });

  it('显式附件模式：detach 只改本地清单，submit 携带剩余图片并消费', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.method === 'image.attach_bytes') {
        const filename = String(call.params?.filename);
        return {path: `/images/${filename}`, mime: 'image/png'};
      }
      return {status: 'queued'};
    });
    await protocol.call(
      'image.attach_bytes',
      {session_id: 'stored1', content_base64: 'YQ==', filename: 'a.png'},
      next,
    );
    await protocol.call(
      'image.attach_bytes',
      {session_id: 'stored1', content_base64: 'Yg==', filename: 'b.png'},
      next,
    );
    const detached = await protocol.call<{count: number}>(
      'image.detach',
      {session_id: 'stored1', path: '/images/a.png'},
      next,
    );
    expect(detached.count).toBe(1);
    expect(calls.some(call => call.method === 'image.detach')).toBe(false);

    await protocol.call('prompt.submit', {session_id: 'stored1', text: '看图'}, next);
    expect(calls.at(-1)?.params).toMatchObject({
      attachments: [{path: '/images/b.png', mime: 'image/png'}],
    });
    await protocol.call('prompt.submit', {session_id: 'stored1', text: '下一条'}, next);
    expect(calls.at(-1)?.params).not.toHaveProperty('attachments');
  });
});

describe('canonical session.list 合并 live 与 stored', () => {
  it('stored 只列已结束会话：live 里的执行中会话合并到最前并补齐 preview', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call => {
      if (call.params?.scope === 'stored') {
        return {
          sessions: [
            {
              id: 'old',
              session_id: 'old',
              title: '旧会话',
              preview: '旧预览',
              source: 'tui',
              started_at: 10,
              message_count: 2,
            },
          ],
          scope: 'stored',
        };
      }
      return {
        sessions: [
          {
            id: 'running',
            session_id: 'running',
            title: '执行中',
            source: 'gui',
            started_at: 90,
            message_count: 0,
            running: true,
          },
        ],
        scope: 'live',
      };
    });

    const result = await protocol.call<{
      sessions: SessionListRow[];
      scope: string;
    }>(
      'session.list',
      {profile: 'main', limit: 100, scope: 'stored'},
      next,
    );

    expect(calls.map(call => call.params?.scope)).toEqual(['stored', 'live']);
    expect(calls[0].params).toMatchObject({picker: true});
    expect(calls[1].params).toEqual({
      profile: 'main',
      limit: 100,
      scope: 'live',
      picker: true,
    });
    expect(result.scope).toBe('stored');
    expect(result.sessions.map(row => row.id)).toEqual(['running', 'old']);
    expect(result.sessions[0]).toMatchObject({
      id: 'running',
      title: '执行中',
      preview: '',
      started_at: 90,
      message_count: 0,
      source: 'gui',
      running: true,
    });
    expect(result.sessions[1]).toMatchObject({id: 'old', preview: '旧预览'});
  });

  it('picker 的 last_active_at 映射为 last_active，并按活跃时间而非创建时间排序', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next} = mockNext(call =>
      call.params?.scope === 'stored'
        ? {
            sessions: [
              {
                id: 'older-activity',
                session_id: 'older-activity',
                title: '新创建但久未活动',
                source: 'tui',
                started_at: 500,
                last_active_at: 100,
                message_count: 1,
              },
            ],
            scope: 'stored',
          }
        : {
            sessions: [
              {
                id: 'newer-activity',
                session_id: 'newer-activity',
                title: '老创建但刚活跃',
                source: 'gui',
                started_at: 100,
                last_active_at: 300,
                message_count: 1,
                running: true,
              },
            ],
            scope: 'live',
          },
    );
    const result = await protocol.call<{sessions: SessionListRow[]}>(
      'session.list',
      {profile: 'main', limit: 100, scope: 'stored'},
      next,
    );
    expect(result.sessions.map(row => row.id)).toEqual([
      'newer-activity',
      'older-activity',
    ]);
    expect(result.sessions[0]).toMatchObject({last_active: 300});
    expect(result.sessions[1]).toMatchObject({last_active: 100});
  });

  it('同 id 同时在两边出现时只保留一行：live 的 running + stored 的 preview', () => {
    const merged = mergeCanonicalSessionListRows(
      [
        {
          id: 'same',
          session_id: 'same',
          title: '同一会话',
          preview: '旧预览',
          source: 'tui',
          started_at: 10,
          message_count: 4,
          running: false,
        },
      ],
      [
        {
          id: 'same',
          session_id: 'same',
          title: '同一会话',
          source: 'tui',
          started_at: 10,
          message_count: 4,
          running: true,
        },
      ],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'same',
      preview: '旧预览',
      running: true,
    });
  });

  it('live 查询失败时仍返回 stored 历史（不因新查询拖垮列表）', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next} = mockNext(call => {
      if (call.params?.scope === 'stored') {
        return {
          sessions: [
            {
              id: 'old',
              session_id: 'old',
              title: '旧会话',
              source: 'tui',
              started_at: 10,
              message_count: 2,
            },
          ],
          scope: 'stored',
        };
      }
      throw new Error('invalid_params');
    });

    const result = await protocol.call<{sessions: SessionListRow[]}>(
      'session.list',
      {profile: 'main', limit: 100, scope: 'stored'},
      next,
    );
    expect(result.sessions.map(row => row.id)).toEqual(['old']);
  });

  it('stored 的 query/cursor 不传给 live，其他 scope 原样直通', async () => {
    const protocol = new CanonicalSessionProtocol();
    const {next, calls} = mockNext(call =>
      call.params?.scope === 'live'
        ? {sessions: [], scope: 'live'}
        : {sessions: [], scope: 'stored', next_cursor: 'cur'},
    );
    await protocol.call(
      'session.list',
      {profile: 'main', scope: 'stored', query: 'needle', cursor: 'cur'},
      next,
    );
    expect(calls[1].params).toEqual({
      profile: 'main',
      scope: 'live',
      picker: true,
    });
    expect(calls[0].params).toMatchObject({query: 'needle', cursor: 'cur'});

    calls.length = 0;
    await protocol.call(
      'session.list',
      {profile: 'main', scope: 'live'},
      next,
    );
    expect(calls).toHaveLength(1);
  });
});

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  static responses: Array<(request: Call & {id: number}) => unknown> = [];

  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: {code: number; reason: string}) => void) | null = null;
  onmessage: ((event: {data: string}) => void) | null = null;
  sent: Array<Call & {id: number}> = [];

  constructor(_url: string) {
    FakeWebSocket.instances.push(this);
  }

  emit(frame: unknown): void {
    this.onmessage?.({data: JSON.stringify(frame)});
  }

  ready(sessionAuthority: boolean): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
    this.emit({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        type: 'gateway.ready',
        payload: {session_authority: sessionAuthority},
      },
    });
  }

  send(raw: string): void {
    const request = JSON.parse(raw) as Call & {id: number};
    this.sent.push(request);
    const handler = FakeWebSocket.responses.shift();
    const result = handler ? handler(request) : snapshot({display_messages: []});
    queueMicrotask(() => {
      if (result && typeof result === 'object' && 'error' in result) {
        this.emit({jsonrpc: '2.0', id: request.id, error: (result as {error: unknown}).error});
      } else {
        this.emit({jsonrpc: '2.0', id: request.id, result});
      }
    });
  }

  close(): void {
    this.readyState = 3;
  }
}

describe('RpcClient canonical 握手集成', () => {
  const originalWebSocket = global.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.responses = [];
    Object.assign(global, {WebSocket: FakeWebSocket});
  });

  afterEach(() => {
    Object.assign(global, {WebSocket: originalWebSocket});
    setRpc(null);
    _resetChatAggregators();
    useChatStore.setState({bySession: {}});
    useSessionsStore.setState({byProfile: {}, stale: false, nsMap: null});
    useConnectionStore.setState({state: 'disconnected'});
  });

  it('session_authority=true 时，真实 call 路径自动转换新建参数', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    ws.ready(true);
    await pending;
    await client.call('session.create', {
      profile: 'main',
      cols: 100,
      title: '',
      model: 'm1',
      provider: 'openai',
      reasoning_effort: 'high',
    });

    expect(ws.sent[0].method).toBe('runtime.describe');
    const create = ws.sent.find(request => request.method === 'session.create');
    expect(create?.params).toMatchObject({
      profile: 'main',
      model: 'm1',
      provider: 'openai',
      reasoning: 'high',
      source: 'gui',
      request_id: expect.any(String),
    });
    expect(create?.params).not.toHaveProperty('cols');
    expect(create?.params).not.toHaveProperty('title');
    expect(create?.params).not.toHaveProperty('reasoning_effort');
    client.disconnect();
  });

  it('新建与打开历史会话的完整 flow 用轻量 resume + transcript 首页恢复工具卡', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    FakeWebSocket.responses.push(
      () => ({capabilities: [], session_create: {sources: ['gui'], parameters: []}}),
      () => snapshot({session_id: 'new-session', stored_session_id: 'new-session', display_messages: []}),
      () => snapshot({messages: [], display_messages: undefined, messages_omitted: true}),
      () => ({
        session_id: 'stored1',
        rows: [
          {row_kind: 'compaction', role: 'system', text: '压缩摘要 handoff'},
          {row_kind: 'message', role: 'user', text: '查看文件'},
          {
            row_kind: 'message',
            role: 'tool',
            name: 'exec',
            context: 'ls -la',
            args: {command: 'ls -la'},
            content: 'ok',
            row_id: 9,
          },
        ],
        next_cursor: null,
        reset: false,
      }),
      () => ({model: 'model-x', input_tokens: 0, output_tokens: 0, total_tokens: 0}),
    );
    ws.ready(true);
    await pending;
    setRpc(client);
    useConnectionStore.setState({state: 'ready'});
    _resetChatAggregators();
    useChatStore.setState({bySession: {}});
    useSessionsStore.setState({byProfile: {}, stale: false, nsMap: null});

    const created = await createSessionFlow('main');
    expect(created.sessionId).toBe('new-session');
    expect(useChatStore.getState().bySession['new-session']?.pendingFirstSubmit).toBe(true);

    const row: SessionListRow = {
      id: 'stored1',
      title: '历史会话',
      preview: '',
      started_at: 0,
      message_count: 2,
      source: 'tui',
    };
    await openSessionFlow('main', row);
    const items = useChatStore.getState().bySession.stored1?.items ?? [];
    const tools = items.flatMap(item =>
      item.kind === 'assistant'
        ? item.blocks.filter(block => block.type === 'tool').map(block => block.tool)
        : [],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'exec',
      context: 'ls -la',
      args: {command: 'ls -la'},
      result: 'ok',
    });
    const resumeWire = ws.sent.find(r => r.method === 'session.resume');
    expect(resumeWire?.params).toMatchObject({
      session_id: 'stored1',
      omit_messages: true,
      display_projection: false,
    });
    const transcriptWire = ws.sent.find(r => r.method === 'session.transcript');
    expect(transcriptWire?.params).toMatchObject({
      session_id: 'stored1',
      profile: 'main',
      order: 'latest',
      inline_images: true,
    });
    expect(
      items.some(it => it.kind === 'system' && it.text.includes('压缩摘要')),
    ).toBe(false);
    client.disconnect();
  });

  it('真实 RpcClient 保留拒绝 data 并按新围栏重试模型 mutation', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    FakeWebSocket.responses.push(
      () => ({capabilities: [], session_create: {sources: ['gui'], parameters: []}}),
      () => snapshot(),
      () => ({
        error: {
          code: 4001,
          message: 'revision_conflict',
          data: {reason: 'revision_conflict', revision: 5, execution_generation: 8},
        },
      }),
      request => ({
        session_id: 'stored1',
        operation: 'model',
        model: (request.params?.payload as {model?: string}).model,
        revision: 6,
        execution_generation: 8,
      }),
    );
    ws.ready(true);
    await pending;
    await client.call('session.resume', {session_id: 'stored1', profile: 'main'});
    const result = await client.call<{model?: string}>('config.set', {
      key: 'model',
      value: 'model-z --provider custom:test',
      session_id: 'stored1',
    });

    expect(result.model).toBe('model-z');
    const mutations = ws.sent.filter(request => request.method === 'session.mutate');
    expect(mutations).toHaveLength(2);
    expect(mutations.map(request => request.params?.expected_revision)).toEqual([3, 5]);
    expect(mutations.map(request => request.params?.expected_generation)).toEqual([7, 8]);
    expect(mutations[1].params?.request_id).not.toBe(mutations[0].params?.request_id);
    expect(mutations.every(request => request.params?.profile === 'main')).toBe(true);
    client.disconnect();
  });

  it('canonical not_found 归一为现有恢复逻辑识别的 4007', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    FakeWebSocket.responses.push(
      () => ({capabilities: [], session_create: {sources: ['gui'], parameters: []}}),
      () => ({error: {code: 4001, message: 'not_found'}}),
    );
    ws.ready(true);
    await pending;
    await expect(
      client.call('session.resume', {session_id: 'missing', profile: 'main'}),
    ).rejects.toMatchObject({code: 4007, message: 'not_found'});
    client.disconnect();
  });

  it('canonical 列表刷新：stored 之外并入 live 的进行中会话（退出/重启后仍可见）', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    FakeWebSocket.responses.push(
      () => ({capabilities: [], session_create: {sources: ['gui'], parameters: []}}),
      () => ({
        sessions: [
          {
            id: 'old',
            session_id: 'old',
            title: '旧会话',
            source: 'tui',
            started_at: 10,
            message_count: 3,
          },
        ],
        scope: 'stored',
      }),
      () => ({
        sessions: [
          {
            id: 'running',
            session_id: 'running',
            title: '执行中',
            source: 'gui',
            started_at: 90,
            message_count: 1,
            running: true,
          },
        ],
        scope: 'live',
      }),
    );
    ws.ready(true);
    await pending;
    setRpc(client);
    useConnectionStore.setState({state: 'ready'});
    _resetChatAggregators();
    useChatStore.setState({bySession: {}});
    useSessionsStore.setState({
      byProfile: {},
      loading: false,
      error: null,
      stale: false,
      nsMap: null,
    });

    await useSessionsStore.getState().refresh('main', true);

    const rows = useSessionsStore.getState().byProfile.main;
    expect(rows.map(row => row.id)).toEqual(['running', 'old']);
    expect(rows[0]).toMatchObject({
      id: 'running',
      title: '执行中',
      preview: '',
      running: true,
    });
    const lists = ws.sent.filter(request => request.method === 'session.list');
    expect(lists.map(request => request.params?.scope)).toEqual(['stored', 'live']);
    client.disconnect();
  });

  it('无 session_authority 时保留旧版原始请求', async () => {
    const client = new RpcClient();
    const pending = client.connect('ws://example.com/api/ws');
    const ws = FakeWebSocket.instances[0];
    ws.ready(false);
    await pending;
    await client.call('session.create', {
      profile: 'main',
      cols: 100,
      title: '',
      reasoning_effort: 'high',
    });

    expect(ws.sent[0].params).toEqual({
      profile: 'main',
      cols: 100,
      title: '',
      reasoning_effort: 'high',
    });
    client.disconnect();
  });
});
