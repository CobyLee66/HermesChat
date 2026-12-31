import type {
  ApprovalRequestPayload,
  ClarifyRequestPayload,
  GatewayEventFrame,
  ProjectedMessage,
  SessionInfoPayload,
  SessionListRow,
  SessionResumeResult,
  UsageInfo,
} from './types';

export type RpcCaller = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

type GatewayEvent = GatewayEventFrame['params'];
type Params = Record<string, unknown>;

interface CanonicalPrompt {
  kind: 'approval' | 'clarify';
  sessionId: string;
  executionGeneration: number;
}

let requestSeq = 0;

function requestId(prefix: string): string {
  requestSeq += 1;
  return `hermeschat-${prefix}-${Date.now().toString(36)}-${requestSeq.toString(36)}`;
}

function profileKey(sessionId: string, profile: unknown): string {
  return JSON.stringify([
    typeof profile === 'string' && profile ? profile : 'default',
    sessionId,
  ]);
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function withProfile(params: Params, profile: unknown): Params {
  return typeof profile === 'string' && profile && profile !== 'default'
    ? {...params, profile}
    : params;
}

/**
 * 会话列表行的去重身份：canonical 行同时带 `id` 与 `session_id`，压缩链下
 * `id` 可能是链首行而 `session_id` 才是当前 tip。live 与 stored 用 session_id
 * 对齐，缺省再退回 id。
 */
function sessionListIdentity(row: Params): string {
  if (typeof row.session_id === 'string' && row.session_id) {
    return row.session_id;
  }
  return typeof row.id === 'string' ? row.id : '';
}

/** live feed 行没有 `preview`（也不保证字段类型），补齐业务层 SessionListRow 的必填投影。 */
function normalizeLiveSessionRow(row: Params, identity: string): SessionListRow {
  return {
    ...(row as unknown as SessionListRow),
    id: typeof row.id === 'string' && row.id ? row.id : identity,
    title: typeof row.title === 'string' ? row.title : '',
    preview: typeof row.preview === 'string' ? row.preview : '',
    started_at: numberField(row.started_at) ?? 0,
    message_count: numberField(row.message_count) ?? 0,
    source: typeof row.source === 'string' ? row.source : '',
  };
}

/** canonical picker 字段 `last_active_at` → 业务层沿用的 `last_active`。 */
function withCanonicalActivity(row: Params): Params {
  if (typeof row.last_active === 'number' || row.last_active_at === undefined) {
    return row;
  }
  const lastActive = numberField(row.last_active_at);
  return lastActive === undefined ? row : {...row, last_active: lastActive};
}

function canonicalActivity(row: SessionListRow): number {
  return numberField(row.last_active) ?? numberField(row.started_at) ?? 0;
}

/**
 * canonical `session.list` 的 stored scope 只列「已结束且无人查看」的会话；
 * 正在执行（或仍被订阅）的会话只在 live feed 里（Hermes 1.0.x
 * `gateway/session_listing.py::stored_picker_sessions` 的 `_closed_local_session`
 * 过滤）。只查 stored 的后果是：用户退出当前会话/重启 App 后，执行中的会话
 * 从列表消失，直到本轮结束才重新出现。
 *
 * 合并后按活跃时间降序（list 请求带 `picker:true`，`last_active_at` 映射到
 * `last_active`；缺失回退 started_at）；时间相同由 live 行保留在前。同 id 时
 * 保留 stored 行字段（preview/id 等），只把 running 等 live 状态覆盖过来。
 * 旧 standalone gateway 不走本适配层，其列表序仍以服务端返回序为准（D033）。
 */
export function mergeCanonicalSessionListRows(
  stored: Params[],
  live: Params[],
): SessionListRow[] {
  const storedByIdentity = new Map<string, Params>();
  for (const row of stored) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    const identity = sessionListIdentity(row);
    if (identity && !storedByIdentity.has(identity)) {
      storedByIdentity.set(identity, row);
    }
  }
  const seen = new Set<string>();
  const merged: SessionListRow[] = [];
  for (const raw of live) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const identity = sessionListIdentity(raw);
    if (!identity || seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    const storedRow = storedByIdentity.get(identity);
    merged.push(
      normalizeLiveSessionRow(
        withCanonicalActivity(
          storedRow
            ? {
                ...raw,
                ...storedRow,
                running:
                  typeof raw.running === 'boolean' ? raw.running : storedRow.running,
              }
            : raw,
        ),
        identity,
      ),
    );
  }
  for (const raw of stored) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const identity = sessionListIdentity(raw);
    if (!identity || seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    merged.push(withCanonicalActivity(raw) as unknown as SessionListRow);
  }
  return merged.sort((a, b) => canonicalActivity(b) - canonicalActivity(a));
}

