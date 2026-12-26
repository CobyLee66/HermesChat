/**
 * HermesChat 桌面壳主进程（Electron）。
 *
 * 职责：
 * 1. BrowserWindow：加载本进程回环服务（renderer 与 /api 同源，无 CORS）。
 * 2. 回环 HTTP/WS 服务：静态 dist-web + /api 反代到代理上游（SSH 隧道
 *    本地端口，或直连模式的 gateway 地址），Host/Origin 重写策略对齐
 *    vite.config.ts 已验证的 hermes DNS-rebinding 防护绕过方案（web_server
 *    对 WS upgrade 校验 Host/Origin）。
 * 3. SSH 隧道（ssh2 实现）：与 docs/ssh-module.md §2/§6 契约同构——
 *    错误码、keepalive 15s×3、exec 8MiB 上限、stopCommand/closeLocalForward/
 *    disconnect 幂等、被杀 task exit=-1 且每 task 恰好一次、HostKey accept-new。
 *
 * 监听端口必须跨次启动稳定（renderer localStorage 以 origin 为键）：
 * 端口记忆在 userData/proxy-port.json，被占用时向后顺延并回写。
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  powerSaveBlocker,
  session,
  type MenuItemConstructorOptions,
} from 'electron';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import {Client, type ClientChannel, type ConnectConfig} from 'ssh2';

import {dt} from './i18n';
import {
  installExternalLinkHandlers,
  openExternalHttpUrl,
} from './externalLinks';

// ─── 窗口状态记忆 ───────────────────────────────────────────────

const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 720;
const MIN_HEIGHT = 520;

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

function readWindowState(): WindowState {
  try {
    const raw = fs.readFileSync(
      path.join(app.getPath('userData'), 'window-state.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as WindowState;
    if (
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number' &&
      parsed.width > 0 &&
      parsed.height > 0
    ) {
      return parsed;
    }
  } catch {
    // 首次启动无文件，用默认值
  }
  return {width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT};
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const bounds = win.getNormalBounds();
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'window-state.json'),
      JSON.stringify(bounds),
      'utf8',
    );
  } catch {
    // 记忆失败不影响退出
  }
}

// ─── 诊断日志（userData/logs/main.log；渲染层经 desktop:log 汇入同一文件） ──
//
// 目的：定位「窗口后台几分钟后整窗空白」。四类根因的日志指纹互斥：
// 渲染/GPU 进程死亡（render-process-gone / child-process-gone）、React render
// 异常（渲染层 ErrorBoundary 上报）、JS 活着但不重绘（心跳持续 + 无崩溃事件）、
// 连接断开（SSH close / WS close code / 代理 5xx 的时间线）。

let logFilePath = '';

function initDiagnosticLog(): void {
  const dir = path.join(app.getPath('userData'), 'logs');
  try {
    fs.mkdirSync(dir, {recursive: true});
  } catch {
    // ignore
  }
  logFilePath = path.join(dir, 'main.log');
}

/** 本地时间戳（与用户感知时钟一致，便于对齐「空白发生时刻」）。 */
function logTimestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
    `${pad(d.getMilliseconds(), 3)}`
  );
}

function appendLog(level: 'INFO' | 'WARN' | 'ERROR', msg: string): void {
  if (!logFilePath) {
    return; // whenReady 前无埋点调用
  }
  try {
    if (
      fs.existsSync(logFilePath) &&
      fs.statSync(logFilePath).size > 1024 * 1024
    ) {
      fs.renameSync(logFilePath, `${logFilePath}.old`);
    }
  } catch {
    // 轮转失败不阻塞写入
  }
  fs.appendFile(logFilePath, `${logTimestamp()} [${level}] ${msg}\n`, () => {
    // 写失败静默：诊断日志不能影响主流程
  });
}

// ─── SSH 隧道（ssh2 实现，契约见 docs/ssh-module.md §2/§6） ──────

interface SshTask {
  id: string;
  stream: ClientChannel;
  killed: boolean;
  exitSent: boolean;
  lineBuffer: string;
}

interface ForwardEntry {
  server: net.Server;
  sockets: Set<net.Socket>;
}

const KEEPALIVE_INTERVAL_MS = 15_000; // 对齐 Android：ServerAliveInterval
const KEEPALIVE_COUNT_MAX = 3; // 对齐 Android：ServerAliveCountMax
const CONNECT_TIMEOUT_MS = 15_000; // 对齐 Android：connect 15s
const EXEC_STREAM_CAP = 8 * 1024 * 1024; // 对齐 Android：单流收集上限 8 MiB

