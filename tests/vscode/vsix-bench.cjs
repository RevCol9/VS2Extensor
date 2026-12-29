const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

/** @typedef {import('puppeteer-core').Page} Page */
/** @typedef {import('puppeteer-core').Frame} Frame */
/** @typedef {ReturnType<typeof createHarness>} Harness */
/** @typedef {Pick<Harness, 'wait' | 'hostCall'>} ScanHarness */

/** @param {number[]} values */
function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (/** @type {number} */ p) => +sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)].toFixed(2);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

/**
 * @param {typeof import('puppeteer-core')} puppeteer
 * @param {string} root
 * @param {import('node:child_process').ChildProcess} child
 */
function createHarness(puppeteer, root, child) {
  let cmdSeq = 0;
  /** @type {string[]} */
  const errors = [];

  /** @template T @param {string} label @param {() => T | Promise<T>} probe */
  async function wait(label, probe, timeout = 25000) {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
      if (existsSync(join(root, 'error.txt'))) {
        throw new Error(readFileSync(join(root, 'error.txt'), 'utf8'));
      }
      if (child.exitCode !== null) {
        throw new Error('Host exited while waiting for ' + label);
      }
      const value = await probe();
      if (value) return value;
      await delay(20);
    }
    throw new Error('Timed out waiting for ' + label);
  }

  /** @param {string} action @param {{command?: string, key?: string, value?: unknown}} [extra] */
  async function hostCall(action, extra = {}) {
    const id = 'cmd-' + (++cmdSeq);
    const replyPath = join(root, 'reply.json');
    if (existsSync(replyPath)) unlinkSync(replyPath);
    // File existence signals readiness to the other process. Publish only complete JSON.
    const commandPath = join(root, 'cmd.json');
    writeFileSync(commandPath + '.tmp', JSON.stringify({ id, action, ...extra }));
    renameSync(commandPath + '.tmp', commandPath);
    const reply = await wait('host reply ' + action, () => {
      if (!existsSync(replyPath)) return null;
      const parsed = JSON.parse(readFileSync(replyPath, 'utf8'));
      if (parsed.id !== id) return null;
      unlinkSync(replyPath);
      return parsed;
    });
    if (!reply.ok) throw new Error('Host command ' + action + ' failed: ' + reply.error);
    return reply.data;
  }

  async function connect() {
    const portFile = join(root, 'user', 'DevToolsActivePort');
    await wait('isolated renderer', () => existsSync(portFile), 30000);
    const [port, uri] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    const browser = await puppeteer.connect({
      browserWSEndpoint: 'ws://127.0.0.1:' + port + uri,
      defaultViewport: null
    });
    const page = await wait('VS Code page', async () =>
      (await browser.pages()).find(p => p.url().startsWith('vscode-file://vscode-app/')), 50000);
    page.on('pageerror', error => errors.push('pageerror: ' + String(error)));
    page.on('console', message => {
      if (message.type() === 'error' && message.location().url?.startsWith('vscode-webview:')) {
        errors.push('console: ' + message.text().slice(0, 200));
      }
    });
    await wait('extension activation', () => existsSync(join(root, 'host.json')), 30000);
    return { browser, page };
  }

  /** @param {Page} page */
  async function findExtensorFrame(page) {
    return wait('visible Extensor Webview', async () => {
      for (const candidate of page.frames()) {
        if (!candidate.url().startsWith('vscode-webview:')) continue;
        try {
          const ok = await candidate.evaluate(() =>
            document.visibilityState === 'visible' &&
            !!document.querySelector('#tab-sessions')?.getBoundingClientRect().width
          );
          if (ok) return candidate;
        } catch { /* Previous document may be unloading. */ }
      }
    }, 20000);
  }

  /** @param {Page} page @param {string} selector */
  async function openSidebar(page, selector) {
    const start = performance.now();
    await page.click(selector);
    const frame = await findExtensorFrame(page);
    const ms = +(performance.now() - start).toFixed(2);
    const protectedView = await frame.evaluate(() => {
      const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content');
      return policy?.includes("default-src 'none'") && policy.includes("script-src 'nonce-");
    });
    assert.ok(protectedView, 'Missing sidebar content security policy');
    return { frame, ms };
  }

  return { wait, hostCall, connect, findExtensorFrame, openSidebar, errors };
}

