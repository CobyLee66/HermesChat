/**
 * web-model-picker-smoke.js — 模型弹窗回归冒烟（加载守卫 + 两步确认）。
 *
 * 被测行为：
 *   1. 会话 A 流式输出中，回列表新建空会话 B 并进入；
 *   2. B 中点击顶部模型文本直开「切换模型」弹窗：列表须一次加载完成（不等流式结束）；
 *   3. 弹窗打开期间（流式仍在继续）：model.options / config.get(reasoning)
 *      各恰好收到 1 次（修复前每个 delta 重发一对 RPC，此处会飙到几十）；
 *   4. 两步确认（2026-10-18 用户要求）：点模型 / 思考等级只改本地选择
 *      （不发 config.set、弹窗不关），点「确定」才按改动项各写一次并关窗，
 *      「取消」/ 背景关闭不写入；
 *   5. 非 demo 模型列表拉长到 20+（mock longModelList），验证长列表下底部
 *      取消/确定仍固定在卡底、不被顶出视口。
 *
 * 前置：npx playwright-core install chromium（脚本自起 vite build+preview 与 mock）。
 * 用法：node scripts/web-model-picker-smoke.js
 */

const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');

const {startMockGateway} = require('./mock-gateway');

const ROOT = path.join(__dirname, '..');
// 与其他冒烟（9199/5188 … 9204/5192）错开，避免并行会话占口
const MOCK_PORT = Number(process.env.SMOKE_MOCK_PORT || 9205);
const VITE_PORT = Number(process.env.SMOKE_VITE_PORT || 5193);
const VIEW = {width: 900, height: 900};
const TITLE = '模型弹窗冒烟';
const CONN_NAME = '冒烟直连E';
/** 流式窗口：30 × 400ms ≈ 12s，足够覆盖「发消息 → 回列表 → 新建 → 开弹窗」 */
const STREAM = {chunks: 60, intervalMs: 400};

const EXE = chromium.executablePath();
if (!fs.existsSync(EXE)) {
  console.error(`未找到 Chromium：${EXE}`);
  console.error('请先安装：npx playwright-core install chromium');
  process.exit(1);
}

let gw;
let failures = 0;
const pageErrors = [];

