const assert = require('node:assert/strict');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Only attach to the workbench launched for this freshly-created profile.
exports.exercise = async (puppeteer, root, child) => {
  const signal = name => writeFileSync(join(root, name), '');
  const file = name => readFileSync(join(root, name), 'utf8');
  const scans = () => existsSync(join(root, 'scans.log')) ? file('scans.log').split('\n').length - 1 : 0;
  async function wait(label, probe, timeout = 12000) {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
      if (existsSync(join(root, 'error.txt'))) throw new Error(file('error.txt'));
      if (child.exitCode !== null) throw new Error('Host exited while waiting for ' + label);
      const value = await probe();
      if (value) return value;
      await delay(20);
    }
    throw new Error('Timed out waiting for ' + label);
  }

  const portFile = join('user', 'DevToolsActivePort');
  await wait('isolated renderer', () => existsSync(join(root, portFile)));
  const [port, uri] = file(portFile).trim().split(/\r?\n/);
  assert.match(port, /^\d+$/);
  assert.match(uri, /^\/devtools\/browser\/[a-f0-9-]+$/i);
  const browser = await puppeteer.connect({
    browserWSEndpoint: 'ws://127.0.0.1:' + port + uri, defaultViewport: null
  });
  const errors = [];
  let page, frame;
  let checkedViews = 0;
  const elapsed = start => Math.round(performance.now() - start);
  const status = () => page.$eval('[id="revcol.extensor"]', e => e.ariaLabel);
  async function open(selector) {
    const start = performance.now();
    await page.click(selector);
    frame = await wait('visible Extensor Webview', async () => {
      for (const candidate of page.frames()) {
        if (!candidate.url().startsWith('vscode-webview:')) continue;
        try {
          if (await candidate.evaluate(() => document.visibilityState === 'visible' &&
            !!document.querySelector('#settings')?.getBoundingClientRect().width)) return candidate;
        } catch { /* A previous document may be unloading. */ }
      }
    });
    const visibleMs = elapsed(start);
    const csp = await frame.$eval('meta[http-equiv="Content-Security-Policy"]', node => node.content);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    checkedViews++;
    return visibleMs;
  }
  async function openStats() {
    await wait('stats tab active', async () => {
      const selected = await frame.$eval('#tab-stats', el => el.getAttribute('aria-selected') === 'true');
      if (selected) return true;
      await frame.evaluate(() => document.getElementById('tab-stats')?.click());
      return frame.$eval('#tab-stats', el => el.getAttribute('aria-selected') === 'true');
    });
  }
  async function checkPendingItems() {
    const show = selector => frame.waitForSelector(selector, { visible: true, timeout: 12000 });
    const row = seq => '#pending-revision-backend-' + seq;
    const pending = () => frame.$eval('#collab-main', el => el.innerText);
    await frame.click('#btn-open-pending');
    await show(row(4));
    await show(row(5));
    await show(row(6));
    assert.doesNotMatch(await pending(), /类别从一开始|原编号直接取标签|synthetic-foreign-thread/);
    assert.ok(await frame.$eval('#collab-main', el => el.scrollWidth <= el.clientWidth + 1));
    await frame.click('#pending-kind-blocked');
    await wait('only blocked versions', async () => !!await frame.$(row(4)) && !await frame.$(row(5)) && !await frame.$(row(6)));
    await frame.click(row(4));
    await show('#btn-revision-timeline');
    assert.match(await pending(), /按原编号直接取标签/);
    await frame.click('#btn-page-back');
    // The filter bar is also present during loading and is rebuilt with the result.
    await show(row(4));
    await show('#pending-kind-all');
    await frame.click('#pending-kind-all');
    await show('#pending-session-backend-6');
    await frame.click('#pending-session-backend-6');
    await show('#revoke-approval-6');
    assert.match(await frame.$eval('#btn-session-pending', el => el.innerText), /3/);
    await frame.click('#revoke-approval-6');
    await wait('revoked reading grant', async () => !await frame.$('#revoke-approval-6'));
    await frame.click('#btn-page-back');
    await show(row(6));
    await wait('grant revocation changes pending classification', () =>
      frame.$eval('#pending-kind-approval', el => el.innerText.includes('2')));
    assert.match(await frame.$eval('#pending-kind-verify', el => el.innerText), /0/);
    await frame.click('#pending-handoff-backend-5');
    await show('#btn-quick-confirm');
    const selection = '#collab-main .check-row';
    assert.deepEqual(await frame.$$eval(selection, rows => rows.map(el => el.innerText.split(' · ')[0])), ['v5']);
    assert.equal(await frame.$eval('#btn-quick-confirm', el => el.disabled), true);
    await frame.click(selection + ' input');
    await frame.click('#btn-gen-preview');
    await show('#btn-copy-handoff');
    await wait('M09 context costs', () => frame.evaluate(() =>
      [...document.querySelectorAll('#collab-main summary')].some(el => /上下文预算.*Token.*B/.test(el.textContent))));
    await frame.click('#btn-quick-confirm');
    await wait('receipt applied', async () => (await pending()).includes('1 项未接收'));
    await frame.click('#btn-page-back');
    await show('#pending-session-backend-6');
    assert.equal(await frame.$(row(5)), null);
    await frame.click('#pending-session-backend-6');
    await wait('target count after receipt', () => frame.evaluate(() =>
      document.querySelector('#btn-session-pending')?.innerText.includes('2')));
    await frame.click('#btn-session-pending');
    await show(row(4));
    await show(row(6));
    assert.equal(await frame.$(row(5)), null);
    console.log('Pending items, revocation, manual receipt and dependency check passed');
  }
  async function totals(scope, requests, tokens) {
    await wait(scope + ' ' + requests + '/' + tokens, async () => {
      const view = await frame.evaluate(() => ({
        scope: document.querySelector('[data-scope][aria-pressed="true"]')?.dataset.scope,
        metrics: Array.from(document.querySelectorAll('.metric-value'), e => e.textContent),
        loading: document.querySelector('#refresh').disabled
      }));
      if (view.loading || view.scope !== scope || view.metrics[0] !== String(requests) ||
        view.metrics[1] !== String(tokens)) return false;
      const label = await status();
      return label.includes(requests + ' req / ' + tokens + ' tok') && label.includes('Extensor (' + scope + ')');
    });
  }
  try {
    page = await wait('VS Code', async () =>
      (await browser.pages()).find(p => p.url().startsWith('vscode-file://vscode-app/')));
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && message.location().url?.startsWith('vscode-webview:')) {
        errors.push(message.text().slice(0, 180));
      }
    });
    await wait('activation', () => existsSync(join(root, 'host.json')), 25000);
    signal('pick-session');
    const picker = await wait('native Codex session picker', () => page.evaluate(() => {
      const widget = document.querySelector('.quick-input-widget');
      if (widget?.getBoundingClientRect().width && widget.innerText.includes('099dfe23b103')) return widget.innerText;
    }));
    assert.match(picker, /手动选择会话文件/);
    await page.keyboard.press('Escape');
    await wait('native picker cancellation', () => existsSync(join(root, 'picker-cancelled')));
    const icon = '.action-label[aria-label="Extensor"]';
    await page.waitForSelector(icon, { visible: true, timeout: 10000 });
    const start = performance.now();
    const coldMs = await open(icon);
    await openStats();
    await totals('current', 1, 15);
    const firstMs = elapsed(start);
    await delay(300);
    const firstScans = scans();
    console.log('First view', coldMs, firstMs, firstScans);
    assert.equal(firstScans, 1);
    await frame.click('#metric-tokens');
    await frame.waitForSelector('#metric-detail-title', { visible: true });
    assert.match(await frame.$eval('#metric-detail-title', el => el.innerText), /Token 总量/);
    for (const [group, expected] of [['model', 'In workspace'], ['project', 'workspace'], ['source', 'Codex']]) {
      await frame.click('#metric-by-' + group);
      const detail = await frame.$eval('#metric-detail', el => el.innerText);
      assert.ok(detail.includes(expected), detail);
      assert.match(detail, /\b15\b/);
      assert.doesNotMatch(detail, /Outside/);
    }
    await frame.click('#metric-close');
    assert.ok(await frame.$('#metric-detail[hidden]:empty'));
    assert.ok(await frame.$('#metric-tokens[aria-expanded="false"]:focus'));
    assert.equal(scans(), firstScans);
    await frame.click('#tab-sessions');
    for (const [id, label] of [['model', '已绑定'], ['backend', '状态未知']]) {
      await frame.waitForSelector('#member-row-' + id, { visible: true });
      await frame.click('#member-row-' + id);
      await wait('pull status ' + id, () => frame.evaluate(expected =>
        !!document.getElementById('btn-unpair-session') &&
        document.querySelector('#collab-main')?.innerText.includes(expected), label));
      const text = await frame.$eval('#collab-main', el => el.innerText);
      assert.doesNotMatch(text, /已连接|synthetic-previous-window|synthetic-foreign-thread|019bf87c-c342/);
      await frame.click('[aria-label="返回上一页"]');
    }
    for (const [id, label] of [['desktop', 'Antigravity 桌面端'], ['cli', 'agy CLI']]) {
      const row = '#ind-session-' + id;
      await frame.waitForSelector(row, { visible: true });
      await frame.click(row);
      await wait('manual ' + id, () => frame.evaluate(tool =>
        document.querySelector('#session-binding')?.innerText.includes(tool + ' · 仅手工交接'), label));
      assert.match(await frame.$eval('#session-binding', el => el.innerText), /未入组/);
      assert.equal(await frame.$('#btn-pair-session, #btn-open-pull, #btn-compact-codex'), null);
      assert.ok(await frame.$eval('#collab-main', el => el.scrollWidth <= el.clientWidth + 1));
      await frame.click('#btn-page-back');
    }
    console.log('Separate Antigravity and agy CLI manual profiles passed');
    await checkPendingItems();
    await frame.click('#tab-memory');
    const filter = 'select[aria-label="按状态筛选"]';
    await frame.waitForSelector(filter, { visible: true });
    const memoryInput = '#memory-search-input';
    await frame.type(memoryInput, '类别从一开始');
    await frame.focus(memoryInput);
    await page.keyboard.press('Enter');
    await wait('M09 indexed body hit', () => frame.evaluate(() =>
      document.querySelector('#mem-rev-5')?.textContent.includes('类别从一开始') &&
      !document.getElementById('mem-rev-4')));
    const visit = async selector => {
      await frame.waitForSelector(selector, { visible: true, timeout: 12000 });
      await frame.click(selector);
    };
    await visit('#mem-rev-5');
    await visit('#btn-revision-diff');
    await wait('M09 revision comparison', () => frame.evaluate(() =>
      document.querySelector('#collab-main')?.innerText.includes('类别从零开始') &&
      document.querySelector('#collab-main')?.innerText.includes('类别从一开始')));
    await visit('#btn-page-back');
    await visit('#btn-revision-impact');
    await visit('#insight-revision-4');
    await visit('#btn-revision-graph');
    await frame.waitForSelector('#insight-revision-3', { visible: true });
    assert.ok(await frame.$eval('#collab-main', el => el.scrollWidth <= el.clientWidth + 1));
    for (const target of ['#btn-revision-graph', '#insight-revision-4', '#btn-revision-impact', memoryInput]) {
      await visit('#btn-page-back');
      await frame.waitForSelector(target, { visible: true });
    }
    await visit('#btn-clear-memory-search');
    await visit('#mem-rev-5');
    await visit('#btn-revision-labels');
    await visit('#revision-label-favorite');
    await visit('#btn-revision-labels-apply');
    await frame.waitForSelector('#mem-rev-5', { visible: true });
    await visit('#btn-memory-labels');
    await visit('#memory-label-favorite');
    await visit('#btn-memory-labels-apply');
    await wait('only favorite v5', () => frame.evaluate(() => !!document.getElementById('mem-rev-5') &&
      !document.getElementById('mem-rev-4') && !document.getElementById('mem-rev-6')));
    await visit('#btn-reset-memory-labels');
    await visit('#btn-memory-transfer');
    await visit('#btn-preview-memory-export');
    await wait('export blocked for replaced prerequisite', () => frame.evaluate(() =>
      document.querySelector('#collab-main [role="alert"]')?.innerText.includes('前置')));
    assert.equal(await frame.$('#btn-confirm-memory-transfer'), null);
    await visit('#btn-cancel-memory-transfer');
    await frame.waitForSelector('#btn-preview-memory-export', { visible: true });
    assert.equal(await frame.$('#btn-confirm-memory-transfer'), null);
    await visit('#btn-page-back');
    await frame.waitForSelector(filter, { visible: true });
    console.log('M09 search, diff, impact, dependencies, favorites, export and budget passed');
    await frame.select(filter, 'all');
    await frame.waitForSelector('#mem-rev-2', { visible: true });
    await frame.click('#mem-rev-2');
    await frame.waitForSelector('#btn-revision-timeline', { visible: true });
    await frame.click('#btn-revision-timeline');
    await frame.waitForSelector('#timeline-receipts-1', { visible: true });
    const history = await frame.$eval('#collab-main', el => el.innerText);
    assert.match(history, /已撤回/);
    assert.match(history, /替代.*v1/);
    assert.match(history, /模型优化/);
    assert.equal(await frame.$eval('#timeline-receipts-2', el => el.disabled), true);
    assert.equal(await frame.$eval('#timeline-receipts-1', el => el.disabled), false);
    assert.doesNotMatch(history, /左上角|后处理|synthetic-foreign-thread/);
    await frame.click('#timeline-receipts-1');
    await wait('receipt on the superseded revision', () => frame.evaluate(() =>
      document.getElementById('collab-main')?.innerText.includes('后处理')));
    assert.match(await frame.$eval('#collab-main', el => el.innerText), /手工核实|人工核实/);
    assert.ok(await frame.$eval('#collab-main', el => el.scrollWidth <= el.clientWidth + 1));
    await frame.click('#timeline-revision-1');
    await wait('original revision body', () => frame.evaluate(() =>
      document.querySelector('#collab-main .pre-box')?.innerText.includes('使用左上角坐标和宽高')));
    await frame.click('#btn-page-back');
    await frame.waitForSelector('#timeline-receipts-1', { visible: true });
    await openStats();
    await frame.click('[data-scope="all"]');
    await totals('all', 4, 52);
    assert.equal(await frame.$$eval('.provider-row.ok', rows => rows.length), 3);
    assert.equal(await frame.$$eval('.agent-row', rows => rows.length), 4);
    const feedback = performance.now();
    await frame.click('#refresh');
    await wait('refresh feedback', () => frame.$eval('#refresh', e => e.disabled));
    const feedbackMs = elapsed(feedback);
    await totals('all', 4, 52);
    assert.equal(scans(), 3);
    // Keep the burst in one renderer task. The loading layout can move the
    // next mouse target between pointer-down and pointer-up.
    await frame.evaluate(() => {
      for (const scope of ['current', 'all', 'current']) {
        const button = document.querySelector('[data-scope="' + scope + '"]');
        if (!button || button.disabled) throw new Error('Unavailable scope ' + scope);
        button.click();
      }
    });
    await totals('current', 1, 15);
    await delay(350);
    await totals('current', 1, 15);
    console.log('Refresh and scope passed');
    // Only move the fixture in this isolated host. The local Codex directory
    // stays configured, so a missing sessions folder must reuse its last scan.
    const sessions = join(root, 'codex', 'sessions');
    const offline = join(root, 'codex', 'sessions-offline');
    renameSync(sessions, offline);
    try {
      await frame.click('#refresh');
      await wait('stale Codex source', () => frame.evaluate(() =>
        document.querySelector('#stats-main .banner.warn')?.textContent.includes('Codex') &&
        document.querySelector('.provider-row.warning')?.textContent.includes('上次成功')));
      await totals('current', 1, 15);
      assert.match(await status(), /已过期/);
      await frame.click('[data-day-range="today"]');
      assert.ok(await frame.$('#stats-main .banner.warn'));
      await frame.click('[data-day-range="all"]');
    } finally {
      renameSync(offline, sessions);
    }
    await frame.click('#refresh');
    await wait('Codex retry clears stale data', () => frame.evaluate(() =>
      !document.querySelector('#stats-main .banner.warn') &&
      document.querySelectorAll('.provider-row.ok').length === 3));
    await totals('current', 1, 15);
    assert.doesNotMatch(await status(), /已过期/);
    console.log('S02 missing source and recovery passed');
    await frame.click('[data-scope="all"]');
    await totals('all', 4, 52);
    signal('cli-only');
    await totals('all', 1, 7);
    assert.deepEqual(await frame.$$eval('.agent-name', nodes => nodes.map(n => n.textContent)), ['agy CLI']);
    assert.equal(await frame.$$eval('.provider-row.ok', rows => rows.length), 1);
    assert.match(await status(), /antigravity-cli/);
    assert.equal(existsSync(join(root, 'missing')), false);
    console.log('F11 standalone CLI passed');
    signal('partial');
    await wait('partial failure', () => frame.$('.provider-row.error'));
    await totals('all', 2, 40);
    await frame.click('[data-scope="current"]');
    await totals('current', 1, 15);
    assert.equal(await frame.$('#stats-main .banner.warn'), null);
    signal('failure');
    await wait('failure and retry', () => frame.$('#stats-main .primary-button'));
    assert.equal(await frame.$eval('#refresh', e => e.disabled), false);
    assert.equal(await frame.$eval('#scope-meta', e => e.textContent), '');
    assert.equal(await frame.$('#stats-main .metric-value'), null);
    const before = scans();
    await frame.click('#stats-main .primary-button');
    await wait('failed request retried', () => scans() > before);
    signal('restore');
    await totals('current', 1, 15);
    await wait('three recovered sources', () => frame.$$eval('.provider-row.ok', rows => rows.length === 3));
    await frame.click('#settings');
    await wait('VS Code settings', () => page.evaluate(() =>
      document.querySelector('.settings-editor')?.innerText.includes('Extensor')));
    await frame.click('[data-scope="all"]');
    await totals('all', 4, 52);
    await page.click('.action-label[aria-label^="Explorer ("]');
    await delay(500);
    const hidden = scans();
    signal('hidden');
    await wait('manual command while hidden', () => scans() > hidden);
    const beforeReopen = scans();
    const warmMs = await open('[id="revcol.extensor"] .statusbar-item-label');
    await openStats();
    await totals('all', 4, 52);
    await delay(400);
    const reopenScans = scans() - beforeReopen;
    console.log('Reopened', warmMs, reopenScans);
    assert.equal(reopenScans, 0, 'The hidden manual scan already produced a fresh snapshot');

    const explorer = '.action-label[aria-label^="Explorer ("]';
    const statusItem = '[id="revcol.extensor"] .statusbar-item-label';
    const warmTimes = [warmMs];
    for (let i = 1; i < 30; i++) {
      await wait('sidebar hidden ' + i, async () => {
        await page.click(explorer);
        await delay(120);
        try {
          return await frame.evaluate(() => document.visibilityState !== 'visible' || !document.querySelector('#settings')?.getBoundingClientRect().width);
        } catch {
          return true; // Frame detached when VS Code destroys hidden webview.
        }
      });
      warmTimes.push(await open(statusItem));
      await openStats();
      await totals('all', 4, 52);
    }
    warmTimes.sort((a, b) => a - b);
    const warmP50P95Max = [warmTimes[14], warmTimes[28], warmTimes[29]];
    assert.equal(scans() - beforeReopen, 0, 'Unchanged data must survive all 30 reopens without scanning');
    console.log('30 reopens', warmP50P95Max);

    // 98 new files plus two existing JSONL sessions, four existing requests across all sources.
    const line = JSON.stringify({ type: 'token_usage_record', payload: { usage: { input_tokens: 1 } } }) + '\n';
    const beforeBurst = scans();
    const burstStart = performance.now();
    for (let i = 0; i < 98; i++) writeFileSync(join(sessions, i + '.jsonl'), line.repeat(102));
    await wait('file watcher and 10,000 requests', () => frame.$eval('#scope-meta', e => e.textContent?.includes('10000')));
    await totals('all', '10K', '10K');
    const burstMs = elapsed(burstStart);
    await delay(700);
    const burstScans = scans() - beforeBurst;
    console.log('Watcher', burstMs, burstScans);
    assert.equal(burstScans, 1);
    await page.click(explorer);
    await delay(500);
    const idle = scans();
    const changed = join(sessions, '0.jsonl');
    for (let i = 0; i < 100; i++) writeFileSync(changed, line.repeat(103 + i));
    console.log('Checking 60 s hidden interval');
    await delay(60500);
    assert.equal(scans(), idle);
    await open(statusItem);
    await openStats();
    await wait('catch up on reveal', () => frame.$eval('#scope-meta', e => e.textContent?.includes('10100')));
    await delay(300);
    assert.equal(scans(), idle + 1);
    assert.deepEqual(errors, []);
    return { pullStates: ['bound', 'unknown'], pendingCounts: [3, 2], timeline: ['replaced', 'withdrawn', 'manual'], checkedViews,
      coldMs, firstMs, feedbackMs, warmP50P95Max, firstScans, reopenScans, burstMs, burstScans, errors };
  } catch (error) {
    console.error('Page errors', errors, 'scans', scans());
    if (page) console.error('Status', await status().catch(() => 'unavailable'));
    if (frame) console.error('Side', await frame.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => 'detached'));
    throw error;
  } finally {
    browser.disconnect();
  }
};