const ssh = {
  client: null as Client | null,
  ready: false,
  /** 主动 disconnect / 重连替换期间为 true，抑制 disconnect 事件 */
  intentional: false,
  /** 连接建立后是否已向上报过断连（每次连接重置） */
  dropNotified: false,
  hostKey: null as string | null,
  /** HostKey 变更时的精确错误消息（hostVerifier 回调里捕获） */
  hostKeyMismatch: null as string | null,
  tasks: new Map<string, SshTask>(),
  forwards: new Map<number, ForwardEntry>(),
};

let mainWindow: BrowserWindow | null = null;

function sendSshEvent(payload: Record<string, unknown>): void {
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    win.webContents.send('ssh:event', payload);
  }
}

function readKnownHosts(): Record<string, string> {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'known-hosts.json'), 'utf8'),
    ) as Record<string, string>;
  } catch {
    return {};
  }
}

function writeKnownHosts(map: Record<string, string>): void {
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'known-hosts.json'),
      JSON.stringify(map, null, 2),
      'utf8',
    );
  } catch {
    // 持久化失败只影响下次 accept-new 判定
  }
}

function fingerprintOf(key: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64')}`;
}

/** 契约 §6：清空全部 task/forward，被杀 task 发一次 exit=-1。 */
function teardownSsh(): void {
  for (const entry of ssh.forwards.values()) {
    for (const sock of entry.sockets) {
      sock.destroy();
    }
    entry.server.close();
  }
  ssh.forwards.clear();
  for (const task of ssh.tasks.values()) {
    killTask(task);
  }
  ssh.tasks.clear();
  const client = ssh.client;
  ssh.client = null;
  ssh.ready = false;
  if (client) {
    try {
      client.end();
    } catch {
      // ignore
    }
  }
}

function killTask(task: SshTask): void {
  task.killed = true;
  if (!task.exitSent) {
    task.exitSent = true;
    sendSshEvent({kind: 'exit', exitCode: -1, taskId: task.id});
  }
  try {
    task.stream.close();
  } catch {
    // ignore
  }
}

function sshError(code: string, detail: string): Error {
  return new Error(`${code}: ${detail}`);
}

/** 非主动断开时向上发一次 disconnect（渲染层据此触发重连状态机）。 */
function notifyDropIfUnintended(): void {
  if (!ssh.intentional && ssh.ready && !ssh.dropNotified) {
    ssh.dropNotified = true;
    appendLog('WARN', 'SSH 意外断连（keepalive 超时或传输层错误），已上报渲染层');
    sendSshEvent({
      kind: 'disconnect',
      reason: 'connection lost (keepalive timeout or transport error)',
    });
  }
}

interface ConnectRequest {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

function sshConnect(cfg: ConnectRequest): Promise<{serverFingerprint: string}> {
  // 契约 §6：重复 connect 先静默断开旧会话（不触发 disconnect 事件）
  ssh.intentional = true;
  teardownSsh();
  ssh.intentional = false;
  ssh.dropNotified = false;
  ssh.hostKeyMismatch = null;
  ssh.hostKey = null;

  return new Promise((resolve, reject) => {
    const client = new Client();
    ssh.client = client;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      ssh.intentional = true;
      teardownSsh();
      ssh.intentional = false;
      reject(err);
    };

    client.on('error', (err: Error) => {
      if (settled) {
        return; // 已建立后的传输层错误走 close 分支上报断连
      }
      if (ssh.hostKeyMismatch) {
        fail(sshError('E_CONNECT_FAILED', ssh.hostKeyMismatch));
        return;
      }
      fail(sshError('E_CONNECT_FAILED', err.message));
    });

    client.on('close', () => {
      const wasReady = ssh.ready;
      if (ssh.client === client) {
        ssh.client = null;
        ssh.ready = false;
      }
      if (settled) {
        if (wasReady) {
          teardownSsh();
          notifyDropIfUnintended();
        }
        return;
      }
      fail(sshError('E_CONNECT_FAILED', 'connection closed during handshake'));
    });

    client.on('ready', () => {
      ssh.ready = true;
      settled = true;
      resolve({serverFingerprint: ssh.hostKey ?? ''});
    });

    // HostKey accept-new（契约 §6）：未知主机接受并持久化；密钥变更 fail closed
    const knownKey = `${cfg.host}:${cfg.port}`;
    const known = readKnownHosts();

    const connectConfig: ConnectConfig = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      readyTimeout: CONNECT_TIMEOUT_MS,
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        const fp = fingerprintOf(key);
        const stored = known[knownKey];
        if (stored && stored !== fp) {
          ssh.hostKey = fp;
          ssh.hostKeyMismatch = dt('ssh.hostKeyChanged', {
            key: knownKey,
            fp,
            stored,
          });
          verify(false);
          return;
        }
        ssh.hostKey = fp;
        known[knownKey] = fp;
        writeKnownHosts(known);
        verify(true);
      },
    };
    if (cfg.privateKey) {
      connectConfig.privateKey = cfg.privateKey;
      if (cfg.passphrase) {
        connectConfig.passphrase = cfg.passphrase;
      }
    } else if (cfg.password) {
      connectConfig.password = cfg.password;
    } else {
      // 无凭据：交给 ssh2 默认行为（agent / ~/.ssh 默认密钥）
    }

