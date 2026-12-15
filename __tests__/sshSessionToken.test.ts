/// <reference types="node" />

/**
 * SSH 复用 9119 时的 token 获取：
 * - 旧版 dashboard 首页仍嵌 __HERMES_SESSION_TOKEN__；
 * - Hermes 1.0.4+ Webapp 首页不再嵌 token，改读 gateway 的浏览器凭据文件。
 */

import {spawnSync} from 'child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';

import * as HermesSsh from '../src/ssh/HermesSsh';
import {SshTunnelTransport, WEBAPP_TOKEN_FILE_CMD} from '../src/ssh/transport';

jest.mock('../src/ssh/HermesSsh', () => ({
  isAvailable: true,
  DEFAULT_EXEC_TIMEOUT_MS: 20_000,
  connect: jest.fn(),
  exec: jest.fn(),
  startCommand: jest.fn(),
  stopCommand: jest.fn(),
  openLocalForward: jest.fn(),
  closeLocalForward: jest.fn(),
  disconnect: jest.fn(),
  onStdout: jest.fn(() => () => {}),
  onExit: jest.fn(() => () => {}),
  onDisconnect: jest.fn(() => () => {}),
}));

const execMock = HermesSsh.exec as jest.Mock;

function mockRemote(pageToken: string, fileToken: string) {
  execMock.mockImplementation(async (command: string) => {
    if (command.includes('command -v hermes')) {
      return {stdout: '/usr/local/bin/hermes\n', stderr: '', exitCode: 0};
    }
    if (command.includes('/api/health')) {
      return {stdout: '{"ok":true}', stderr: '', exitCode: 0};
    }
    if (command.includes('__HERMES_SESSION_TOKEN__')) {
      return {
        stdout: pageToken
          ? `window.__HERMES_SESSION_TOKEN__="${pageToken}";`
          : '',
        stderr: '',
        exitCode: pageToken ? 0 : 1,
      };
    }
    if (command.includes('webapp/session-token')) {
      return {stdout: fileToken, stderr: '', exitCode: fileToken ? 0 : 1};
    }
    return {stdout: '', stderr: '', exitCode: 0};
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  (HermesSsh.connect as jest.Mock).mockResolvedValue({
    serverFingerprint: 'SHA256:test',
  });
  (HermesSsh.openLocalForward as jest.Mock).mockResolvedValue({
    localPort: 45678,
  });
});

const transport = () =>
  new SshTunnelTransport({
    host: '10.0.0.2',
    port: 22,
    username: 'dev',
  });

describe('SshTunnelTransport 复用 9119 的 token 获取', () => {
  it('旧版 dashboard：优先使用首页 HTML 里的 token，不读取 Webapp 凭据文件', async () => {
    mockRemote('page-token', 'file-token');

    const result = await transport().connect();

    expect(result.token).toBe('page-token');
    expect(result.wsUrl).toBe(
      'ws://127.0.0.1:45678/api/ws?token=page-token',
    );
    expect(
      execMock.mock.calls.some(([command]) =>
        String(command).includes('webapp/session-token'),
      ),
    ).toBe(false);
  });

  it('Hermes 1.0.4+ Webapp：首页无 token 时读取 gateway 浏览器凭据文件', async () => {
    mockRemote('', 'file-token\n');

    const result = await transport().connect();

    expect(result.token).toBe('file-token');
    expect(result.wsUrl).toBe(
      'ws://127.0.0.1:45678/api/ws?token=file-token',
    );
    expect(
      execMock.mock.calls.some(([command]) =>
        String(command).includes('webapp/session-token'),
      ),
    ).toBe(true);
  });

  it('首页与 Webapp 凭据文件都没有 token 时仍报 tokenNotFound', async () => {
    mockRemote('', '');

    await expect(transport().connect()).rejects.toThrow(
      '未能获取远端 session token',
    );
  });
});

// 只测命令本身，不经过 Jest mock 的 HermesSsh；用于钉住 zsh 的未匹配 glob 行为。
const zsh = spawnSync('zsh', ['-c', 'exit 0']);
const itZsh = zsh.status === 0 ? it : it.skip;

function readTokenWithZsh(home: string): string {
  const result = spawnSync('zsh', ['-c', WEBAPP_TOKEN_FILE_CMD], {
    env: {...process.env, HOME: home, HERMES_HOME: ''},
    encoding: 'utf8',
  });
  return result.stdout.trim();
}

describe('Webapp 凭据文件读取命令的 shell 兼容性', () => {
  itZsh('zsh 下没有 profile 凭据时也会读取根 home 的凭据', () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-token-'));
    try {
      mkdirSync(join(home, '.hermes', 'webapp'), {recursive: true});
      writeFileSync(
        join(home, '.hermes', 'webapp', 'session-token'),
        'root-token\n',
      );

      expect(readTokenWithZsh(home)).toBe('root-token');
    } finally {
      rmSync(home, {recursive: true, force: true});
    }
  });

  itZsh('zsh 下 profile 级凭据仍可作为兜底', () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-token-'));
    try {
      mkdirSync(join(home, '.hermes', 'profiles', 'main', 'webapp'), {
        recursive: true,
      });
      writeFileSync(
        join(home, '.hermes', 'profiles', 'main', 'webapp', 'session-token'),
        'profile-token\n',
      );

      expect(readTokenWithZsh(home)).toBe('profile-token');
    } finally {
      rmSync(home, {recursive: true, force: true});
    }
  });
});