/** @param {Harness['wait']} wait @param {Frame} frame @param {string} expected @param {string} label */
async function waitText(wait, frame, expected, label, timeout = 20000) {
  let summary = '';
  try {
    await wait(label, async () => {
      const text = await frame.evaluate(() => document.body.innerText);
      summary = text.slice(0, 300);
      return text.includes(expected);
    }, timeout);
  } catch (error) {
    throw new Error(label + ' — last synthetic view: ' + summary, { cause: error });
  }
}

/** @param {Frame} frame @param {string} label */
async function selectRoot(frame, label) {
  const ok = await frame.evaluate(target => {
    const sel = document.querySelector('#context-bar select[aria-label="选择项目工作区"]');
    if (!(sel instanceof HTMLSelectElement) || sel.disabled) return false;
    const opt = Array.from(sel.options).find(o => o.textContent?.trim() === target);
    if (!opt || opt.selected) return false;
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change'));
    return true;
  }, label);
  assert.ok(ok, 'Could not select root ' + label);
}

/** @param {Harness['wait']} wait @param {Page} page @param {Frame} frame @param {string} label */
async function hideSidebar(wait, page, frame, label) {
  const explorer = '.action-label[aria-label^="Explorer ("]';
  await wait('hide ' + label, async () => {
    await page.click(explorer);
    await delay(100);
    try {
      return await frame.evaluate(() =>
        document.visibilityState !== 'visible' || !document.querySelector('#tab-sessions')?.getBoundingClientRect().width
      );
    } catch {
      return true;
    }
  });
}

/** @param {ScanHarness} h @param {number} before @param {string} label @param {number} requests */
async function waitForScan(h, before, label, requests, hits = 0, timeout = 20000) {
  const metrics = await h.wait(label, async () => {
    const m = await h.hostCall('metrics');
    return m.scanCount > before ? m : null;
  }, timeout);
  assert.equal(metrics.scanCount, before + 1, label + ': overlapping scans');
  const scan = metrics.lastScan;
  assert.equal(scan?.ok, true, label + ': scan failed ' + (scan?.code || ''));
  assert.equal(scan.healthy, true, label + ': stale or failed provider');
  assert.equal(scan.scope, 'current', label + ': scope');
  // The desktop fixture contributes one unscoped record. Only Codex matches root-s.
  assert.equal(scan.totalRecords, requests + 1, label + ': raw records');
  assert.equal(scan.codexRecords, requests, label + ': Codex records');
  assert.equal(scan.totalRequests, requests, label + ': scoped requests');
  assert.equal(scan.totalTokens, requests * 150, label + ': scoped tokens');
  assert.equal(scan.cacheHits, hits, label + ': cached files');
  assert.ok(Number.isFinite(scan.durationMs) && scan.durationMs >= 0, label + ': duration');
  return scan;
}