    try {
      client.connect(connectConfig);
    } catch (err) {
      fail(sshError('E_CONNECT_FAILED', String(err)));
    }
  });
}

function requireReadyClient(): Client {
  if (!ssh.client || !ssh.ready) {
    throw sshError('E_NOT_CONNECTED', dt('ssh.notConnected'));
  }
  return ssh.client;
}

function sshExec(command: string, timeoutMs: number): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  let client: Client;
  try {
    client = requireReadyClient();
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    client.exec(command, (err, stream) => {
      if (err) {
        reject(sshError('E_EXEC_FAILED', err.message));
        return;
      }
      let stdout = '';
      let stderr = '';
      let stdoutFull = true;
      let stderrFull = true;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          stream.close();
        } catch {
          // ignore
        }
        reject(
          sshError(
            'E_EXEC_TIMEOUT',
            dt('ssh.execTimeout', {
              ms: timeoutMs,
              cmd: command.slice(0, 80),
            }),
          ),
        );
      }, timeoutMs);

      stream.on('data', (chunk: Buffer) => {
        if (stdout.length + chunk.length <= EXEC_STREAM_CAP) {
          stdout += chunk.toString('utf8');
        } else {
          stdoutFull = false; // 超限丢弃但继续排空（契约 §6）
        }
      });
      stream.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length + chunk.length <= EXEC_STREAM_CAP) {
          stderr += chunk.toString('utf8');
        } else {
          stderrFull = false;
        }
      });
      stream.on('close', (code?: number | null, signal?: string | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const truncated =
          stdoutFull && stderrFull ? '' : dt('ssh.outputTruncated');
        resolve({
          stdout: stdout + (stdoutFull ? '' : truncated),
          stderr,
          exitCode: code ?? (signal ? -1 : 0),
        });
      });
    });
  });
}

function sshStartCommand(command: string): Promise<{taskId: string}> {
  let client: Client;
  try {
    client = requireReadyClient();
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) {
        reject(sshError('E_CHANNEL_FAILED', err.message));
        return;
      }
      const taskId = crypto.randomUUID();
      const task: SshTask = {
        id: taskId,
        stream,
        killed: false,
        exitSent: false,
        lineBuffer: '',
      };
      ssh.tasks.set(taskId, task);

      stream.on('data', (chunk: Buffer) => {
        task.lineBuffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = task.lineBuffer.indexOf('\n')) >= 0) {
          const line = task.lineBuffer.slice(0, idx);
          task.lineBuffer = task.lineBuffer.slice(idx + 1);
          sendSshEvent({kind: 'stdout', taskId, line});
        }
      });
      // 契约 §6：startCommand 的 stderr 排空丢弃，防止远端写满通道窗口
      stream.stderr.resume();

      stream.on('close', (code?: number | null) => {
        if (task.exitSent) {
          return;
        }
        task.exitSent = true;
        // 残留未换行的尾行先补发，保证 HERMES_BACKEND_READY 这类尾行不丢
        if (task.lineBuffer) {
          sendSshEvent({kind: 'stdout', taskId, line: task.lineBuffer});
          task.lineBuffer = '';
        }
        sendSshEvent({
          kind: 'exit',
          taskId,
          exitCode: task.killed ? -1 : (code ?? -1),
        });
        ssh.tasks.delete(taskId);
      });

      resolve({taskId});
    });
  });
}

function sshStopCommand(taskId: string): Promise<void> {
  const task = ssh.tasks.get(taskId);
  if (!task) {
    return Promise.resolve(); // 幂等（契约 §6）
  }
  task.killed = true;
  if (!task.exitSent) {
    task.exitSent = true;
    sendSshEvent({kind: 'exit', taskId, exitCode: -1});
  }
  try {
    task.stream.signal('KILL');
  } catch {
    // 部分服务器不支持 signal，close channel 等价杀进程（channel 生命周期=进程）
  }
  try {
    task.stream.close();
  } catch {
    // ignore
  }
  ssh.tasks.delete(taskId);
  return Promise.resolve();
}