/** canonical session.stats → 旧 session.usage 的顶栏投影。 */
export function usageFromCanonicalStats(stats: Params): UsageInfo {
  const input = numberField(stats.input_tokens) ?? numberField(stats.prompt_tokens) ?? 0;
  const output =
    numberField(stats.output_tokens) ?? numberField(stats.completion_tokens) ?? 0;
  const used = numberField(stats.last_prompt_tokens) ?? 0;
  const maximum = numberField(stats.context_length) ?? 0;
  const usage: UsageInfo = {
    model: typeof stats.model === 'string' ? stats.model : '',
    input,
    output,
    reasoning: numberField(stats.reasoning_tokens) ?? 0,
    prompt: numberField(stats.prompt_tokens) ?? 0,
    completion: numberField(stats.completion_tokens) ?? 0,
    total: numberField(stats.total_tokens) ?? 0,
    calls: numberField(stats.api_calls) ?? 0,
    compressions: numberField(stats.compression_count) ?? 0,
  };
  if (used > 0 && maximum > 0) {
    usage.context_used = Math.min(used, maximum);
    usage.context_max = maximum;
    usage.context_percent = Math.max(
      0,
      Math.min(100, Math.round((Math.min(used, maximum) / maximum) * 100)),
    );
    usage.context_source = stats.context_source;
    usage.context_estimated = stats.context_source !== 'provider_usage';
  }
  const activeSubagents = numberField(stats.active_subagents);
  if (activeSubagents !== undefined) {
    usage.active_subagents = activeSubagents;
  }
  return usage;
}

/**
 * Hermes 1.0.x 的 canonical session authority 适配层。
 *
 * App 业务层继续使用原有 RPC 形状；这里按 gateway.ready 的 session_authority
 * 标记转换新旧 wire。revision / execution_generation 必须留在连接级状态中，
 * 因为后续中断、审批与 session.mutate 都以它们作并发围栏。
 */
export class CanonicalSessionProtocol {
  private profiles = new Map<string, string>();
  private revisions = new Map<string, number>();
  private generations = new Map<string, number>();
  private subscriptions = new Map<string, string>();
  private attachments = new Map<string, {path: string; mime: string}[]>();
  private prompts = new Map<string, CanonicalPrompt>();
  private createRequestIds = new Map<string, string>();
  private mutationVersions = new Map<string, number>();

  private routeProfile(sessionId: string, explicit?: unknown): unknown {
    if (typeof explicit === 'string' && explicit) {
      return explicit;
    }
    return (sessionId && this.profiles.get(sessionId)) || 'default';
  }

  private adoptSnapshot(value: Params, profile: unknown): void {
    const sid = typeof value.session_id === 'string' ? value.session_id : '';
    if (!sid) {
      return;
    }
    if (typeof profile === 'string' && profile) {
      this.profiles.set(sid, profile);
    }
    const key = profileKey(sid, profile);
    const revision = numberField(value.revision);
    const generation = numberField(value.execution_generation);
    if (revision !== undefined) {
      this.revisions.set(key, revision);
    }
    if (generation !== undefined) {
      this.generations.set(key, generation);
    }
    if (typeof value.subscription_id === 'string') {
      this.subscriptions.set(key, value.subscription_id);
    }
  }

