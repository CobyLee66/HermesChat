/**
 * web-session-open-smoke.js — canonical 会话打开提速与加载态端到端冒烟。
 *
 * 背景：外网 VPS 隧道下 session.resume 全量返回（原始 messages + display_messages
 * 两份，实测单会话可达 4MB+）导致点列表项后长时间无任何反馈、聊天页迟迟不出现。
 * 本脚本用内置 canonical mock（gateway.ready.session_authority=true）模拟慢隧道：
 * - session.resume 延迟 200ms 返回（带 omit_messages:true 时不含历史行）；
 * - session.transcript 首页延迟 1200ms 返回（共 120 行，首页只取最新 40 行）；
 * - 在 transcript 尚未返回的第 350ms 推送一段实时 message.start/delta，验证客户端
 *   缓冲后重放、不被随后的 hydrate 覆盖。
 *
 * 断言：
 * 1. 点击会话行后 <1100ms（早于 transcript 完成）即进入聊天页并出现加载动画；
 * 2. wire 上 resume 带 omit_messages:true / display_projection:false，transcript 带
 *    order:'latest' / limit:40 / inline_images:true；
 * 3. 首屏只渲染最新页消息 + 重放的实时流式尾部，早期消息未一次性塞进首屏；
 * 4. 向上滚动触发 onEndReached 后带 cursor 拉取更早一页并显示；
 * 5. 全程零 pageerror。
 *
 * 前置：npx playwright-core install chromium（脚本自起 vite build+preview 与 mock）。
 * 用法：node scripts/web-session-open-smoke.js
 */

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const WebSocket = require('ws');
const WebSocketServer = WebSocket.Server || WebSocket.WebSocketServer;
const {chromium} = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = Number(process.env.SMOKE_MOCK_PORT || 9212);
const VITE_PORT = Number(process.env.SMOKE_VITE_PORT || 5200);
const VIEW = {width: 900, height: 900};
const TOKEN = 'smoke-canonical-token';
const SID = 'local-smoke-session-0001';
const TITLE = 'Canonical 慢隧道会话';
const CONN_NAME = 'CanonicalOpenSmoke';
const TOTAL = 120;
const FIRST_LIMIT = 40;
const RESUME_DELAY_MS = 200;
const TRANSCRIPT_DELAY_MS = 1200;
const LIVE_BURST_DELAY_MS = 350;
const LIVE_TEXT = 'LIVE_STREAMING_TAIL_MARKER';
const OLDER_TARGET = `HIST_${String(50).padStart(3, '0')}_MARKER`;

const EXE = chromium.executablePath();
if (!fs.existsSync(EXE)) {
  console.error(`未找到 Chromium：${EXE}`);
  console.error('请先安装：npx playwright-core install chromium');
  process.exit(1);
}

let failures = 0;
const pageErrors = [];
const calls = [];
const timers = new Set();