function sshOpenLocalForward(remotePort: number): Promise<{localPort: number}> {
  let client: Client;
  try {
    client = requireReadyClient();
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    // 契约 §6：绑定 127.0.0.1:0，由系统分配实际端口
    const server = net.createServer(sock => {
      client.forwardOut(
        '127.0.0.1',
        sock.remotePort ?? 0,
        '127.0.0.1',
        remotePort,
        (err, upstream) => {
          if (err) {
            sock.destroy();
            return;
          }
          const entry = ssh.forwards.get(serverLocalPort);
          if (entry) {
            entry.sockets.add(sock);
            entry.sockets.add(upstream as unknown as net.Socket);
          }
          sock.pipe(upstream).pipe(sock);
          const cleanup = () => {
            sock.destroy();
            upstream.close();
          };
          sock.on('error', cleanup);
          upstream.on('error', cleanup);
          sock.on('close', cleanup);
          upstream.on('close', cleanup);
        },
      );
    });

    let serverLocalPort = 0;
    server.on('error', err => {
      if (serverLocalPort === 0) {
        reject(sshError('E_FORWARD_FAILED', err.message));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        serverLocalPort = addr.port;
      }
      ssh.forwards.set(serverLocalPort, {server, sockets: new Set()});
      resolve({localPort: serverLocalPort});
    });
  });
}

function sshCloseLocalForward(localPort: number): Promise<void> {
  const entry = ssh.forwards.get(localPort);
  if (entry) {
    for (const sock of entry.sockets) {
      sock.destroy();
    }
    entry.server.close();
    ssh.forwards.delete(localPort);
  }
  return Promise.resolve(); // 幂等（契约 §6）
}

function sshDisconnect(): Promise<void> {
  ssh.intentional = true;
  teardownSsh();
  return Promise.resolve();
}

// ─── 回环代理（静态 dist-web + /api → 上游 gateway） ───────────────

/**
 * 代理上游：SSH 隧道模式下是隧道本地端口（openLocalForward 登记），
 * 直连模式下是 gateway 地址本身（desktop:directConnect 登记）。共用一个
 * 槽位——同一时刻只有一条连接。
 */
let proxyUpstream: {host: string; port: number} | null = null;

const STATIC_ROOT = path.join(app.getAppPath(), 'dist-web');

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
};

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  let urlPath: string;
  try {
    urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    urlPath = '/';
  }
  if (urlPath === '/') {
    urlPath = '/index.html';
  }
  const filePath = path.normalize(path.join(STATIC_ROOT, urlPath));
  if (!filePath.startsWith(STATIC_ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // SPA 兜底回 index.html（本应用单页，仅防御性保留）
      fs.readFile(path.join(STATIC_ROOT, 'index.html'), (err2, html) => {
        if (err2) {
          res.writeHead(404);
          res.end(dt('static.notFound'));
          return;
        }
        res.writeHead(200, {'content-type': CONTENT_TYPES['.html']});
        res.end(html);
      });
      return;
    }
    res.writeHead(200, {
      'content-type':
        CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    });
    res.end(data);
  });
}

