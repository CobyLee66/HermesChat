/**
 * SshManager：连接引擎（实现 connection store 的 Connector 接口）。
 * - transport 生命周期（SshTunnel）
 * - RpcClient 建立与断开回调
 * - AppState 监听：回前台时若处于 reconnecting，立即重试（重置退避）
 * - 重连成功后对活跃会话 session.resume
 * - 连接存续期间拉起 Android 前台保活服务（切后台不断隧道，契约
 *   docs/ssh-module.md §7；web/桌面/直连外的环境 no-op）
 *
 * 重连调度（指数退避 1s→30s）在 connection store（backoffDelay），
 * 这里负责"怎么连"与"连上之后恢复什么"。
 */

import {AppState, type AppStateStatus} from 'react-native';

import {t} from '../i18n';
import {RpcClient, RpcError} from '../rpc/client';
import type {SessionResumeResult} from '../rpc/types';
import type {
  ConnectResult,
  Connector,
  ConnectionProfile,
} from '../store/connection';
import {
  fetchCanonicalInitialPage,
  RECONNECT_TRANSCRIPT_LIMIT,
} from '../rpc/transcript';
import {getMountedChatSids, useChatStore} from '../store/chat';
import {dlog} from '../utils/desktopLog';
import {DirectTransport} from './directTransport';
import type {ExecRemoteFn} from './execRemote';
import * as HermesKeepAlive from './HermesKeepAlive';
import * as HermesSsh from './HermesSsh';
import {SshTunnelTransport, type Transport} from './transport';

/** transport 工厂：按配置类型分发（SSH 隧道 / 直连）；web、桌面各自注入变体。 */
export type TransportFactory = (cfg: ConnectionProfile) => Transport;

export const defaultTransportFactory: TransportFactory = cfg => {
  if (cfg.type === 'direct') {
    return new DirectTransport({
      host: cfg.host,
      port: parseInt(cfg.port, 10) || 9119,
      token: cfg.token || undefined,
    });
  }
  return new SshTunnelTransport({
    host: cfg.host,
    port: parseInt(cfg.port, 10) || 22,
    username: cfg.username,
    password: cfg.password || undefined,
    privateKey: cfg.privateKey || undefined,
    passphrase: cfg.passphrase || undefined,
  });
};

export class SshManager implements Connector {
  private transport: Transport | null = null;
  private rpc: RpcClient | null = null;
  private dropCb: ((reason: string) => void) | null = null;
  private foregroundCb: (() => void) | null = null;
  private transportFactory: TransportFactory;
  private appStateSub: {remove(): void} | null = null;
  /** 手动 disconnect 期间抑制 drop 上报 */
  private tearingDown = false;
  /**
   * 远端只读 exec（multiplex 归属扫描/历史查询用）。
   * 仅当前连接为 SSH 隧道且原生模块可用时提供——直连配置没有 SSH 会话，
   * exec 必然失败；调用方（namespaceMap 等）对 undefined 静默降级空映射。
   */
  get execRemote(): ExecRemoteFn | undefined {
    if (!this.sshMode || !HermesSsh.isAvailable) {
      return undefined;
    }
    return (command, timeoutMs) =>
      HermesSsh.exec(command, timeoutMs ?? HermesSsh.DEFAULT_EXEC_TIMEOUT_MS);
  }
  /** 当前连接是否 SSH 隧道（connect 时按配置类型更新） */
  private sshMode = true;

  /** onForeground：App 回前台时调用（connection store 用来立即重试/探活）。 */
  constructor(opts?: {
    onForeground?: () => void;
    transportFactory?: TransportFactory;
  }) {
    this.foregroundCb = opts?.onForeground ?? null;
    this.transportFactory = opts?.transportFactory ?? defaultTransportFactory;
    this.appStateSub = AppState.addEventListener(
      'change',
      (s: AppStateStatus) => {
        // 生命周期留痕：对齐 logcat 里「切后台/回前台/崩溃」时间线（原生端
        // dlog 回落 console → ReactNativeJS）
        dlog('INFO', `AppState → ${s}`);
        if (s === 'active') {
          this.foregroundCb?.();
        }
      },
    );
  }

  onDrop(cb: (reason: string) => void): void {
    this.dropCb = cb;
  }

  private reportDrop(reason: string) {
    if (!this.tearingDown && this.dropCb) {
      this.dropCb(reason);
    }
  }

  async connect(cfg: ConnectionProfile): Promise<ConnectResult> {
    this.tearingDown = false;
    this.sshMode = cfg.type !== 'direct';
    // 先清理旧实例（重连路径）
    await this.teardownTransport();

    const transport: Transport = this.transportFactory(cfg);
    transport.onDrop = () => this.reportDrop('transport dropped');
    this.transport = transport;

    const {wsUrl, httpUrl, token} = await transport.connect();

    const rpc = new RpcClient({
      onClose: reason => this.reportDrop(reason),
    });
    await rpc.connect(wsUrl);
    this.rpc = rpc;
    // 隧道+WS 已起：拉起前台保活（必须在 App 前台时启动 FGS，connect 成功点是
    // 唯一合规时机；重连周期内重复 start 幂等，仅刷新通知文案）
    void HermesKeepAlive.start(
      t('conn.keepAliveTitle'),
      t('conn.keepAliveText'),
    );
    return {rpc, wsUrl, httpUrl, token};
  }