  private adoptEventRevision(type: string, payload: Params, sid: string, profile: unknown): void {
    if (type !== 'session.info' && type !== 'session.updated') {
      return;
    }
    const revision = numberField(payload.revision);
    if (revision === undefined) {
      return;
    }
    const key = profileKey(sid, profile);
    if (type === 'session.info' || revision > (this.revisions.get(key) ?? -1)) {
      this.revisions.set(key, revision);
    }
  }

  private adoptMutationResult(value: Params, profile: unknown): void {
    const sid = typeof value.session_id === 'string' ? value.session_id : '';
    if (!sid) {
      return;
    }
    const key = profileKey(sid, profile);
    const revision = numberField(value.revision);
    const generation = numberField(value.execution_generation);
    if (revision !== undefined && revision >= (this.revisions.get(key) ?? -1)) {
      this.revisions.set(key, revision);
    }
    if (generation !== undefined && generation > (this.generations.get(key) ?? -1)) {
      this.generations.set(key, generation);
    }
  }

  private adoptFenceRefusal(sessionId: string, profile: unknown, error: unknown): boolean {
    const data = (error as {data?: unknown} | null)?.data;
    if (!data || typeof data !== 'object') {
      return false;
    }
    const reason = (data as Params).reason;
    if (reason !== 'revision_conflict' && reason !== 'stale_generation') {
      return false;
    }
    const key = profileKey(sessionId, profile);
    const revision = numberField((data as Params).revision);
    const generation = numberField((data as Params).execution_generation);
    // 迟到拒绝不得把较新 mutation 已推进的围栏倒退。
    if (revision !== undefined && revision > (this.revisions.get(key) ?? -1)) {
      this.revisions.set(key, revision);
    }
    if (generation !== undefined && generation > (this.generations.get(key) ?? -1)) {
      this.generations.set(key, generation);
    }
    return revision !== undefined;
  }

  private normalizeSnapshot(value: Params, profile: unknown): SessionResumeResult {
    this.adoptSnapshot(value, profile);
    const sid = typeof value.session_id === 'string' ? value.session_id : '';
    const prompts = Array.isArray(value.prompts)
      ? (value.prompts.filter(p => p && typeof p === 'object') as Params[])
      : [];
    const approvals: ApprovalRequestPayload[] = [];
    const clarifies: ClarifyRequestPayload[] = [];
    for (const prompt of prompts) {
      const promptId = typeof prompt.prompt_id === 'string' ? prompt.prompt_id : '';
      const generation = numberField(prompt.execution_generation);
      const kind = prompt.kind === 'approval' ? 'approval' : prompt.kind === 'clarify' ? 'clarify' : null;
      if (!sid || !promptId || generation === undefined || !kind) {
        continue;
      }
      this.prompts.set(promptId, {kind, sessionId: sid, executionGeneration: generation});
      const projected = {...prompt, request_id: promptId};
      if (kind === 'approval') {
        approvals.push(projected as unknown as ApprovalRequestPayload);
      } else {
        clarifies.push(projected as unknown as ClarifyRequestPayload);
      }
    }
    const messages = Array.isArray(value.display_messages)
      ? (value.display_messages as ProjectedMessage[])
      : Array.isArray(value.messages)
        ? (value.messages as ProjectedMessage[])
        : [];
    const oldInfo = (value.info && typeof value.info === 'object' ? value.info : {}) as SessionInfoPayload;
    const revision = numberField(value.revision);
    const generation = numberField(value.execution_generation);
    return {
      ...(value as unknown as SessionResumeResult),
      messages,
      info: {
        ...oldInfo,
        stored_session_id: value.stored_session_id,
        ...(typeof value.running === 'boolean' ? {running: value.running} : null),
        ...(revision !== undefined ? {revision} : null),
        ...(generation !== undefined ? {execution_generation: generation} : null),
      },
      ...(approvals.length > 0 ? {pending_approval: approvals} : null),
      ...(clarifies.length > 0 ? {pending_clarify: clarifies} : null),
    };
  }

  private async ensureFences(
    sessionId: string,
    profile: unknown,
    next: RpcCaller,
  ): Promise<void> {
    const key = profileKey(sessionId, profile);
    if (this.revisions.has(key) && this.generations.has(key)) {
      return;
    }
    const snapshot = await next<Params>('session.resume', {
      session_id: sessionId,
      ...(typeof profile === 'string' && profile ? {profile} : null),
      omit_messages: true,
      display_projection: true,
    });
    this.normalizeSnapshot(snapshot, profile);
  }