/** /api 反代：Host/Origin 重写为上游地址（绕过 web_server DNS-rebinding 防护）。 */
function proxyApi(req: http.IncomingMessage, res: http.ServerResponse): void {
  const upstreamAddr = proxyUpstream;
  if (!upstreamAddr) {
    appendLog('WARN', `API 503（代理上游未建立）：${req.method} ${req.url}`);
    res.writeHead(503, {'content-type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify({error: dt('proxy.notReady')}));
    return;
  }
  const headers: Record<string, string | string[] | undefined> = {...req.headers};
  headers.host = `${upstreamAddr.host}:${upstreamAddr.port}`;
  headers.origin = `http://${upstreamAddr.host}:${upstreamAddr.port}`;
  const upstream = http.request(
    {
      host: upstreamAddr.host,
      port: upstreamAddr.port,
      path: req.url,
      method: req.method,
      headers: headers as Record<string, string>,
    },
    r => {
      if ((r.statusCode ?? 0) >= 400) {
        appendLog('WARN', `API ${r.statusCode}：${req.method} ${req.url}`);
      }
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  upstream.on('error', () => {
    appendLog(
      'WARN',
      `API 上游连接失败（${upstreamAddr.host}:${upstreamAddr.port}）：${req.method} ${req.url}`,
    );
    if (!res.headersSent) {
      res.writeHead(502, {'content-type': 'application/json; charset=utf-8'});
    }
    res.end(JSON.stringify({error: dt('proxy.upstreamFailed')}));
  });
  req.pipe(upstream);
}

/** /api/ws WS upgrade：原样转发并重写 Host/Origin（与 HTTP 反代同一策略）。 */
function proxyUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): void {
  const addr = proxyUpstream;
  if (!addr) {
    appendLog('WARN', `WS upgrade 被拒（代理上游未建立）：${req.url}`);
    socket.destroy();
    return;
  }
  appendLog('INFO', `WS upgrade：${req.url} → ${addr.host}:${addr.port}`);
  const upstream = net.connect(addr.port, addr.host, () => {
    const lines: string[] = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [key, val] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'origin') {
        continue;
      }
      if (Array.isArray(val)) {
        for (const v of val) {
          lines.push(`${key}: ${v}`);
        }
      } else if (val != null) {
        lines.push(`${key}: ${val}`);
      }
    }
    lines.push(`Host: ${addr.host}:${addr.port}`);
    lines.push(`Origin: http://${addr.host}:${addr.port}`);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  const destroy = () => {
    socket.destroy();
    upstream.destroy();
  };
  socket.on('error', destroy);
  upstream.on('error', err => {
    appendLog(
      'WARN',
      `WS 上游连接失败（${addr.host}:${addr.port}）：${err.message}`,
    );
    destroy();
  });
  socket.on('close', destroy);
  upstream.on('close', destroy);
}

const proxyServer = http.createServer((req, res) => {
  if ((req.url ?? '').startsWith('/api')) {
    proxyApi(req, res);
  } else {
    serveStatic(req, res);
  }
});
proxyServer.on('upgrade', proxyUpgrade);

function listenOn(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', onListening);
  });
}

function readSavedProxyPort(): number | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'proxy-port.json'), 'utf8'),
    ) as {port?: number};
    return typeof parsed.port === 'number' ? parsed.port : null;
  } catch {
    return null;
  }
}

function saveProxyPort(port: number): void {
  try {
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'proxy-port.json'),
      JSON.stringify({port}),
      'utf8',
    );
  } catch {
    // ignore
  }
}

/** 端口跨次启动稳定（localStorage 以 origin 为键）；被占则向后顺延并回写。 */
async function startProxyServer(): Promise<number> {
  const candidates: number[] = [];
  const saved = readSavedProxyPort();
  const BASE = 51899;
  const RANGE = 50;
  if (saved != null && saved >= BASE && saved < BASE + RANGE) {
    candidates.push(saved);
  }
  for (let p = BASE; p < BASE + RANGE; p++) {
    candidates.push(p);
  }
  const tried = new Set<number>();
  for (const port of candidates) {
    if (tried.has(port)) {
      continue;
    }
    tried.add(port);
    try {
      await listenOn(proxyServer, port);
      saveProxyPort(port);
      return port;
    } catch {
      // 端口被占，试下一个
    }
  }
  throw new Error(
    dt('proxy.portsExhausted', {from: BASE, to: BASE + RANGE - 1}),
  );
}

// ─── IPC 装配 ───────────────────────────────────────────────────

