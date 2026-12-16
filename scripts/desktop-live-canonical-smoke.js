/**
 * desktop-live-canonical-smoke.js — 真实 macOS Electron + 本机 live gateway 的基础验证。
 *
 * 会创建专用测试会话并提交真实 prompt；必须显式设置 HERMES_LIVE_SMOKE=1。
 * userData 使用独立临时目录，连接配置与聊天数据不进入用户真实桌面环境。
 * HERMES_SMOKE_CLEANUP_IDS 可传逗号分隔的历史测试会话 id，仅用于清理失败遗留。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {_electron} = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(
  ROOT,
  'node_modules',
  'electron',
  'dist',
  'Electron.app',
  'Contents',
  'MacOS',
  'Electron',
);

async function main() {
  if (process.env.HERMES_LIVE_SMOKE !== '1') {
    throw new Error('live 写操作验证需显式设置 HERMES_LIVE_SMOKE=1');
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-live-desktop-'));
  process.env.HERMES_SMOKE_USER_DATA = userData;
  const electronApp = await _electron.launch({
    executablePath: EXE,
    args: [path.join(ROOT, 'desktop-smoke-launcher.js')],
  });
  let failures = 0;
  const check = (ok, label) => {
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}`);
    if (!ok) {
      failures += 1;
    }
  };
  try {
    const page = await electronApp.firstWindow();
    page.on('console', message => {
      const text = message.text();
      if (text.startsWith('[canonical-wire]')) {
        console.log(text);
      }
    });
    page.on('pageerror', error => console.log('[pageerror]', String(error).slice(0, 300)));
    await page.waitForSelector('text=Hermes', {timeout: 20000});
    await page.getByText('＋ 添加配置').click();
    await page.getByText('直连', {exact: true}).click();
    await page.getByPlaceholder('例如：本机 gateway').fill('live-canonical-smoke');
    await page.getByText('保存', {exact: true}).click();
    await page.getByText('live-canonical-smoke', {exact: true}).waitFor({timeout: 5000});
    await page.evaluate(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', event => {
            try {
              const frame = JSON.parse(String(event.data));
              if (frame.error) {
                console.log(`[canonical-wire] error ${JSON.stringify(frame.error)}`);
              }
            } catch {}
          });
        }
        send(raw) {
          try {
            const frame = JSON.parse(String(raw));
            if (['session.create', 'session.resume', 'session.mutate', 'session.interrupt', 'prompt.submit'].includes(frame.method)) {
              console.log(`[canonical-wire] ${frame.method} ${JSON.stringify(frame.params)}`);
            }
          } catch {}
          return super.send(raw);
        }
      };
    });
    await page.getByText('live-canonical-smoke', {exact: true}).click();
    const profileRows = page.locator('[aria-label^="打开 profile"]');
    await profileRows.first().waitFor({timeout: 20000});
    check(true, '回环直连与 Profile 列表加载');
    console.log(`测试 profile：${await profileRows.first().getAttribute('aria-label')}`);
    await profileRows.first().click();
    const cleanupIds = (process.env.HERMES_SMOKE_CLEANUP_IDS || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
    if (cleanupIds.length > 0) {
      await page.evaluate(async sessionIds => {
        const {token} = await window.hermesDesktop.directConnect({host: '127.0.0.1', port: 9119});
        const ws = new WebSocket(`ws://${location.host}/api/ws?token=${encodeURIComponent(token)}`);
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
        let nextId = 0;
        const pending = new Map();
        ws.onmessage = event => {
          const frame = JSON.parse(String(event.data));
          const request = pending.get(frame.id);
          if (!request) {
            return;
          }
          pending.delete(frame.id);
          if (frame.error) {
            request.reject(new Error(frame.error.message));
          } else {
            request.resolve(frame.result);
          }
        };
        const call = (method, params) => new Promise((resolve, reject) => {
          const id = ++nextId;
          pending.set(id, {resolve, reject});
          ws.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
        });
        try {
          for (const sessionId of sessionIds) {
            try {
              const snapshot = await call('session.resume', {
                session_id: sessionId,
                omit_messages: true,
                display_projection: false,
              });
              await call('session.mutate', {
                session_id: sessionId,
                request_id: `cleanup-${Date.now()}-${nextId}`,
                expected_revision: snapshot.revision,
                expected_generation: snapshot.execution_generation,
                operation: 'delete',
                payload: {},
              });
            } catch (error) {
              if (!String(error.message).includes('not_found')) {
                throw error;
              }
            }
          }
        } finally {
          ws.close();
        }
      }, cleanupIds);
      console.log(`已按 ID 清理历史测试会话：${cleanupIds.length} 个（不存在的已忽略）`);
    }
    for (const title of cleanupIds.length > 0 ? [] : ['Canonical Smoke Session', 'Canonical Smoke Temp']) {
      while ((await page.getByText(title, {exact: true}).count()) > 0) {
        await page.getByText(title, {exact: true}).first().click();
        await page.getByText('⋯').click();
        await page.getByText('删除会话', {exact: true}).click();
        await page.getByText(`确定删除「${title}」吗？`, {exact: true}).waitFor({timeout: 5000});
        await page.getByText('确定', {exact: true}).click();
        await page.waitForTimeout(800);
      }
    }
    await page.getByText('新会话', {exact: true}).click();
    await page.getByPlaceholder('发消息…').waitFor({timeout: 15000});
    check(true, '新建 canonical 会话');
    await page.getByPlaceholder('发消息…').fill('Reply with pong only.');
    await page.getByText('发送', {exact: true}).click();
    await page.waitForTimeout(4000);
    const body = await page.locator('body').innerText();
    check(!body.includes('invalid_params'), '发送消息不出现 invalid_params');
    check(!body.includes('发送失败'), '发送消息不出现错误条');
    console.log('--- 当前页面尾部 ---');
    console.log(body.split('\n').slice(-25).join('\n'));
    check(/pong/i.test(body), '真实模型回复 pong');
    await page.getByText('发送', {exact: true}).waitFor({timeout: 120000});

    const runId = Date.now().toString(36);
    const firstTitle = `Canonical Smoke ${runId}`;
    const secondTitle = `Canonical Temp ${runId}`;
    const renameCurrent = async title => {
      await page.locator('[data-testid="chat-header-title"]').click();
      const input = page.getByPlaceholder('输入新的会话标题');
      await input.waitFor({timeout: 5000});
      await input.fill(title);
      await page.getByText('重命名', {exact: true}).click();
      await page.waitForTimeout(1000);
      const renamedBody = await page.locator('body').innerText();
      check(!renamedBody.includes('重命名失败') && !renamedBody.includes('revision_conflict'), `重命名为 ${title}`);
    };
    const deleteCurrent = async title => {
      await page.getByText('⋯').click();
      await page.getByText('删除会话', {exact: true}).click();
      await page.getByText(`确定删除「${title}」吗？`, {exact: true}).waitFor({timeout: 5000});
      await page.getByText('确定', {exact: true}).click();
      await page.waitForTimeout(1000);
      const deletedBody = await page.locator('body').innerText();
      check(!deletedBody.includes('删除失败') && !deletedBody.includes('revision_conflict'), `删除测试会话 ${title}`);
    };

    await renameCurrent(firstTitle);
    check((await page.locator('[data-testid="chat-header-title"]').innerText()).includes(firstTitle), '头部显示新标题');

    await page.locator('[data-testid="chat-header-model"]').click();
    const modelRows = page.locator('[data-testid^="model-row-"]');
    await modelRows.first().waitFor({timeout: 15000});
    const rowInfo = await modelRows.evaluateAll(rows => rows.map(row => ({
      testid: row.getAttribute('data-testid') || '',
      text: row.textContent || '',
    })));
    const selected = rowInfo.find(row => row.text.includes('✓'));
    const selectedProvider = selected?.testid.replace('model-row-', '').split('/')[0] || '';
    const alternate = rowInfo.find(row =>
      row.testid.replace('model-row-', '').split('/')[0] === selectedProvider &&
      !row.text.includes('✓'),
    );
    const reasoningChip = (await page.locator('[data-testid="chat-header-model"]').innerText()).includes('medium')
      ? 'reasoning-chip-high'
      : 'reasoning-chip-medium';
    if (alternate) {
      await page.locator(`[data-testid="${alternate.testid}"]`).click();
      console.log(`切换模型：${alternate.testid}`);
    } else {
      console.log('SKIP 当前 provider 只有一个模型，跳过模型 ID 切换，仅验证思考等级');
    }
    await page.locator(`[data-testid="${reasoningChip}"]`).click();
    await page.locator('[data-testid="model-picker-confirm"]').click();
    await page.waitForTimeout(1500);
    const switchedBody = await page.locator('body').innerText();
    check(!switchedBody.includes('切换失败') && !switchedBody.includes('revision_conflict'), '模型/思考等级确认不出现切换错误');
    if (alternate) {
      const modelName = alternate.testid.replace('model-row-', '').split('/').slice(1).join('/');
      check((await page.locator('[data-testid="chat-header-model"]').innerText()).includes(modelName), '头部显示切换后的模型');
    }

    await page.getByText('新会话', {exact: true}).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="chat-header-title"]')?.textContent?.includes('新会话'),
    );
    await page.getByPlaceholder('发消息…').waitFor({timeout: 10000});
    await renameCurrent(secondTitle);
    await deleteCurrent(secondTitle);

    await page.getByText(firstTitle, {exact: true}).first().click();
    await page.getByText('pong', {exact: true}).first().waitFor({timeout: 15000});
    check(true, '删除第二会话后重进第一会话并恢复历史');

    await page.getByPlaceholder('发消息…').fill('Count from 1 to 1000, one number per line.');
    await page.getByText('发送', {exact: true}).click();
    await page.getByText('中断', {exact: true}).waitFor({timeout: 15000});
    await page.getByText('中断', {exact: true}).click();
    await page.waitForTimeout(1200);
    const interruptedBody = await page.locator('body').innerText();
    check(!interruptedBody.includes('中断失败') && !interruptedBody.includes('stale_generation'), '中断进行中的 turn');

    await deleteCurrent(firstTitle);
  } finally {
    await electronApp.close();
    fs.rmSync(userData, {recursive: true, force: true});
  }
  if (failures > 0) {
    throw new Error(`${failures} 项验证失败`);
  }
}

main().catch(error => {
  console.error('[FAIL]', error.message);
  process.exit(1);
});