/** @param {ScanHarness} h @param {Pick<Frame, 'click'>} frame @param {string} codexSmall */
async function measureSampleS(h, frame, codexSmall) {
  // Tag one cached model per synthetic file outside the timed scan. The JSONL inputs,
  // request counts and token totals are unchanged. A reparse cannot return these tags.
  const path = join(codexSmall, 'plugin_data', 'extensor', 'codex-usage-cache.json');
  const cache = JSON.parse(readFileSync(path, 'utf8'));
  const files = Object.values(cache.files);
  assert.equal(files.length, 100, 'Sample S cache file count');
  for (const file of files) {
    assert.equal(file.records.length, 100, 'Sample S cached requests per file');
    file.records[0].model = 'vsix-cache-hit';
  }
  writeFileSync(path, JSON.stringify(cache));

  await frame.click('#tab-stats');
  const before = (await h.hostCall('metrics')).scanCount;
  // Re-selecting the current scope requests a normal, cache-eligible usage scan.
  await frame.click('[data-scope="current"]');
  const warm = await waitForScan(h, before, 'sample S warm scan', 10_000, 100);
  await h.hostCall('executeCommand', { command: 'extensor.refresh' });
  const forced = await waitForScan(h, before + 1, 'sample S forced scan', 10_000);
  await frame.click('#tab-sessions');
  return {
    sampleSWarmScanMs: warm.durationMs,
    sampleSWarmCacheHits: warm.cacheHits,
    sampleSForcedScanMs: forced.durationMs
  };
}

exports.waitForScan = waitForScan;
exports.measureSampleS = measureSampleS;

// Unbilled conversations saved before installation, all inside the disposable profile.
/** @param {Record<'codex' | 'claude-code' | 'antigravity-app' | 'agy', string>} homes @param {string} cwd */
exports.seedHistory = (homes, cwd) => {
  /** @type {Map<string, string>} */
  const originals = new Map();
  /** @param {string} file @param {object[]} rows */
  function save(file, rows) {
    const content = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: 'wx' });
    originals.set(file, content);
  }
  const sessionId = 'bf9f3502-1b41-4255-8049-14c026b9bd78';
  const workspace = realpathSync(cwd);
  const base = { sessionId, cwd: workspace, isSidechain: false };
  const answer = 'Review API limits. Private note.';
  save(join(homes['claude-code'], 'projects', 'vsix-fixture', sessionId + '.jsonl'), [
    { type: 'custom-title', sessionId, customTitle: 'VSIX prior conversation' },
    { ...base, type: 'user', message: { role: 'user', content: 'VSIX private question claude-code' } },
    { ...base, type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'not visible' }, { type: 'text', text: answer }
    ] } }
  ]);
  save(join(homes.codex, 'sessions', '2026', '11', '02', 'rollout-2026-11-02T09-30-00-' + sessionId + '.jsonl'), [
    { type: 'session_meta', payload: { id: sessionId, session_id: sessionId, cwd: workspace,
      source: 'exec', thread_source: 'user', history_mode: 'paginated' } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId,
      item: { type: 'UserMessage', content: [{ type: 'text', text: 'VSIX private question codex' }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId,
      item: { type: 'AgentMessage', content: [{ type: 'Text', text: answer }] } } }
  ]);
  for (const tool of /** @type {const} */ (['antigravity-app', 'agy'])) {
    const home = homes[tool];
    save(join(home, 'history.jsonl'), [{ conversationId: sessionId, workspace }]);
    save(join(home, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
        content: '<USER_REQUEST>VSIX private question ' + tool + '</USER_REQUEST>\n<ADDITIONAL_METADATA>not visible</ADDITIONAL_METADATA>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: answer, thinking: 'not visible' }
    ]);
  }
  return { verifyOriginal() {
    for (const [file, content] of originals) assert.equal(readFileSync(file, 'utf8'), content, 'Original conversation changed');
  } };
};