function registerIpc(): void {
  ipcMain.handle('ssh:connect', (_e, cfg: ConnectRequest) => {
    appendLog(
      'INFO',
      `SSH 连接请求：${cfg.username}@${cfg.host}:${cfg.port}（鉴权：${
        cfg.privateKey ? 'privateKey' : cfg.password ? 'password' : '默认'
      }）`,
    );
    const result = sshConnect({
      ...cfg,
      port: typeof cfg.port === 'number' ? cfg.port : 22,
    });
    result.then(
      r => appendLog('INFO', `SSH 连接成功：指纹 ${r.serverFingerprint}`),
      (err: Error) => appendLog('ERROR', `SSH 连接失败：${err.message}`),
    );
    // 隧道端口由 openLocalForward 单独登记；disconnect 时清空
    return result;
  });
  ipcMain.handle('ssh:exec', (_e, command: string, timeoutMs: number) =>
    sshExec(command, timeoutMs ?? 20_000),
  );
  ipcMain.handle('ssh:startCommand', (_e, command: string) =>
    sshStartCommand(command),
  );
  ipcMain.handle('ssh:stopCommand', (_e, taskId: string) =>
    sshStopCommand(taskId),
  );
  ipcMain.handle('ssh:openLocalForward', (_e, remotePort: number) =>
    sshOpenLocalForward(remotePort).then(r => {
      proxyUpstream = {host: '127.0.0.1', port: r.localPort};
      appendLog(
        'INFO',
        `隧道转发建立：127.0.0.1:${r.localPort} → 127.0.0.1:${remotePort}`,
      );
      return r;
    }),
  );
  ipcMain.handle('ssh:closeLocalForward', (_e, localPort: number) => {
    if (proxyUpstream?.host === '127.0.0.1' && proxyUpstream.port === localPort) {
      proxyUpstream = null;
    }
    appendLog('INFO', `隧道转发关闭：localPort=${localPort}`);
    return sshCloseLocalForward(localPort);
  });
  ipcMain.handle('ssh:disconnect', () => {
    appendLog('INFO', 'SSH 主动断开');
    proxyUpstream = null;
    return sshDisconnect();
  });

  // ── 直连模式：渲染层与 gateway 跨源（CORS/Host/Origin 防护），连接
  // 与 token 提取必须在主进程完成；/api 流量仍走回环代理（上游=gateway）。
  ipcMain.handle(
    'desktop:directConnect',
    (_e, cfg: {host?: unknown; port?: unknown; token?: unknown}) => {
      const host = typeof cfg?.host === 'string' ? cfg.host.trim() : '';
      const port =
        typeof cfg?.port === 'number' && Number.isInteger(cfg.port)
          ? cfg.port
          : 0;
      if (!host || port < 1 || port > 65535) {
        return Promise.reject(new Error(dt('direct.addrInvalid')));
      }
      const manualToken = typeof cfg?.token === 'string' ? cfg.token.trim() : '';
      appendLog('INFO', `直连请求：${host}:${port}（token：${manualToken ? '手动' : '自动提取'}）`);
      const task: Promise<{token: string}> = (async () => {
        proxyUpstream = {host, port};
        try {
          const token =
            manualToken ||
            (await fetchGatewayToken(host, port)) ||
            readLoopbackSessionToken(host);
          if (!token) {
            throw new Error(dt('direct.tokenExtractFail'));
          }
          appendLog('INFO', `直连就绪：${host}:${port}`);
          return {token};
        } catch (e) {
          proxyUpstream = null;
          throw e;
        }
      })();
      task.catch((err: Error) =>
        appendLog('ERROR', `直连失败：${err.message}`),
      );
      return task;
    },
  );
  ipcMain.handle('desktop:directDisconnect', () => {
    appendLog('INFO', '直连断开');
    proxyUpstream = null;
    return true;
  });
}

/** GET gateway 首页 SPA HTML 提取 __HERMES_SESSION_TOKEN__（与渲染层 extractToken 同一正则）。 */
function fetchGatewayToken(
  host: string,
  port: number,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {host, port, path: '/', headers: {host: `${host}:${port}`}},
      res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => {
          const m = data.match(/__HERMES_SESSION_TOKEN__="([^"]+)"/);
          resolve(m ? m[1] : '');
        });
      },
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(dt('direct.gatewayTimeout', {ms: timeoutMs}))),
    );
    req.on('error', err => reject(err));
  });
}

function readLoopbackSessionToken(host: string): string {
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase())) {
    return '';
  }
  const roots = [
    process.env.HERMES_HOME,
    path.join(app.getPath('home'), '.hermes'),
  ].filter((value): value is string => Boolean(value));
  const read = (root: string): string => {
    try {
      return fs.readFileSync(path.join(root, 'webapp', 'session-token'), 'utf8').trim();
    } catch {
      return '';
    }
  };
  for (const root of new Set(roots)) {
    const token = read(root);
    if (token) {
      return token;
    }
  }
  // 首页不再内嵌 token 的 Hermes 1.0.x 与 SSH 路径共用持久化凭据；
  // 仅回环直连可读本机文件，远程直连仍必须手动填写。
  for (const root of new Set(roots)) {
    try {
      const profiles = fs
        .readdirSync(path.join(root, 'profiles'), {withFileTypes: true})
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
      for (const profile of profiles) {
        const token = read(path.join(root, 'profiles', profile));
        if (token) {
          return token;
        }
      }
    } catch {
      // 没有 profiles 目录时继续返回空，由调用方显示手动填写提示。
    }
  }
  return '';
}

// ─── 桌面能力 IPC（文件选择 / 读文件 / 系统通知） ─────────────────

interface PickFilesOptions {
  /** true=图片过滤；false=全部文件 */
  images: boolean;
  multiple: boolean;
}

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'];

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.py': 'text/plain',
  '.sh': 'text/plain',
  '.yaml': 'text/plain',
  '.yml': 'text/plain',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