function check(ok, label) {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}`);
  if (!ok) {
    failures++;
  }
}

async function main() {
  // ─── 1. mock gateway + vite（上游指向 mock）─────────────────────
  gw = await startMockGateway({
    port: MOCK_PORT,
    title: TITLE,
    stream: STREAM,
    // 长模型列表：验证弹窗底部按钮在 20+ 行列表下仍固定可见
    longModelList: true,
  });
  console.log(`mock gateway: http://127.0.0.1:${gw.port}`);

  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const viteEnv = {
    ...process.env,
    HERMES_VITE_UPSTREAM: `http://127.0.0.1:${MOCK_PORT}`,
  };
  await new Promise((resolve, reject) => {
    const build = spawn(process.execPath, [viteBin, 'build'], {
      cwd: ROOT,
      env: viteEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    build.stderr.on('data', d => (err += String(d)));
    build.on('exit', code =>
      code === 0
        ? resolve()
        : reject(new Error(`vite build 失败:\n${err.slice(-800)}`)),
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
  vite.stderr.on('data', d => console.log('[vite]', String(d).slice(0, 200)));

  const browser = await chromium.launch({executablePath: EXE, headless: true});
  let page;
  try {
    const t0 = Date.now();
    while (!viteUrl && Date.now() - t0 < 30000) {
      await new Promise(r => setTimeout(r, 200));
    }
    if (!viteUrl) {
      throw new Error('vite 启动超时（未解析到 Local URL）');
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
    console.log(`vite 就绪: ${viteUrl}（上游 → mock ${MOCK_PORT}）`);

    // ─── 2. 浏览器：隔离配置 → 直连 → 进种子会话 A ────────────────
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
    await page
      .locator('[aria-label^="打开 profile"]')
      .first()
      .waitFor({timeout: 20000});
    await page.waitForTimeout(600);
    await page.locator('[aria-label^="打开 profile"]').first().click();
    await page.getByText(TITLE, {exact: true}).first().waitFor({timeout: 10000});
    await page.getByText(TITLE, {exact: true}).first().click();
    await page.getByPlaceholder('发消息…').waitFor({timeout: 15000});

    // ─── 3. 会话 A 发起流式（30 chunks × 400ms ≈ 12s 窗口）─────────
    await page.getByPlaceholder('发消息…').fill('开始输出');
    await page.getByText('发送', {exact: true}).click();
    // 首段 delta 即到；等一拍确保流式确实进行中
    await page.waitForTimeout(1200);
    const callsBeforePicker = gw.state.calls.length;

    // ─── 4. 新建空会话 B（web 宽视口为双栏：左列表右聊天，无需返回）──────
    await page.getByText('新会话', {exact: true}).waitFor({timeout: 8000});
    await page.getByText('新会话', {exact: true}).click();
    await page.getByPlaceholder('发消息…').waitFor({timeout: 8000});

    await page.locator('[data-testid="chat-header-model"]').click();

    // 列表须在流式进行中一次加载出来（修复前卡在 spinner/超时）
    await page.getByText('Mock Provider').waitFor({timeout: 8000});
    check(true, '流式中弹窗列表加载完成（Mock Provider 可见）');
    check(
      await page.getByText('mock-model-pro', {exact: true}).isVisible(),
      '模型行 mock-model-pro 可见',
    );
    check(
      await page.locator('[data-testid="model-reasoning-panel"]').isVisible(),
      '思考等级作为独立固定区域显示',
    );

    await page.locator('[data-testid="model-favorite-mock/mock-model-pro"]').click();
    check(
      await page.locator('[data-testid="favorite-model-row-mock/mock-model-pro"]').isVisible(),
      '星标模型进入收藏置顶分组',
    );
    const favoritePrefs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('hermes.modelPreferences.v1') || '{}'),
    );
    check(
      favoritePrefs.favorites?.[0]?.provider === 'mock' &&
        favoritePrefs.favorites?.[0]?.model === 'mock-model-pro',
      '收藏立即写入本地持久化',
    );

    // 弹窗保持打开 ~2.5s（流式仍在继续），统计期间的 RPC 次数
    await page.waitForTimeout(2500);
    const pickerCalls = gw.state.calls.slice(callsBeforePicker);
    const modelOptionsCalls = pickerCalls.filter(c => c.method === 'model.options');
    const modelOptionsCount = modelOptionsCalls.length;
    const reasoningGetCount = pickerCalls.filter(
      c => c.method === 'config.get' && c.params?.key === 'reasoning',
    ).length;
    // 弹窗开在新建会话 B 上：model.options 的 session_id 应是新建的 liveN*
    // 而非种子会话 A 的 live0001（证明「新会话 + 他人流式」场景真实命中）
    check(
      String(modelOptionsCalls[0]?.params?.session_id ?? '').startsWith('liveN'),
      `弹窗 RPC 指向新会话 B（session_id=${modelOptionsCalls[0]?.params?.session_id}）`,
    );
    check(
      modelOptionsCount === 1,
      `弹窗打开期间 model.options 恰好 1 次（实际 ${modelOptionsCount}）`,
    );
    check(
      reasoningGetCount === 1,
      `弹窗打开期间 config.get(reasoning) 恰好 1 次（实际 ${reasoningGetCount}）`,
    );

    // ─── 5. 两步确认：点选只选择（不发 RPC、不关窗），确定才写入 ──────
    const pickerOpen = async () =>
      (await page.getByText('Mock Provider').count()) > 0;
    const modelSetCount = () =>
      gw.state.calls.filter(
        c => c.method === 'config.set' && c.params?.key === 'model',
      ).length;
    const reasoningSetCount = () =>
      gw.state.calls.filter(
        c => c.method === 'config.set' && c.params?.key === 'reasoning',
      ).length;
    const modelSetBefore = modelSetCount();
    const reasoningSetBefore = reasoningSetCount();

    // 长列表（20+ 填充模型）下底部按钮仍须在视口内（不被列表顶出卡底）
    const confirmBox = await page
      .locator('[data-testid="model-picker-confirm"]')
      .boundingBox();
    check(
      !!confirmBox &&
        confirmBox.y >= 0 &&
        confirmBox.y + confirmBox.height <= VIEW.height,
      `长列表下「确定」仍在视口内（y=${Math.round(confirmBox?.y ?? -1)}）`,
    );

    // 点模型：只选中（✓ 移到该行），不发 config.set、弹窗不关
    await page
      .locator('[data-testid="model-row-mock/mock-model-pro"]')
      .click();
    await page.waitForTimeout(500);
    check(modelSetCount() === modelSetBefore, '点选模型不发 config.set');
    check(await pickerOpen(), '点选模型后弹窗仍打开');
    check(
      (await page
        .locator('[data-testid="model-row-mock/mock-model-pro"]')
        .getByText('✓')
        .count()) === 1,
      '✓ 移到待确认的模型行',
    );
    check(
      (await page.locator('[data-testid="reasoning-chip-medium"]').count()) === 0 &&
        (await page.locator('[data-testid="reasoning-chip-ultra"]').count()) === 0 &&
        (await page.locator('[data-testid="reasoning-chip-low"]').count()) === 1 &&
        (await page.locator('[data-testid="reasoning-chip-high"]').count()) === 1,
      '思考等级只显示所选模型声明的 none/low/high',
    );

    // 点思考等级：只选中，不发 config.set、弹窗不关
    await page.locator('[data-testid="reasoning-chip-high"]').click();
    await page.waitForTimeout(300);
    check(
      reasoningSetCount() === reasoningSetBefore,
      '点选思考等级不发 config.set',
    );
    check(await pickerOpen(), '点选思考等级后弹窗仍打开');

    await page.locator('[data-testid="model-set-default"]').click();
    const defaultPrefs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('hermes.modelPreferences.v1') || '{}'),
    );
    check(
      defaultPrefs.defaultsByProfile?.mock?.model === 'mock-model-pro' &&
        defaultPrefs.defaultsByProfile?.mock?.provider === 'mock' &&
        defaultPrefs.defaultsByProfile?.mock?.reasoning === 'high',
      '所选模型与思考等级保存为当前 profile 默认值',
    );
    check(
      modelSetCount() === modelSetBefore &&
        reasoningSetCount() === reasoningSetBefore &&
        (await pickerOpen()),
      '设为默认不应用当前会话、不关闭弹窗',
    );
    check(
      (await page.locator('[data-testid="model-default-summary"]').textContent()) ===
        '默认：mock-model-pro · high',
      'footer 右侧显示当前默认模型与思考等级',
    );

    await page.waitForTimeout(350);
    await page.screenshot({
      path: path.join(ROOT, 'docs', 'screenshots', 'model-picker-desktop-top.png'),
    });
    const reasoningBoxBefore = await page
      .locator('[data-testid="model-reasoning-panel"]')
      .boundingBox();
    const scrollMetrics = await page
      .locator('[data-testid="model-options-scroll"]')
      .evaluate(el => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event('scroll', {bubbles: true}));
        return {scrollTop: el.scrollTop, scrollHeight: el.scrollHeight};
      });
    await page.waitForTimeout(250);
    const reasoningBoxAfter = await page
      .locator('[data-testid="model-reasoning-panel"]')
      .boundingBox();
    check(
      scrollMetrics.scrollTop > 0 &&
        !!reasoningBoxBefore &&
        !!reasoningBoxAfter &&
        Math.abs(reasoningBoxBefore.y - reasoningBoxAfter.y) < 2,
      `模型列表滚动后思考等级区保持固定（scrollTop=${scrollMetrics.scrollTop}）`,
    );
    fs.mkdirSync(path.join(ROOT, 'docs', 'screenshots'), {recursive: true});
    await page.screenshot({
      path: path.join(ROOT, 'docs', 'screenshots', 'model-picker-desktop.png'),
    });

    // 确定：模型与思考等级各写一次，然后关窗
    await page.locator('[data-testid="model-picker-confirm"]').click();
    await page.waitForTimeout(800);
    const modelSets = gw.state.calls.filter(
      c => c.method === 'config.set' && c.params?.key === 'model',
    );
    check(
      modelSets.length === modelSetBefore + 1 &&
        String(modelSets[modelSets.length - 1].params?.value ?? '').includes(
          'mock-model-pro',
        ),
      `确定后 config.set(model) 一次（实际 ${modelSets.length - modelSetBefore}）`,
    );
    const reasoningSets = gw.state.calls.filter(
      c => c.method === 'config.set' && c.params?.key === 'reasoning',
    );
    check(
      reasoningSets.length === reasoningSetBefore + 1 &&
        String(reasoningSets[reasoningSets.length - 1].params?.value ?? '') ===
          'high',
      `确定后 config.set(reasoning:high) 一次（实际 ${
        reasoningSets.length - reasoningSetBefore
      }）`,
    );
    check(!(await pickerOpen()), '确定后弹窗关闭');

    await page.getByText('新会话', {exact: true}).first().click();
    await page.getByPlaceholder('发消息…').waitFor({timeout: 8000});
    const createCalls = gw.state.calls.filter(c => c.method === 'session.create');
    const defaultCreate = createCalls[createCalls.length - 1]?.params;
    check(
      defaultCreate?.model === 'mock-model-pro' &&
        defaultCreate?.provider === 'mock' &&
        defaultCreate?.reasoning_effort === 'high',
      '新建会话一次携带默认 model/provider/reasoning_effort',
    );
    await page
      .locator('[data-testid="chat-header-model"]')
      .filter({hasText: 'mock-model-pro'})
      .waitFor({timeout: 5000});
    check(
      (await page.locator('[data-testid="chat-header-model"]').textContent()).includes(
        'mock-model-pro',
      ),
      '新会话头部立即显示默认模型',
    );

    // ─── 6. 取消路径：重开 → 选模型 → 取消 → 不写入 ─────────────────
    await page.getByText('⋯').click();
    await page.getByText('切换模型', {exact: true}).first().click();
    await page.getByText('Mock Provider').waitFor({timeout: 8000});
    const modelSetBeforeCancel = modelSetCount();
    const reasoningSetBeforeCancel = reasoningSetCount();
    await page
      .locator('[data-testid="model-row-mock/mock-model-pro"]')
      .click();
    await page.locator('[data-testid="model-picker-cancel"]').click();
    await page.waitForTimeout(600);
    check(
      modelSetCount() === modelSetBeforeCancel &&
        reasoningSetCount() === reasoningSetBeforeCancel,
      '取消不写入任何配置',
    );
    check(!(await pickerOpen()), '取消后弹窗关闭');

    // 刷新 + 手机视口：偏好从 localStorage 恢复，窄屏下固定区仍可用
    await page.setViewportSize({width: 390, height: 844});
    await page.reload({waitUntil: 'domcontentloaded'});
    await page.waitForTimeout(1500);
    await page.getByText(CONN_NAME, {exact: true}).first().click();
    await page
      .locator('[aria-label^="打开 profile"]')
      .first()
      .waitFor({timeout: 20000});
    await page.waitForTimeout(500);
    await page.locator('[aria-label^="打开 profile"]').first().click();
    await page.getByText(TITLE, {exact: true}).first().waitFor({timeout: 10000});
    await page.getByText(TITLE, {exact: true}).first().click();
    await page.getByPlaceholder('发消息…').waitFor({timeout: 15000});
    await page.locator('[data-testid="chat-header-model"]').click();
    await page.getByText('Mock Provider').waitFor({timeout: 8000});
    check(
      await page.locator('[data-testid="favorite-model-row-mock/mock-model-pro"]').isVisible(),
      '刷新后收藏置顶仍恢复',
    );
    check(
      await page.getByText('默认：mock-model-pro · high', {exact: true}).isVisible(),
      '刷新后 profile 默认模型与思考等级仍恢复',
    );
    const mobileConfirm = await page
      .locator('[data-testid="model-picker-confirm"]')
      .boundingBox();
    check(
      !!mobileConfirm && mobileConfirm.y + mobileConfirm.height <= 844,
      '手机视口下确定按钮保持可见',
    );
    await page.waitForTimeout(350);
    await page.screenshot({
      path: path.join(ROOT, 'docs', 'screenshots', 'model-picker-mobile.png'),
    });
    const mobileReasoningBefore = await page
      .locator('[data-testid="model-reasoning-panel"]')
      .boundingBox();
    await page.locator('[data-testid="model-options-scroll"]').evaluate(el => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll', {bubbles: true}));
    });
    await page.waitForTimeout(250);
    const mobileReasoningAfter = await page
      .locator('[data-testid="model-reasoning-panel"]')
      .boundingBox();
    check(
      !!mobileReasoningBefore &&
        !!mobileReasoningAfter &&
        Math.abs(mobileReasoningBefore.y - mobileReasoningAfter.y) < 2,
      '手机视口滚动模型列表时思考等级区不移动',
    );
    // 长模型名 + 320px 超窄屏：两按钮等宽、摘要独立一行且不得横向溢出
    await page
      .locator('[data-testid="model-row-mock/mock-model-extra-20"]')
      .scrollIntoViewIfNeeded();
    await page.locator('[data-testid="model-row-mock/mock-model-extra-20"]').click();
    await page.locator('[data-testid="reasoning-chip-high"]').click();
    await page.locator('[data-testid="model-set-default"]').click();
    await page.setViewportSize({width: 320, height: 740});
    await page.waitForTimeout(350);
    check(
      await page.getByText('默认：mock-model-extra-20 · high', {exact: true}).isVisible(),
      '320px 下长默认模型与等级完整显示',
    );
    const narrowSet = await page.locator('[data-testid="model-set-default"]').boundingBox();
    const narrowFollow = await page
      .locator('[data-testid="model-clear-default"]')
      .boundingBox();
    const narrowSummary = await page
      .locator('[data-testid="model-default-summary"]')
      .boundingBox();
    const narrowDefaultActions = await page
      .locator('[data-testid="model-default-actions"]')
      .boundingBox();
    const narrowFooter = await page
      .locator('[data-testid="model-picker-footer"]')
      .boundingBox();
    const narrowConfirm = await page
      .locator('[data-testid="model-picker-confirm"]')
      .boundingBox();
    check(
      !!narrowSet &&
        !!narrowFollow &&
        narrowSet.x >= 0 &&
        narrowFollow.x + narrowFollow.width <= 320 &&
        Math.abs(narrowSet.y - narrowFollow.y) < 2 &&
        Math.abs(narrowSet.width - narrowFollow.width) < 2,
      '320px 下两个默认按钮同排等宽且不溢出',
    );
    check(
      !!narrowDefaultActions &&
        !!narrowFooter &&
        narrowDefaultActions.width < narrowFooter.width &&
        Math.abs(
          narrowDefaultActions.x + narrowDefaultActions.width / 2 -
            (narrowFooter.x + narrowFooter.width / 2),
        ) < 2,
      '320px 下默认按钮组紧凑且整体居中',
    );
    check(
      !!narrowSet &&
        !!narrowSummary &&
        narrowSummary.y >= narrowSet.y + narrowSet.height - 2 &&
        narrowSummary.x >= 0 &&
        narrowSummary.x + narrowSummary.width <= 320,
      '320px 下默认摘要独立一行且不横向溢出',
    );
    check(
      !!narrowConfirm && narrowConfirm.y + narrowConfirm.height <= 740,
      '320px 下确定按钮仍完整可见',
    );
    const narrowCancel = await page
      .locator('[data-testid="model-picker-cancel"]')
      .boundingBox();
    check(
      !!narrowCancel &&
        !!narrowConfirm &&
        !!narrowFooter &&
        Math.abs(
          narrowFooter.x + narrowFooter.width - 16 - (narrowConfirm.x + narrowConfirm.width),
        ) < 2,
      '320px 下取消/确定按钮组靠右对齐',
    );
    await page.screenshot({
      path: path.join(ROOT, 'docs', 'screenshots', 'model-picker-mobile-320.png'),
    });
    await page.locator('[data-testid="model-picker-cancel"]').click();

    await page.getByPlaceholder('发消息…').waitFor({timeout: 5000});
    check(pageErrors.length === 0, `无 pageerror（实际 ${pageErrors.length}）`);
  } finally {
    if (page) {
      await page.context().close();
    }
    await browser.close();
    vite.kill('SIGTERM');
    if (gw) {
      await gw.close();
    }
  }

  console.log(
    failures === 0 ? '\n冒烟通过 ✓' : `\n冒烟失败 ${failures} 项`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