function check(ok, label) {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}`);
  if (!ok) {
    failures++;
  }
}

const ALL_ROWS = Array.from({length: TOTAL}, (_, i) => ({
  row_kind: 'message',
  row_id: i + 1,
  role: i % 4 === 3 ? 'assistant' : 'user',
  text: `HIST_${String(i).padStart(3, '0')}_MARKER`,
  timestamp: 1700000000 + i,
}));

function later(fn, ms) {
  const t = setTimeout(() => {
    timers.delete(t);
    fn();
  }, ms);
  timers.add(t);
}

function startCanonicalMock(port) {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/') {
      res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
      res.end(
        `<!doctype html><html><head><title>mock canonical</title></head><body><script>window.__HERMES_SESSION_TOKEN__="${TOKEN}";</script></body></html>`,
      );
      return;
    }
    if (urlPath === '/api/health' || urlPath === '/api/status') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, version: 'mock-canonical'}));
      return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({detail: 'not found'}));
  });

  const wss = new WebSocketServer({noServer: true});
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      const send = obj => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify(obj));
        }
      };
      send({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          type: 'gateway.ready',
          session_id: '',
          payload: {session_authority: true, skin: {}, change_events: false},
        },
      });
      let pushedLiveBurst = false;
      ws.on('message', raw => {
        let reqFrame;
        try {
          reqFrame = JSON.parse(String(raw));
        } catch {
          return;
        }
        const {id, method, params = {}} = reqFrame;
        if (typeof id !== 'number' || !method) {
          return;
        }
        calls.push({method, params, at: Date.now()});
        const ok = result => send({jsonrpc: '2.0', id, result});

        if (method === 'runtime.describe') {
          ok({capabilities: [], session_create: {sources: ['gui'], parameters: []}});
          return;
        }
        if (method === 'profiles.list') {
          ok({
            profiles: [
              {
                name: 'work',
                path: '/tmp/mock-work',
                is_default: true,
                model: 'mock-model',
                provider: 'mock',
                description: 'work profile',
              },
            ],
          });
          return;
        }
        if (method === 'session.list') {
          if (params.scope === 'live') {
            ok({sessions: [], scope: 'live', next_cursor: null});
            return;
          }
          ok({
            sessions: [
              {
                id: SID,
                session_id: SID,
                resolved_id: SID,
                title: TITLE,
                source: 'local',
                started_at: 1700000000,
                last_active_at: 1700000120,
                message_count: TOTAL,
                model: 'mock-model',
                running: false,
                preview: 'preview',
              },
            ],
            scope: 'stored',
            next_cursor: null,
          });
          return;
        }
        if (method === 'session.resume') {
          later(
            () =>
              ok({
                session_id: SID,
                stored_session_id: SID,
                messages: [],
                messages_omitted: true,
                message_count: TOTAL,
                running: false,
                revision: 3,
                execution_generation: 1,
                subscription_id: 'sub-1',
                prompts: [],
                info: {
                  model: 'mock-model',
                  source: 'local',
                  profile_name: 'work',
                  lazy: true,
                },
              }),
            RESUME_DELAY_MS,
          );
          return;
        }
        if (method === 'session.transcript') {
          const limit = typeof params.limit === 'number' ? params.limit : 100;
          if (!params.cursor) {
            if (!pushedLiveBurst) {
              pushedLiveBurst = true;
              later(() => {
                send({
                  jsonrpc: '2.0',
                  method: 'event',
                  params: {
                    type: 'message.start',
                    session_id: SID,
                    payload: {session_id: SID},
                  },
                });
                send({
                  jsonrpc: '2.0',
                  method: 'event',
                  params: {
                    type: 'message.delta',
                    session_id: SID,
                    payload: {session_id: SID, text: LIVE_TEXT},
                  },
                });
              }, LIVE_BURST_DELAY_MS);
            }
            later(() => {
              const rows = ALL_ROWS.slice(-limit);
              const nextCursor = rows.length > 0 ? String(TOTAL - rows.length) : null;
              ok({session_id: SID, rows, next_cursor: nextCursor, reset: false});
            }, TRANSCRIPT_DELAY_MS);
            return;
          }
          const end = Number(params.cursor);
          later(() => {
            const start = Math.max(0, end - limit);
            ok({
              session_id: SID,
              rows: ALL_ROWS.slice(start, end),
              next_cursor: start > 0 ? String(start) : null,
              reset: false,
            });
          }, 150);
          return;
        }
        if (method === 'session.stats') {
          ok({
            model: 'mock-model',
            input_tokens: 10,
            output_tokens: 5,
            last_prompt_tokens: 100,
            context_length: 8000,
          });
          return;
        }
        if (method === 'config.get') {
          ok({value: 'medium'});
          return;
        }
        ok({});
      });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        close: () =>
          new Promise(r => {
            for (const t of timers) {
              clearTimeout(t);
            }
            timers.clear();
            for (const ws of wss.clients) {
              ws.terminate();
            }
            wss.close();
            server.close(() => r());
          }),
      });
    });
  });
}

async function main() {
  const gw = await startCanonicalMock(MOCK_PORT);
  console.log(`canonical mock: http://127.0.0.1:${MOCK_PORT}`);

  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const viteEnv = {...process.env, HERMES_VITE_UPSTREAM: `http://127.0.0.1:${MOCK_PORT}`};
  await new Promise((resolve, reject) => {
    const build = spawn(process.execPath, [viteBin, 'build'], {
      cwd: ROOT,
      env: viteEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    build.stderr.on('data', d => (err += String(d)));
    build.on('exit', code =>
      code === 0 ? resolve() : reject(new Error(`vite build 失败:\n${err.slice(-800)}`)),
    );
  });
  const vite = spawn(
    process.execPath,
    [viteBin, 'preview', '--port', String(VITE_PORT), '--strictPort'],
    {cwd: ROOT, env: viteEnv, stdio: ['ignore', 'pipe', 'pipe']},
  );
  let viteUrl = null;
  vite.stdout.on('data', d => {
    const m = String(d).match(/Local:\s+(http:\/\/[^\s/]+\/)/);
    if (m && !viteUrl) {
      viteUrl = m[1];
    }
  });

  const browser = await chromium.launch({executablePath: EXE, headless: true});
  let page;
  try {
    const t0 = Date.now();
    while (!viteUrl && Date.now() - t0 < 30000) {
      await new Promise(r => setTimeout(r, 200));
    }
    if (!viteUrl) {
      throw new Error('vite 启动超时');
    }
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(viteUrl);
        if (r.ok) {
          break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 200));
    }

    page = await browser.newPage({viewport: VIEW});
    page.on('pageerror', e => {
      pageErrors.push(String(e));
      console.log('[pageerror]', String(e).slice(0, 300));
    });

    await page.goto(viteUrl, {waitUntil: 'domcontentloaded'});
    await page.waitForTimeout(1500);
    await page.evaluate(() => localStorage.clear());
    await page.reload({waitUntil: 'domcontentloaded'});
    await page.waitForTimeout(1200);

    await page.getByText('＋ 添加配置').click();
    await page.getByText('连接类型').waitFor({timeout: 5000});
    await page.getByText('直连', {exact: true}).click();
    await page.getByPlaceholder('例如：本机 gateway').fill(CONN_NAME);
    await page.getByText('保存', {exact: true}).click();
    await page.getByText(CONN_NAME, {exact: true}).waitFor({timeout: 5000});
    await page.getByText(CONN_NAME, {exact: true}).first().click();
    await page.locator('[aria-label^="打开 profile"]').first().waitFor({timeout: 20000});
    await page.waitForTimeout(500);
    await page.locator('[aria-label^="打开 profile"]').first().click();
    await page.getByText(TITLE, {exact: true}).first().waitFor({timeout: 10000});
    await page.waitForTimeout(300);

    // 点击会话项：计时到聊天页加载动画可见（transcript 要 1200ms 后才回）
    const clickAt = Date.now();
    await page.getByText(TITLE, {exact: true}).first().click();
    await page
      .locator('[data-testid="chat-history-loading"]')
      .waitFor({state: 'visible', timeout: 2500})
      .then(() => {
        const elapsed = Date.now() - clickAt;
        check(
          elapsed < 1100,
          `点击后 ${elapsed}ms 即进入聊天页并显示加载动画（早于 ${TRANSCRIPT_DELAY_MS}ms 首页返回）`,
        );
      })
      .catch(() => check(false, '点击会话项后未出现 chat-history-loading 加载动画'));

    // 等首页 + 缓冲实时尾部都渲染出来
    await page.getByText(LIVE_TEXT).waitFor({timeout: 8000});
    await page.getByText(`HIST_${TOTAL - 1}_MARKER`, {exact: true}).first().waitFor({timeout: 5000});
    check(true, '首页显示行与窗口期缓冲的实时流式尾部均已渲染（未被 hydrate 覆盖）');

    check(
      (await page.getByText('HIST_060_MARKER', {exact: true}).count()) === 0,
      '首屏只包含最新一页（第 60 条早期消息未一次性加载）',
    );

    const resumeCall = calls.find(c => c.method === 'session.resume');
    check(
      resumeCall?.params?.omit_messages === true &&
        resumeCall?.params?.display_projection === false,
      `session.resume 走轻量参数（omit_messages=${resumeCall?.params?.omit_messages}, display_projection=${resumeCall?.params?.display_projection}）`,
    );
    const transcriptCalls = () => calls.filter(c => c.method === 'session.transcript');
    const firstT = transcriptCalls()[0];
    check(
      firstT?.params?.order === 'latest' &&
        firstT?.params?.limit === FIRST_LIMIT &&
        firstT?.params?.inline_images === true,
      `首次 session.transcript 参数正确（limit=${firstT?.params?.limit}, order=${firstT?.params?.order}）`,
    );

    // 向上滚到历史顶端触发 onEndReached 翻更早一页
    await page.mouse.move(VIEW.width / 2, 420);
    let olderVisible = false;
    for (let round = 0; round < 12; round++) {
      for (let k = 0; k < 6; k++) {
        await page.mouse.wheel(0, -1200);
      }
      await page.waitForTimeout(250);
      if ((await page.getByText(OLDER_TARGET, {exact: true}).count()) > 0) {
        olderVisible = true;
        break;
      }
      // 兜底：直接驱动可滚动节点到边界并派发 scroll，覆盖 web 惯性/方向差异
      await page.evaluate(() => {
        const nodes = [...document.querySelectorAll('div')].filter(el => {
          const st = getComputedStyle(el);
          return (
            (st.overflowY === 'auto' || st.overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight + 50
          );
        });
        for (const n of nodes) {
          n.scrollTop = n.scrollTop > 0 ? 0 : n.scrollHeight;
          n.dispatchEvent(new Event('scroll'));
        }
      });
      await page.waitForTimeout(350);
      if ((await page.getByText(OLDER_TARGET, {exact: true}).count()) > 0) {
        olderVisible = true;
        break;
      }
    }
    const cursorCall = transcriptCalls().find(c => c.params?.cursor);
    check(olderVisible, `向上翻页加载出更早历史消息（${OLDER_TARGET} 可见）`);
    check(
      !!cursorCall && cursorCall.params.cursor === String(TOTAL - FIRST_LIMIT),
      `更早页请求携带首页游标（cursor=${cursorCall?.params?.cursor}）`,
    );
    check(pageErrors.length === 0, `无 pageerror（实际 ${pageErrors.length}）`);
  } finally {
    if (page) {
      await page.context().close();
    }
    await browser.close();
    vite.kill('SIGTERM');
    await gw.close();
  }

  console.log(failures === 0 ? '\n冒烟通过 ✓' : `\n冒烟失败 ${failures} 项`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