function registerDesktopIpc(): void {
  // 渲染层诊断日志：汇入主进程同一文件，主/渲染层时间线统一
  ipcMain.handle('desktop:log', (_e, level: string, msg: string) => {
    appendLog(
      level === 'ERROR' || level === 'WARN' ? level : 'INFO',
      String(msg).slice(0, 4000),
    );
    return true;
  });

  // 外部链接交给系统浏览器（about 页 GitHub 链接等）；只放行 http/https，
  // 防渲染层被注入后借自定义 scheme 调起系统能力
  ipcMain.handle('desktop:openExternal', (_e, url: string) =>
    openExternalHttpUrl(String(url ?? '')),
  );

  // 文件/图片选择（渲染层无原生对话框能力）
  ipcMain.handle(
    'desktop:pickFiles',
    async (_e, opts: PickFilesOptions) => {
      const win = mainWindow;
      if (!win || win.isDestroyed()) {
        return [];
      }
      const properties: Array<
        'openFile' | 'multiSelections'
      > = ['openFile'];
      if (opts.multiple) {
        properties.push('multiSelections');
      }
      const filters = opts.images
        ? [{name: dt('dialog.images'), extensions: IMAGE_EXTENSIONS}]
        : undefined;
      const result = await dialog.showOpenDialog(win, {
        properties,
        filters,
      });
      if (result.canceled || result.filePaths.length === 0) {
        return [];
      }
      return result.filePaths.map(p => ({
        path: p,
        name: path.basename(p),
      }));
    },
  );

  // 读本地文件为 data URL（附件/图片上传链路的桌面读取层）
  ipcMain.handle('desktop:readFileDataUrl', (_e, filePath: string) => {
    const resolved = path.resolve(filePath);
    const mime =
      MIME_BY_EXT[path.extname(resolved).toLowerCase()] ??
      'application/octet-stream';
    return new Promise<string>((resolve, reject) => {
      fs.readFile(resolved, (err, data) => {
        if (err) {
          reject(new Error(dt('desktop.readFileFailedMsg', {message: err.message})));
          return;
        }
        resolve(`data:${mime};base64,${data.toString('base64')}`);
      });
    });
  });

  // 读本地文本文件（SSH 私钥 PEM 等场景，utf8）
  ipcMain.handle('desktop:readFileText', (_e, filePath: string) => {
    const resolved = path.resolve(filePath);
    return new Promise<string>((resolve, reject) => {
      fs.readFile(resolved, 'utf8', (err, data) => {
        if (err) {
          reject(new Error(dt('desktop.readFileFailedMsg', {message: err.message})));
          return;
        }
        resolve(data);
      });
    });
  });

  // 系统通知（窗口失焦时回复完成提醒）；点击通知聚焦窗口
  ipcMain.handle(
    'desktop:notify',
    (_e, payload: {title: string; body: string}) => {
      if (!Notification.isSupported()) {
        return false;
      }
      const notification = new Notification({
        title: payload.title,
        body: payload.body,
        silent: false,
      });
      notification.on('click', () => {
        const win = mainWindow;
        if (win) {
          if (win.isMinimized()) {
            win.restore();
          }
          win.show();
          win.focus();
        }
      });
      notification.show();
      return true;
    },
  );
}

// ─── 应用菜单 ───────────────────────────────────────────────────

/**
 * Windows/Linux：不设任何菜单栏（默认菜单只有退出/缩放等通用项，无存在价值；
 * 文本框的复制粘贴由 Chromium 原生处理，不依赖菜单）。后续若加菜单必须用中文标签。
 * macOS：菜单在系统顶栏且承担编辑快捷键（Cmd+C/V 等），保留最小集，中文标签。
 */
function setupMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'HermesChat',
      submenu: [
        {role: 'about', label: dt('menu.about')},
        {type: 'separator'},
        {role: 'hide', label: dt('menu.hide')},
        {role: 'hideOthers', label: dt('menu.hideOthers')},
        {role: 'unhide', label: dt('menu.unhide')},
        {type: 'separator'},
        {role: 'quit', label: dt('menu.quit')},
      ],
    },
    {
      label: dt('menu.edit'),
      submenu: [
        {role: 'undo', label: dt('menu.undo')},
        {role: 'redo', label: dt('menu.redo')},
        {type: 'separator'},
        {role: 'cut', label: dt('menu.cut')},
        {role: 'copy', label: dt('menu.copy')},
        {role: 'paste', label: dt('menu.paste')},
        {role: 'selectAll', label: dt('menu.selectAll')},
      ],
    },
    {
      label: dt('menu.view'),
      submenu: [
        {role: 'reload', label: dt('menu.reload')},
        {role: 'forceReload', label: dt('menu.forceReload')},
        {role: 'toggleDevTools', label: dt('menu.devTools')},
      ],
    },
    {
      label: dt('menu.window'),
      submenu: [
        {role: 'minimize', label: dt('menu.minimize')},
        {role: 'zoom', label: dt('menu.zoom')},
        {role: 'close', label: dt('menu.close')},
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ─── 应用生命周期 ───────────────────────────────────────────────

function createWindow(port: number): void {
  const state = readWindowState();
  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Hermes Chat',
    backgroundColor: '#f2f3f7',
    // 窗口/任务栏图标（开发模式；打包后 exe/bundle 自带同款图标）
    icon: path.join(app.getAppPath(), 'desktop', 'resources', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 本 app 是常驻连接客户端：后台时重连退避/探活/心跳/RPC 超时都要全速运行
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  win.on('close', () => saveWindowState(win));
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });
  // 诊断埋点：窗口状态时间线（对齐用户感知的「最小化/恢复/遮挡」时刻）
  win.on('minimize', () => appendLog('INFO', '窗口最小化'));
  win.on('restore', () => appendLog('INFO', '窗口还原'));
  win.on('show', () => appendLog('INFO', '窗口显示'));
  win.on('hide', () => appendLog('INFO', '窗口隐藏'));
  win.on('focus', () => appendLog('INFO', '窗口获得焦点'));
  win.on('blur', () => appendLog('INFO', '窗口失去焦点'));
  win.webContents.on('render-process-gone', (_e, details) => {
    appendLog(
      'ERROR',
      `渲染进程终止：reason=${details.reason} exitCode=${details.exitCode}`,
    );
  });
  win.webContents.on('unresponsive', () => {
    appendLog('ERROR', '渲染进程无响应（unresponsive）');
  });
  win.webContents.on('responsive', () => {
    appendLog('INFO', '渲染进程恢复响应（responsive）');
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (isMain) {
      appendLog('ERROR', `页面加载失败：code=${code} ${desc} ${url}`);
    }
  });
  win.webContents.on('did-finish-load', () => {
    appendLog('INFO', '页面加载完成');
  });
  // 聊天消息等外链统一交给系统浏览器，App 窗口不创建也不离开当前页面
  installExternalLinkHandlers(win, error =>
    appendLog('ERROR', `打开外部链接失败：${String(error)}`),
  );
  win.loadURL(`http://127.0.0.1:${port}/`).catch(() => {
    // 窗口关闭等场景的加载中断忽略
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = mainWindow;
    if (win) {
      if (win.isMinimized()) {
        win.restore();
      }
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    initDiagnosticLog();
    appendLog(
      'INFO',
      `应用启动：app ${app.getVersion()} electron ${process.versions.electron} ` +
        `node ${process.versions.node} platform=${process.platform}`,
    );
    // 防 macOS App Nap / Windows 挂起把整个 app（含 SSH keepalive 与重连定时器）
    // 冻结——已实测冻结期间远端掐断连接、回前台后变成僵尸窗口（2026-09-07 日志）。
    // 常驻聊天客户端（后台还要发回复通知）明确不参与挂起，见 DECISIONS.md D028。
    const blockerId = powerSaveBlocker.start('prevent-app-suspension');
    appendLog('INFO', `powerSaveBlocker 启动（防系统挂起）：id=${blockerId}`);
    setupMenu();
    registerIpc();
    registerDesktopIpc();
    // Windows 通知需要 AppUserModelID（打包后由 electron-builder 元数据兜底）
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.hermeschat.desktop');
    }
    // 麦克风（语音输入）与剪贴板（气泡右键「复制 Markdown/纯文本」、
    // 会话标题复制走 navigator.clipboard）放行；其余保持默认策略
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      cb(
        permission === 'media' ||
          permission === 'clipboard-read' ||
          permission === 'clipboard-sanitized-write',
      );
    });
    const port = await startProxyServer();
    appendLog('INFO', `回环代理监听：127.0.0.1:${port}（日志文件：${logFilePath}）`);
    createWindow(port);
  });

  // 诊断埋点：GPU/Utility 等子进程死亡（GPU 崩溃可致窗口内容停止重绘）
  app.on('child-process-gone', (_e, details) => {
    appendLog(
      'ERROR',
      `子进程终止：type=${details.type} reason=${details.reason} ` +
        `exitCode=${details.exitCode}${details.name ? ` name=${details.name}` : ''}`,
    );
  });

  // 单窗口工具：关窗即退出（Windows/Linux/macOS 行为一致，可预期）
  app.on('window-all-closed', () => {
    ssh.intentional = true;
    teardownSsh();
    proxyServer.close();
    app.quit();
  });
}