  private mutationParams(
    sessionId: string,
    profile: unknown,
    operation: string,
    payload: Params,
    withGeneration: boolean,
  ): Params {
    const key = profileKey(sessionId, profile);
    const revision = this.revisions.get(key);
    const generation = this.generations.get(key);
    if (revision === undefined || (withGeneration && generation === undefined)) {
      throw new Error(`Session ${withGeneration ? 'execution identity' : 'revision'} unavailable; reopen the session`);
    }
    return {
      session_id: sessionId,
      request_id: requestId(operation),
      expected_revision: revision,
      ...(withGeneration ? {expected_generation: generation} : null),
      operation,
      payload,
    };
  }

  private async mutate(
    sessionId: string,
    profile: unknown,
    operation: string,
    payload: Params,
    withGeneration: boolean,
    next: RpcCaller,
  ): Promise<Params> {
    await this.ensureFences(sessionId, profile, next);
    const key = profileKey(sessionId, profile);
    for (let attempt = 0; ; attempt += 1) {
      const version = (this.mutationVersions.get(key) ?? 0) + 1;
      this.mutationVersions.set(key, version);
      try {
        const result = await next<Params>(
          'session.mutate',
          withProfile(
            this.mutationParams(sessionId, profile, operation, payload, withGeneration),
            profile,
          ),
        );
        this.adoptMutationResult(result, profile);
        return result;
      } catch (error) {
        const freshFences = this.adoptFenceRefusal(sessionId, profile, error);
        const retryable =
          attempt === 0 &&
          freshFences &&
          (operation === 'model' || operation === 'reasoning') &&
          this.mutationVersions.get(key) === version;
        if (!retryable) {
          throw error;
        }
        // 围栏拒绝确认本次未写入；模型/思考等级是幂等值设置，换一个新
        // request id 按服务端回传的围栏重试一次。更新的用户操作会使旧请求失效。
      }
    }
  }

