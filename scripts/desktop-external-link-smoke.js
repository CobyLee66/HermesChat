/**
 * desktop-external-link-smoke.js — 真实 Electron 点击聊天外链验收。
 * 隔离 userData + mock gateway；接管 shell.openExternal 只记录调用，避免测试弹浏览器。
 * 前置：npm run web:build && npm run desktop:build
 * 用法：node scripts/desktop-external-link-smoke.js
 */

const fs = require('node:fs');
const path = require('node:path');
const {_electron} = require('playwright-core');

const {startMockGateway} = require('./mock-gateway');

const EXE =
  process.env.ELECTRON_EXECUTABLE ||
  path.join(
    __dirname,
    '..',
    'node_modules',
    'electron',
    'dist',
    'Electron.app',
    'Contents',
    'MacOS',
    'Electron',
  );
const MOCK_PORT = Number(process.env.SMOKE_MOCK_PORT || 9198);
const USER_DATA = '/tmp/hermes-desktop-external-link-smoke';
const PROFILE_NAME = '桌面外链冒烟';
const SESSION_TITLE = '桌面外链冒烟';
const TARGET = 'https://example.com/release-notes';

async function main() {
  const gw = await startMockGateway({
    port: MOCK_PORT,
    title: SESSION_TITLE,
    mdHistory: true,
  });
  fs.rmSync(USER_DATA, {recursive: true, force: true});
  let electronApp;
  try {
    electronApp = await _electron.launch({
      executablePath: EXE,
      args: [path.join(__dirname, '..', 'desktop-smoke-launcher.js')],
      env: {...process.env, HERMES_SMOKE_USER_DATA: USER_DATA},
    });
    await electronApp.evaluate(({shell}) => {
      globalThis.__externalLinkSmoke = [];
      shell.openExternal = async url => {
        globalThis.__externalLinkSmoke.push(url);
      };
    });
    const page = await electronApp.firstWindow();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));

    await page.waitForSelector('text=Hermes', {timeout: 20000});
    await page.waitForTimeout(1000);
    await page.getByText('＋ 添加配置').click();
    await page.getByText('连接类型').waitFor({timeout: 5000});
    await page
      .getByText('SSH 隧道', {exact: true})
      .locator('xpath=../..')
      .getByText('直连', {exact: true})
      .click();
    await page.getByPlaceholder('例如：本机 gateway').fill(PROFILE_NAME);
    await page.getByPlaceholder('9119').fill(String(MOCK_PORT));
    await page.getByText('保存', {exact: true}).click();
    await page.getByText(PROFILE_NAME).click();
    await page.locator('[aria-label^="打开 profile"]').first().click();
    await page.getByText(SESSION_TITLE, {exact: true}).click();

    const link = page.locator(`.hm-md a[href="${TARGET}"]`).first();
    await link.waitFor({timeout: 20000});
    const target = await link.getAttribute('target');
    const rel = await link.getAttribute('rel');
    if (target !== '_blank' || rel !== 'noopener noreferrer') {
      throw new Error(`链接属性异常：target=${target} rel=${rel}`);
    }

    const beforeUrl = page.url();
    await link.click();
    await page.waitForTimeout(500);
    const opened = await electronApp.evaluate(() => globalThis.__externalLinkSmoke);
    if (JSON.stringify(opened) !== JSON.stringify([TARGET])) {
      throw new Error(`系统浏览器调用异常：${JSON.stringify(opened)}`);
    }
    if (page.url() !== beforeUrl || electronApp.windows().length !== 1) {
      throw new Error('点击外链后 App 页面或窗口数量发生变化');
    }
    if (pageErrors.length) {
      throw new Error(`渲染错误：${pageErrors.join('\n')}`);
    }
    console.log('PASS 1: 聊天链接调用系统浏览器，App 保持原页面且无新窗口');
    console.log('OK Electron 桌面聊天外链验收通过');
  } finally {
    await electronApp?.close().catch(() => {});
    await gw.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