/** @param {Harness['wait']} wait @param {Frame} frame */
async function checkHistory(wait, frame) {
  const click = (/** @type {string} */ selector) => frame.evaluate(clickButton, selector);
  const field = (/** @type {string} */ selector, /** @type {string} */ value) => frame.evaluate((id, text) => {
    const input = document.querySelector(id);
    if (!(input instanceof HTMLInputElement)) throw new Error('Unknown field ' + id);
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, value);

  /** @param {string} agent */
  async function preview(agent) {
    await click('#history-agent-' + agent);
    await wait('pre-install history: ' + agent, () => frame.evaluate(() => !!document.querySelector('#history-item-0')));
    assert.equal(await frame.evaluate(() => !!document.querySelector('.history-message')), false);
    assert.doesNotMatch(await frame.evaluate(() => document.body.innerText), /VSIX private question|Private note|not visible/);
    await click('#history-item-0');
    await wait('two visible chat messages', () => frame.evaluate(() => document.querySelectorAll('.history-message').length === 2));
    assert.deepEqual(await frame.$$eval('textarea.history-message', fields => fields.map(node => node.value)),
      ['VSIX private question ' + agent, 'Review API limits. Private note.']);
  }

  await click('#btn-open-history');
  for (const agent of ['codex', 'antigravity-app', 'agy']) {
    await preview(agent);
    await click('#btn-page-back');
  }
  await preview('claude-code');
  await click('#history-add');
  await field('#history-name', 'VSIX old chat');
  await field('#history-role', 'API reviewer');
  await click('#history-join');
  await waitText(wait, frame, '已关联会话', 'manual join');
  await click('#history-receive');
  await waitText(wait, frame, '待交接修订', 'pre-membership agreements');
  await click('#btn-page-back');
  await click('#history-later');
  await waitText(wait, frame, '11 个成员', 'exactly one added member');

  await click('#btn-open-history');
  await preview('claude-code');
  await frame.$eval('textarea#history-message-1', field => field.setSelectionRange(0, 'Review API limits.'.length));
  await click('#history-excerpt-1');
  assert.equal(await frame.$eval('textarea#history-draft-body', field => field.value), 'Review API limits.');
  await field('#history-draft-title', 'VSIX approved excerpt');
  await field('#history-draft-subject', 'vsix.api.review');
  await click('#btn-submit-publish');
  await waitText(wait, frame, '确认发布新约定', 'private excerpt comparison');
  await click('#history-publish');
  await wait('approved excerpt published', () => frame.evaluate(() =>
    document.querySelector('[id^="recent-rev-"]')?.textContent.includes('VSIX approved excerpt')));
  await click('[id^="recent-rev-"]');
  await waitText(wait, frame, 'Review API limits.', 'published excerpt only');
  assert.doesNotMatch(await frame.evaluate(() => document.body.innerText), /Private note|VSIX private question|not visible/);
  return { sources: 4, messagesPerConversation: 2, joined: 1, excerptPublished: true };
}

/** @param {string} selector */
function clickButton(selector) {
  const button = document.querySelector(selector);
  if (!(button instanceof HTMLButtonElement)) throw new Error('Missing button ' + selector);
  if (button.disabled) throw new Error('Disabled button ' + selector);
  button.scrollIntoView({ block: 'center' });
  button.click();
}

/** @param {Harness['wait']} wait @param {Frame} frame @param {string} value */
async function saveProfile(wait, frame, value) {
  await frame.evaluate(editRules, value);
  const start = performance.now();
  await frame.evaluate(clickButton, '#collab-main form button[type="submit"]');
  await wait('saved profile readback', () => frame.evaluate(expected => {
    const rules = document.querySelector('#collab-main form textarea');
    const save = document.querySelector('#collab-main form button[type="submit"]');
    return rules instanceof HTMLTextAreaElement && rules.value === expected &&
      save instanceof HTMLButtonElement && !save.disabled &&
      document.querySelector('#notice-slot .banner-title')?.textContent === '已保存会话档案';
  }, value));
  return performance.now() - start;
}

/** @param {string} value */
function editRules(value) {
  const dismiss = document.querySelector('#notice-slot button');
  if (dismiss instanceof HTMLButtonElement) dismiss.click();
  const rules = document.querySelector('#collab-main form textarea');
  if (!(rules instanceof HTMLTextAreaElement)) throw new Error('Missing profile rules');
  rules.value = value;
  rules.dispatchEvent(new Event('input'));
}

/**
 * @param {typeof import('puppeteer-core')} puppeteer
 * @param {string} root
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ desktop: string, codexSmall: string, codexLarge: string }} paths
 */
exports.exerciseVsix = async (puppeteer, root, child, paths) => {
  const h = createHarness(puppeteer, root, child);
  const { browser, page } = await h.connect();
  const statusItem = '[id="revcol.extensor"] .statusbar-item-label';
  const icon = '.action-label[aria-label="Extensor"]';
  try {
    // --- P01: Cold open installed VSIX ---
    await page.waitForSelector(icon, { visible: true, timeout: 15000 });
    const coldStart = performance.now();
    let { frame, ms: coldInteractiveMs } = await h.openSidebar(page, icon);

    // Wait for cold usage scan S (100 files, 10,000 requests, empty cache)
    const coldScanMeta = await waitForScan(h, 0, 'sample S cold scan', 10_000, 0, 30000);
    const p03ColdScanMs = coldScanMeta.durationMs;

    // Select root-s (Sample S: 2 groups, 10 members, 500 revisions / 200 active) -> P04 cold list
    await waitText(h.wait, frame, '请先选择项目根目录', 'multi-root prompt');
    const coldListStart = performance.now();
    await frame.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'root-s');
      if (!btn) throw new Error('Missing root-s');
      btn.click();
    });
    await waitText(h.wait, frame, '组内会话', 'sample S group list rendered');
    const p04ColdListMs = +(performance.now() - coldListStart).toFixed(2);
    const p01TotalColdMs = +(performance.now() - coldStart).toFixed(2);

    // Verify P05 rendered rows <= 30 on Sample S & check Sample L (root-l: 100 members, 10k revisions)
    const sampleSRows = await frame.$$eval('#collab-main button.list-row', rows => rows.length);
    await selectRoot(frame, 'root-l');
    await waitText(h.wait, frame, '加载更多成员', 'sample L paginated at 30 members');
    const sampleLMemberRows = await frame.$$eval('[id^="member-row-"]', rows => rows.length);
    assert.equal(sampleLMemberRows, 30, 'Sample L must page first member list to 30 rows');
    await selectRoot(frame, 'root-s');
    await waitText(h.wait, frame, '10 个成员', 'back to sample S');

    const sampleS = await measureSampleS(h, frame, paths.codexSmall);

    // --- P02 Click feedback (20 samples + 3 warmup) & M10-04 day bucket zero-scan check ---
    const tabClickSamples = [];
    for (let i = 0; i < 23; i++) {
      const t0 = performance.now();
      await frame.click('#tab-stats');
      await h.wait('stats visible', () => frame.evaluate(() => !document.getElementById('stats-main')?.classList.contains('hidden')));
      const toStatsMs = performance.now() - t0;

      const t1 = performance.now();
      await frame.click('#tab-sessions');
      await h.wait('sessions visible', () => frame.evaluate(() => !document.getElementById('collab-main')?.classList.contains('hidden')));
      const toSessionsMs = performance.now() - t1;

      if (i >= 3) tabClickSamples.push(toStatsMs, toSessionsMs);
    }

    // M10-04.3: Switching day buckets in Stats must NOT trigger any disk scan
    await frame.click('#tab-stats');
    await h.wait('stats tab ready', () => frame.evaluate(() => !!document.querySelector('[data-day-range="7d"]')));
    const scansBeforeDayBuckets = (await h.hostCall('metrics')).scanCount;
    await frame.click('[data-day-range="7d"]');
    await frame.click('[data-day-range="today"]');
    await frame.click('[data-day-range="all"]');
    await delay(250);
    const scansAfterDayBuckets = (await h.hostCall('metrics')).scanCount;
    assert.equal(scansAfterDayBuckets, scansBeforeDayBuckets, 'Day bucket switch triggered disk scan!');
    await frame.click('#tab-sessions');
    await waitText(h.wait, frame, '组内会话', 'back on sessions tab');

    // --- P04 List switch (20 samples + 3 warmup) & Save profile (20 samples + 3 warmup) ---
    const listSamples = [];
    const groupOptions = await frame.evaluate(() => {
      const sel = document.querySelector('#context-bar select[aria-label="选择协作组"]');
      if (!(sel instanceof HTMLSelectElement)) throw new Error('Missing group selector');
      return Array.from(sel.options).map(o => ({ value: o.value, label: o.textContent.trim() }));
    });
    assert.ok(groupOptions.length >= 2, 'Sample S needs at least 2 groups');
    for (let i = 0; i < 23; i++) {
      const target = groupOptions[(i + 1) % 2];
      const t0 = performance.now();
      await frame.evaluate(val => {
        const sel = document.querySelector('#context-bar select[aria-label="选择协作组"]');
        if (!(sel instanceof HTMLSelectElement)) throw new Error('Missing group selector');
        sel.value = val;
        sel.dispatchEvent(new Event('change'));
      }, target.value);
      await h.wait('group switched ' + i, async () => {
        const text = await frame.evaluate(() => document.getElementById('collab-main')?.innerText || '');
        return text.includes('组内会话') && !text.includes('正在加载');
      });
      const elapsed = performance.now() - t0;
      if (i >= 3) listSamples.push(elapsed);
    }
    // Ensure we are back on Group 0 (which has 10 members & 200 active revisions)
    await frame.evaluate(val => {
      const sel = document.querySelector('#context-bar select[aria-label="选择协作组"]');
      if (!(sel instanceof HTMLSelectElement)) throw new Error('Missing group selector');
      if (sel.value !== val) {
        sel.value = val;
        sel.dispatchEvent(new Event('change'));
      }
    }, groupOptions[0].value);
    await waitText(h.wait, frame, '10 个成员', 'back on group 0');

    // Open member 0 detail and measure 20 real SQLite save commits
    await frame.click('[id^="member-row-"]');
    await waitText(h.wait, frame, '私有会话规则', 'member detail opened');
    const saveSamples = [];
    for (let i = 0; i < 23; i++) {
      const elapsed = await saveProfile(h.wait, frame, 'M04-11 bench save iteration ' + i);
      if (i >= 3) saveSamples.push(elapsed);
    }
    await frame.evaluate(clickButton, '#btn-page-back');
    await waitText(h.wait, frame, '组内会话', 'returned from member detail');

    // --- M04-11.2 / P03 Concurrent stress: Large cold usage scan (1000 files, 100k records) while editing/saving/previewing ---
    // Point codexDataDir to the 100k-record directory with empty cache so scan genuinely takes seconds without test backdoors
    const cacheDir = join(paths.desktop, 'plugin_data', 'extensor', 'cache');
    if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
    const scansBeforeHeavy = (await h.hostCall('metrics')).scanCount;
    await h.hostCall('updateSetting', { key: 'extensor.codexDataDir', value: paths.codexLarge });

    // Immediately interact while the 100k-record scan runs in background worker
    const concOpenStart = performance.now();
    await frame.click('[id^="member-row-"]');
    await waitText(h.wait, frame, '私有会话规则', 'concurrent open detail during heavy scan');
    const concurrentOpenDetailMs = +(performance.now() - concOpenStart).toFixed(2);

    const concurrentSaveMs = +(await saveProfile(h.wait, frame, 'Edited concurrently during 100k usage scan')).toFixed(2);
    await frame.evaluate(clickButton, '#btn-page-back');
    await waitText(h.wait, frame, '组内会话', 'back after concurrent save');

    // Open sync checklist and generate controlled preview concurrently
    const concPreviewStart = performance.now();
    await frame.evaluate(clickButton, '#btn-open-sync');
    await waitText(h.wait, frame, '待交接修订', 'concurrent checklist opened');
    await frame.evaluate(() => {
      const box = document.querySelector('#collab-main input[type="checkbox"]');
      if (box instanceof HTMLInputElement && !box.checked) box.click();
    });
    await frame.evaluate(clickButton, '#btn-gen-preview');
    await waitText(h.wait, frame, '受控交接预览', 'concurrent preview generated');
    const concurrentPreviewMs = +(performance.now() - concPreviewStart).toFixed(2);
    await frame.evaluate(clickButton, '#btn-page-back');
    await waitText(h.wait, frame, '组内会话', 'back from concurrent preview');

    // Switch to Stats tab during/after heavy scan (instant UI feedback)
    const concStatsStart = performance.now();
    await frame.click('#tab-stats');
    await h.wait('concurrent stats tab switch', () => frame.evaluate(() => !document.getElementById('stats-main')?.classList.contains('hidden')));
    const concurrentSwitchStatsMs = +(performance.now() - concStatsStart).toFixed(2);

    // Wait for the 100k-record scan to finish so we record its real total time too
    const heavyScanMeta = await waitForScan(h, scansBeforeHeavy, 'sample L cold scan', 100_000, 0, 60000);
    const p03Large100kColdMs = heavyScanMeta.durationMs;

    // Switch back to sample S codex dir before lifecycle cycles
    const beforeReturn = (await h.hostCall('metrics')).scanCount;
    await h.hostCall('updateSetting', { key: 'extensor.codexDataDir', value: paths.codexSmall });
    await h.wait('sample S restored before reopens', async () => {
      const m = await h.hostCall('metrics');
      return m.scanCount > beforeReturn && m.lastScan?.totalRequests === 10_000;
    });
    await frame.click('#tab-sessions');
    await waitText(h.wait, frame, '组内会话', 'back to sessions for P07');

    // --- P07 Lifecycle: 30 view close/reopen cycles (also measures P02 warm open) + 10 root switches ---
    // Warmup 3 cycles first
    for (let i = 0; i < 3; i++) {
      await hideSidebar(h.wait, page, frame, 'warmup-' + i);
      ({ frame } = await h.openSidebar(page, statusItem));
      await waitText(h.wait, frame, '组内会话', 'warmup reopen ' + i);
    }
    const memStart = await h.hostCall('metrics');
    const warmOpenSamples = [];
    let memMid = null;

    for (let i = 0; i < 30; i++) {
      await hideSidebar(h.wait, page, frame, 'cycle-' + i);
      const res = await h.openSidebar(page, statusItem);
      frame = res.frame;
      warmOpenSamples.push(res.ms);
      await waitText(h.wait, frame, '组内会话', 'reopen ' + i);
      if (i === 14) memMid = await h.hostCall('metrics');
    }

    const reopenScans = (await h.hostCall('metrics')).scanCount - memStart.scanCount;
    assert.equal(reopenScans, 0, 'Reopening unchanged usage started a redundant scan');

    // Wait for each project to render. Programmatic changes also fire on disabled selects.
    for (let i = 0; i < 10; i++) {
      const large = i % 2 === 0;
      const target = large ? 'root-l' : 'root-s';
      await selectRoot(frame, target);
      await waitText(h.wait, frame, large ? '100 个成员' : '10 个成员', 'P07 switch ' + (i + 1) + ' to ' + target);
    }
    const memEnd = await h.hostCall('metrics');

    assert.ok(memEnd.liveWorkers <= 2, 'Live workers leaked: ' + JSON.stringify(memEnd));
    assert.ok(memEnd.peakLiveWorkers <= 2, 'Peak workers grew: ' + JSON.stringify(memEnd));

    // --- P06 Idle (60s hidden + 100 rapid file writes => 0 background scans) ---
    await hideSidebar(h.wait, page, frame, 'p06-idle');
    await delay(500);
    const scansAtHide = (await h.hostCall('metrics')).scanCount;
    const targetFile = join(paths.codexSmall, 'sessions', 's0.jsonl');
    const extraLine = JSON.stringify({
      type: 'token_usage_record',
      payload: { model: 'gpt-5-codex', usage: { input_tokens: 1, output_tokens: 1 } }
    }) + '\n';
    for (let i = 0; i < 100; i++) {
      writeFileSync(targetFile, extraLine, { flag: 'a' });
    }
    console.log('[VSIX-P06] Waiting 60.5s while sidebar is hidden...');
    await delay(60_500);
    const scansAfter60sHidden = (await h.hostCall('metrics')).scanCount;
    assert.equal(scansAfter60sHidden, scansAtHide, `Background scans fired while hidden: ${scansAtHide} -> ${scansAfter60sHidden}`);

    // Reopen and verify single catch-up scan
    ({ frame } = await h.openSidebar(page, statusItem));
    await h.wait('catch-up scan on reveal', async () => (await h.hostCall('metrics')).scanCount > scansAfter60sHidden, 20000);
    await delay(300);
    const scansAfterReveal = (await h.hostCall('metrics')).scanCount;
    assert.equal(scansAfterReveal, scansAfter60sHidden + 1, 'Expected exactly 1 catch-up scan on reveal');

    await waitText(h.wait, frame, '10 个成员', 'sample S after reveal');
    // Keep the unbilled Codex fixture separate from the measured 100/1000-file scans.
    await h.hostCall('updateSetting', { key: 'extensor.usageEnabled', value: false });
    await h.wait('usage disabled', () => frame.evaluate(() => document.getElementById('usage-main')?.hidden));
    const scansBeforeHistory = (await h.hostCall('metrics')).scanCount;
    await h.hostCall('updateSetting', { key: 'extensor.codexDataDir', value: join(root, 'codex-history') });
    const history = await checkHistory(h.wait, frame);
    const historyScans = (await h.hostCall('metrics')).scanCount - scansBeforeHistory;
    assert.equal(historyScans, 0, 'History triggered a usage scan with usage disabled');
    assert.deepEqual(h.errors, [], 'Webview/page errors in installed VSIX: ' + JSON.stringify(h.errors));

    return {
      history: { ...history, usageScans: historyScans },
      p01: { coldInteractiveMs, totalColdWithListMs: p01TotalColdMs },
      p02: { warmOpen: stats(warmOpenSamples), tabClick: stats(tabClickSamples) },
      p03: {
        sampleSColdScanMs: p03ColdScanMs,
        ...sampleS,
        sampleL100kColdScanMs: p03Large100kColdMs,
        concurrentDuring100kScan: {
          openDetailMs: concurrentOpenDetailMs,
          saveCommitMs: concurrentSaveMs,
          previewMs: concurrentPreviewMs,
          switchStatsMs: concurrentSwitchStatsMs
        }
      },
      p04: {
        coldListMs: p04ColdListMs,
        listSwitch: stats(listSamples),
        saveCommit: stats(saveSamples)
      },
      p05: { sampleSInitialRows: sampleSRows, sampleLMemberRows },
      p06: {
        hidden60sAddedScans: scansAfter60sHidden - scansAtHide,
        revealCatchUpScans: scansAfterReveal - scansAfter60sHidden,
        dayBucketSwitchAddedScans: scansAfterDayBuckets - scansBeforeDayBuckets
      },
      p07: {
        viewReopenCycles: 30,
        reopenScans,
        rootSwitches: 10,
        memStart: { heapUsedMB: memStart.heapUsedMB, rssMB: memStart.rssMB, liveWorkers: memStart.liveWorkers },
        memMid: { heapUsedMB: memMid.heapUsedMB, rssMB: memMid.rssMB, liveWorkers: memMid.liveWorkers },
        memEnd: { heapUsedMB: memEnd.heapUsedMB, rssMB: memEnd.rssMB, liveWorkers: memEnd.liveWorkers, peakLiveWorkers: memEnd.peakLiveWorkers }
      },
      errors: h.errors
    };
  } finally {
    browser.disconnect();
  }
};