  async call<T = unknown>(method: string, params: Params = {}, next: RpcCaller): Promise<T> {
    const sid = typeof params.session_id === 'string' ? params.session_id : '';
    const profile = this.routeProfile(sid, params.profile);

    if (method === 'session.list' && params.scope === 'stored') {
      // canonical 的 stored 列表不含仍 live 的会话（见 mergeCanonicalSessionListRows
      // 注释）；历史 + live 一并取回合并，live 查询失败时仍保住 stored 历史。
      // picker:true 为「最近活跃」排序补 last_active_at（业务层映射为 last_active）。
      const storedParams: Params = {...params, picker: params.picker ?? true};
      const liveParams: Params = {...storedParams, scope: 'live'};
      // query/cursor 是 stored 专属（live 会 invalid_params），去掉后再查 live。
      delete liveParams.query;
      delete liveParams.cursor;
      const [stored, live] = await Promise.all([
        next<Params>('session.list', storedParams),
        next<Params>('session.list', liveParams).catch(() => null),
      ]);
      const storedRows = Array.isArray(stored?.sessions)
        ? (stored.sessions as Params[])
        : [];
      const liveRows =
        live && Array.isArray(live.sessions) ? (live.sessions as Params[]) : [];
      return {
        ...stored,
        sessions: mergeCanonicalSessionListRows(storedRows, liveRows),
      } as T;
    }

    if (method === 'session.create') {
      const input = {...params};
      delete input.cols;
      // 官方 canonical create 只认 reasoning；旧客户端的 reasoning_effort 必须在
      // 适配层转换，否则会被 canonical_param_problems 以 invalid_params 拒绝。
      if (input.reasoning_effort !== undefined) {
        const effort = input.reasoning_effort;
        delete input.reasoning_effort;
        if (typeof effort === 'string' && effort) {
          input.reasoning = effort;
        }
      }
      // 未命名新会话在旧客户端里用空串表示；canonical 会把空标题
      // sanitize 成 None 并拒绝，必须与真正的命名请求区分开。
      if (input.title === '') {
        delete input.title;
      }
      if (input.parent_session_id !== undefined || input.messages !== undefined) {
        // canonical 的派生是 parent 上的 branch mutation，不能再把种子消息
        // 静默丢弃后新建空会话；显式失败比制造一条历史缺失的会话安全。
        return next<T>('session.create', {...input, source: 'gui'});
      }
      const key = JSON.stringify(input);
      const id = this.createRequestIds.get(key) ?? requestId('create');
      this.createRequestIds.set(key, id);
      try {
        const result = await next<Params>('session.create', {
          ...input,
          request_id: id,
          source: 'gui',
        });
        this.createRequestIds.delete(key);
        return this.normalizeSnapshot(result, profile) as T;
      } catch (e) {
        if (e && typeof e === 'object' && 'code' in e) {
          this.createRequestIds.delete(key);
        }
        throw e;
      }
    }

    if (method === 'session.resume') {
      // omit_messages:true 时服务端 attach(history=False)，不读压缩链也不回全量
      // 历史（官方 Desktop 冷打开同款路径），历史由客户端走 session.transcript 分页。
      const omit = params.omit_messages === true;
      const wire: Params = {...params, display_projection: !omit};
      const result = await next<Params>(
        'session.resume',
        withProfile(wire, profile),
      );
      return this.normalizeSnapshot(result, profile) as T;
    }

    if (method === 'session.transcript') {
      return next<T>('session.transcript', withProfile(params, profile));
    }

    if (method === 'session.history') {
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? params.limit
          : 500;
      const result = await next<Params>(
        'session.transcript',
        withProfile(
          {...params, limit, order: 'latest', inline_images: true},
          profile,
        ),
      );
      const rows = Array.isArray(result.rows)
        ? (result.rows.filter(
            row => row && typeof row === 'object' && (row as Params).row_kind !== 'compaction',
          ) as ProjectedMessage[])
        : [];
      return {
        count: rows.length,
        messages: rows,
        next_cursor: result.next_cursor ?? null,
        reset: result.reset === true,
      } as T;
    }

    if (method === 'session.usage') {
      const stats = await next<Params>('session.stats', withProfile(params, profile));
      return usageFromCanonicalStats(stats) as T;
    }

    if (method === 'session.title' && params.title === undefined) {
      const info = await next<Params>('session.info', withProfile(params, profile));
      return {...info, session_key: sid} as T;
    }

    if (method === 'session.title') {
      const result = await this.mutate(
        sid,
        profile,
        'rename',
        {title: params.title},
        false,
        next,
      );
      return result as T;
    }

    if (method === 'session.delete') {
      return (await this.mutate(sid, profile, 'delete', {}, true, next)) as T;
    }

    if (method === 'session.close') {
      const subscriptionId = this.subscriptions.get(profileKey(sid, profile));
      if (!subscriptionId) {
        return {closed: true} as T;
      }
      const result = await next<Params>(
        'session.detach',
        withProfile({session_id: sid, subscription_id: subscriptionId}, profile),
      );
      this.attachments.delete(profileKey(sid, profile));
      return {closed: result.detached !== false} as T;
    }

    if (method === 'session.interrupt') {
      await this.ensureFences(sid, profile, next);
      const generation = this.generations.get(profileKey(sid, profile));
      if (generation === undefined) {
        throw new Error('Session execution identity unavailable; reopen the session');
      }
      return next<T>(
        method,
        withProfile({...params, execution_generation: generation}, profile),
      );
    }

    if (method === 'approval.respond' || method === 'clarify.respond') {
      const promptId = String(params.request_id ?? params.prompt_id ?? '');
      const prompt = this.prompts.get(promptId);
      if (!prompt || (sid && prompt.sessionId !== sid)) {
        throw new Error('Prompt is stale or unavailable; reopen the session before responding');
      }
      const input = {...params};
      delete input.request_id;
      delete input.question_id;
      return next<T>(
        method,
        withProfile(
          {
            ...input,
            session_id: prompt.sessionId,
            execution_generation: prompt.executionGeneration,
            prompt_id: promptId,
          },
          this.routeProfile(prompt.sessionId, params.profile),
        ),
      );
    }

    if (method === 'model.options' || method === 'config.get') {
      // 这两个只读 RPC 也按 session_id 鉴权；multiplex 下必须回到
      // resume/create 学到的 owner，否则默认 profile 会报 not_found。
      return next<T>(method, withProfile(params, profile));
    }

    if (method === 'config.set' && params.key === 'model') {
      const [model, ...flags] = String(params.value ?? '').trim().split(/\s+/);
      const payload: Params = {model};
      if (flags.length === 2 && flags[0] === '--provider' && flags[1]) {
        payload.provider = flags[1];
      } else if (flags.length > 0) {
        return next<T>(method, params);
      }
      const result = await this.mutate(sid, profile, 'model', payload, true, next);
      return {
        ...result,
        deferred: result.status === 'deferred' || undefined,
      } as T;
    }

    if (
      method === 'config.set' &&
      params.key === 'reasoning' &&
      params.scope !== 'global'
    ) {
      const result = await this.mutate(
        sid,
        profile,
        'reasoning',
        {effort: params.value},
        true,
        next,
      );
      return {...result, value: result.effort ?? params.value} as T;
    }

    if (method === 'image.attach_bytes') {
      const result = await next<Params>(method, withProfile(params, profile));
      if (typeof result.path === 'string' && typeof result.mime === 'string') {
        const key = profileKey(sid, profile);
        this.attachments.set(key, [
          ...(this.attachments.get(key) ?? []),
          {path: result.path, mime: result.mime},
        ]);
      }
      return result as T;
    }

    if (method === 'image.detach') {
      const key = profileKey(sid, profile);
      const remaining = (this.attachments.get(key) ?? []).filter(
        attachment => attachment.path !== params.path,
      );
      this.attachments.set(key, remaining);
      return {detached: true, count: remaining.length} as T;
    }

    if (method === 'prompt.submit') {
      const key = profileKey(sid, profile);
      const attachments = params.attachments ?? this.attachments.get(key) ?? [];
      const result = await next<T>(
        method,
        withProfile(
          {
            ...params,
            ...(!params.submission_id && !params.input_id
              ? {submission_id: requestId('submit')}
              : null),
            // canonical 的 attachments 是「非空清单或省略」；空数组会被
            // admit_attachments 判为 invalid_params，普通文本发送必须省略。
            ...(Array.isArray(attachments) && attachments.length > 0
              ? {attachments}
              : null),
          },
          profile,
        ),
      );
      this.attachments.delete(key);
      return result;
    }

    return next<T>(method, params);
  }