  /**
   * 断线重建后对当前有聊天视图挂载的会话做 session.resume。
   * 只重挂用户正在看的会话（bySession 保留历史打开过的条目，不能每次重连
   * 全量串行 resume 一遍——外网隧道下会瞬间打满带宽并堵住后续所有操作）；
   * canonical 会话用 omit_messages + 近期 transcript 页恢复，其余未挂载会话
   * 下次从列表打开时本来就会走 openSessionFlow 权威刷新。
   */
  async resumeActiveSessions(): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || !rpc.isOpen) {
      return;
    }
    const chat = useChatStore.getState();
    const mounted = new Set(getMountedChatSids());
    for (const [sid, state] of Object.entries(chat.bySession)) {
      // foreign 只读视图（物理在其它 profile 的库，本就不能 resume 到当前
      // profile）、已派生迁移的残留条目、未挂载查看的会话与正在打开中的会话跳过重挂
      if (
        state.foreign ||
        state.migratedTo ||
        state.historyLoading ||
        !mounted.has(sid)
      ) {
        continue;
      }
      const profile = state.profile;
      const storedId = state.storedSessionId || sid;
      try {
        if (rpc.isCanonical) {
          const result = await rpc.call<SessionResumeResult>('session.resume', {
            session_id: storedId,
            profile,
            cols: 100,
            omit_messages: true,
            display_projection: false,
          });
          const liveSid = result?.session_id || sid;
          const page = await fetchCanonicalInitialPage(
            rpc,
            profile,
            storedId,
            RECONNECT_TRANSCRIPT_LIMIT,
          );
          chat.reattachAfterResume(sid, liveSid, {
            messages: page.messages,
            info: result?.info,
            running: result?.running,
            inflight: result?.inflight,
            pendingApprovals: result?.pending_approval,
            pendingClarifies: result?.pending_clarify,
            historyCursor: page.nextCursor,
            historySessionId: storedId,
          });
          void chat.syncSessionInfo(liveSid);
          continue;
        }
        const result = await rpc.call<SessionResumeResult>('session.resume', {
          session_id: storedId,
          profile,
          cols: 100,
        });
        const liveSid = result?.session_id || sid;
        // resume 返回历史 + 断线期间挂起的审批/澄清（事件单播给旧
        // transport，错过只能靠 pending_* 恢复）：重挂到原 key 或迁移新 key。
        // info 一并落地（断线期间模型/思考等级可能已变）
        chat.reattachAfterResume(sid, liveSid, {
          messages: result?.messages ?? [],
          info: result?.info,
          running: result?.running,
          inflight: result?.inflight,
          pendingApprovals: result?.pending_approval,
          pendingClarifies: result?.pending_clarify,
        });
        // 重连后主动读回 usage：resume 的 info 普遍缺 usage（计数器是
        // gateway 进程内状态），不读回则顶栏用量要等新消息输出才恢复
        void chat.syncSessionInfo(liveSid);
      } catch (e) {
        // 单个会话恢复失败不阻塞其他会话（服务端可能已回收）。空会话
        // （新建后没发过消息）被回收时服务端根本没有库行——resume 必 4007，
        // 重进也无门（session.list 看不见它），黄条「请重进」是死路：
        // 改静默标 staleLive，用户下次发送时走自愈（重建会话）；
        // 其余失败维持黄条提示。
        if (
          e instanceof RpcError &&
          e.code === 4007 &&
          useChatStore.getState().bySession[sid]?.pendingFirstSubmit
        ) {
          chat.markStaleLive(sid);
        } else {
          chat.markResumeFailed(sid);
        }
      }
    }
  }

  async disconnect(): Promise<void> {
    this.tearingDown = true;
    // 手动断开才停保活（意外掉线的重连周期内保持运行，隧道尽快恢复）
    void HermesKeepAlive.stop();
    const rpc = this.rpc;
    this.rpc = null;
    rpc?.disconnect();
    await this.teardownTransport();
  }

  private async teardownTransport() {
    const transport = this.transport;
    this.transport = null;
    if (transport) {
      transport.onDrop = undefined;
      try {
        await transport.disconnect();
      } catch {
        // ignore
      }
    }
  }

  dispose() {
    this.appStateSub?.remove();
    this.appStateSub = null;
  }
}

/** 生产连接器单例。onForeground 由 initConnectionEngine 注入 retryNow。 */
let instance: SshManager | null = null;

export function getSshManager(opts?: {onForeground?: () => void}): SshManager {
  if (!instance) {
    instance = new SshManager(opts);
  }
  return instance;
}

/** App 启动时装配一次：SshManager 注册为 connection store 的 connector。 */
export function initConnectionEngine(): void {
  // 延迟 require 避免模块加载期环依赖（connection ↔ SshManager 仅此处交汇）
  const {useConnectionStore} =
    require('../store/connection') as typeof import('../store/connection');
  const conn = useConnectionStore.getState();
  if (!conn.connector) {
      conn.setConnector(
        getSshManager({
          onForeground: () =>
            useConnectionStore.getState().handleForeground(),
        }),
      );
  }
}