  normalizeEvent(event: GatewayEvent): GatewayEvent {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') {
      return event;
    }
    const p = payload as Params;
    const sid =
      (typeof p.session_id === 'string' && p.session_id) ||
      (typeof p.stored_session_id === 'string' && p.stored_session_id) ||
      event.session_id ||
      '';
    const profile = this.routeProfile(sid, event.profile);
    const generation =
      numberField(event.execution_generation) ?? numberField(p.execution_generation);
    if (sid && generation !== undefined) {
      const key = profileKey(sid, profile);
      if (generation >= (this.generations.get(key) ?? -1)) {
        this.generations.set(key, generation);
      }
    }
    if (sid) {
      this.adoptEventRevision(event.type, p, sid, profile);
    }
    if (
      (event.type !== 'approval.request' && event.type !== 'clarify.request') ||
      typeof p.prompt_id !== 'string'
    ) {
      if (
        (event.type === 'approval.settled' || event.type === 'clarify.settled') &&
        typeof p.prompt_id === 'string'
      ) {
        this.prompts.delete(p.prompt_id);
      }
      return event;
    }
    const kind = event.type === 'approval.request' ? 'approval' : 'clarify';
    if (!sid || generation === undefined) {
      return event;
    }
    this.prompts.set(p.prompt_id, {
      kind,
      sessionId: sid,
      executionGeneration: generation,
    });
    return {...event, payload: {...p, request_id: p.prompt_id}};
  }
}
