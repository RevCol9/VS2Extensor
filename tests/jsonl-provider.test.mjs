import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUsageSnapshot } from '../src/provider';
import { ClaudeCodeProvider } from '../src/providers/claude-code';
import { CodexProvider } from '../src/providers/codex';
import { readSessionEvents, scanSessionFiles } from '../src/providers/file-cache';
import { filterUsageRecordsByScope } from '../src/workspace/scope';

/** @type {import('../src/providers/types').ProviderContext} */
const context = {
  workspaceFolders: [], timeRange: { preset: 'all', startMs: 0, endMs: Number.MAX_SAFE_INTEGER },
  force: false, env: {}
};

test('streamed JSONL preserves physical line numbers, split UTF-8, CRLF and an unterminated last row', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'extensor-lines-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.jsonl');
  const long = 'x'.repeat(65535 - '{"text":"'.length) + '中文';
  await writeFile(file, [JSON.stringify({ text: long }), '', '{bad', '{"text":"end"}'].join('\r\n'));
  /** @type {unknown[]} */
  const rows = [];
  const result = await readSessionEvents(file, (event, n) => rows.push([n, event.text]));
  assert.equal(result, 'damaged');
  assert.deepEqual(rows, [[1, long], [4, 'end']]);
});

test('JSONL read and visitor errors reject the scan and stop delivery within a chunk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'extensor-lines-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.jsonl');
  await assert.rejects(readSessionEvents(file, () => assert.fail()), { code: 'ENOENT' });
  await writeFile(file, '{}\n{}\n{}');
  let calls = 0;
  await assert.rejects(readSessionEvents(file, () => {
    calls++;
    throw new Error('visitor failed');
  }), /visitor failed/);
  assert.equal(calls, 1);
});

test('session reads keep traversal order across batches, subfolders and individual failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions');
  const sub = join(dir, 'b');
  await mkdir(sub, { recursive: true });
  const names = ['a', 'b/nested', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  await Promise.all(names.map(name => writeFile(join(dir, name + '.jsonl'), '{}')));
  const order = (await readdir(dir, { withFileTypes: true })).map(entry =>
    entry.isDirectory() ? join(sub, 'nested.jsonl') : join(dir, entry.name));
  const failed = join(dir, 'e.jsonl');
  let active = 0;
  let peak = 0;
  const result = await scanSessionFiles({ dataDirectory: root }, 'sessions', 'cache.json',
    { id: 'codex', label: 'Codex' }, false, async path => {
      active++;
      peak = Math.max(peak, active);
      try {
        if (path === failed) throw new Error('unreadable');
        await new Promise(resolve => setTimeout(resolve, path === join(dir, 'c.jsonl') ? 30 : 5));
        return { integrity: 'complete', records: [{
          id: path, sessionId: 's', model: 'test', agent: 'codex', timestampMs: 1,
          inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, status: 'ok'
        }] };
      } finally {
        active--;
      }
    }, 1);
  if (!result.ok) assert.fail(result.error);
  assert.match(result.warning ?? '', /^1 Codex/);
  assert.deepEqual(result.records.map(row => row.id), order.filter(path => path !== failed));
  assert.ok(peak <= 4);
  assert.equal(active, 0);
});

test('forced scans reuse trusted rows for multiple incomplete files alongside fresh siblings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions');
  await mkdir(dir);
  const paths = ['a', 'b', 'c'].map(id => join(dir, id + '.jsonl'));
  /** @param {number} tokens */
  const usage = tokens => JSON.stringify({
    type: 'token_usage_record', payload: { usage: { output_tokens: tokens } }
  });
  await Promise.all(paths.map((path, index) => writeFile(path, usage(index + 1))));
  const provider = new CodexProvider({ dataDirectory: root });
  const good = await provider.scan(context);
  assert.ok(good.ok && !good.warning);
  const cache = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
  const saved = await readFile(cache, 'utf8');
  await Promise.all([
    writeFile(paths[0], usage(8) + '\n{'),
    writeFile(paths[1], '{'),
    writeFile(paths[2], usage(9))
  ]);
  const partial = await provider.scan({ ...context, force: true });
  if (!partial.ok) assert.fail(partial.error);
  assert.equal(partial.sources?.[0]?.status, 'cached');
  assert.deepEqual(partial.records.map(row => row.outputTokens).sort(), [1, 2, 9]);
  assert.equal(await readFile(cache, 'utf8'), saved);
});

for (const Provider of [CodexProvider, ClaudeCodeProvider]) {
  const codex = Provider === CodexProvider;
  const id = codex ? 'codex' : 'claude-code';

  /** @param {number} tokens @param {string} [cwd] */
  function event(tokens, cwd = '/tmp/repo ') {
    const usage = { input_tokens: tokens };
    return codex ? [
      { type: 'turn_context', payload: { turn_id: 't', cwd } },
      { type: 'token_usage_record', payload: { response_id: String(tokens), usage } }
    ].map(row => JSON.stringify(row)).join('\n') : JSON.stringify({
      type: 'assistant', cwd, requestId: String(tokens), message: { usage }
    });
  }

  /** @param {import('node:test').TestContext} t */
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'extensor-jsonl-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, codex ? 'sessions' : 'projects');
    await mkdir(dir);
    const file = join(dir, 'one.jsonl');
    const cache = join(root, 'plugin_data', 'extensor', id + '-usage-cache.json');
    const history = new Map();
    async function scan(force = false, current = false) {
      const snapshot = await readUsageSnapshot({
        dataDirectory: join(root, 'missing'), includeCli: false, scope: current ? 'current' : 'all', force,
        workspaceFolders: [root],
        includeCodex: codex, includeClaude: !codex, codexDataDirectory: root, claudeDataDirectory: root
      }, history);
      if (!snapshot.ok) assert.fail(snapshot.message);
      const health = snapshot.providers.find(row => row.providerId === id);
      assert.ok(health);
      assert.doesNotMatch(JSON.stringify(snapshot), /private-text/);
      return { ...health, tokens: snapshot.data.totalTokens, data: snapshot.data, totalRecords: snapshot.totalRecords };
    }
    return { root, file, cache, dir, scan, history };
  }

  /** @param {string} cwd @param {string} sessionId @param {string} requestId @param {number} tokens */
  function request(cwd, sessionId, requestId, tokens) {
    const usage = { input_tokens: tokens };
    const timestamp = new Date().setHours(12, 0, 0, 0);
    return codex ? JSON.stringify({
      timestamp, type: 'token_usage_record', payload: { session_id: sessionId, response_id: requestId, usage }
    }) : JSON.stringify({ timestamp, type: 'assistant', sessionId, requestId, cwd, message: { usage } });
  }

  test(id + ' counts copied history once before workspace, day and source aggregation', async t => {
    const { root, dir, file, cache, scan } = await fixture(t);
    const copy = join(dir, 'copy.jsonl');
    const meta = JSON.stringify(codex ? { type: 'session_meta', payload: { id: 's', cwd: root } }
      : { type: 'user', sessionId: 's', cwd: root });
    const first = meta + '\n' + request(root, 's', 'first', 34);
    await writeFile(file, first);
    assert.equal((await scan()).tokens, 34);
    await writeFile(copy, first);
    assert.equal((await scan()).recordCount, 1);
    await appendFile(copy, '\n' + request(root, 's', 'second', 6));
    for (const [force, current] of [[false, false], [false, true], [true, true]]) {
      const { data, totalRecords, recordCount } = await scan(force, current);
      assert.deepEqual([totalRecords, recordCount, data.totalRequests, data.totalTokens], [2, 2, 2, 40]);
      assert.deepEqual([data.ranges?.today.totalRequests, data.ranges?.today.totalTokens], [2, 40]);
      assert.deepEqual(data.sources.map(s => [s.id, s.requests, s.tokens]), [[id, 2, 40]]);
    }
    const old = JSON.parse(await readFile(cache, 'utf8'));
    assert.equal(old.files[file].records.length, 1);
    assert.equal(old.files[copy].records.length, 2);
    old.parserVersion = codex ? 2 : 1;
    old.files[file].records[0].inputTokens = 99;
    await writeFile(cache, JSON.stringify(old));
    assert.equal((await scan()).tokens, 40);
    const saved = await readFile(cache, 'utf8');
    assert.notEqual(JSON.parse(saved).parserVersion, old.parserVersion);
    await appendFile(file, '\nprivate-text');
    await appendFile(copy, '\n' + request(root, 's', 'third', 6));
    for (const force of [false, true]) {
      const partial = await scan(force);
      assert.ok(partial.stale);
      assert.deepEqual([partial.recordCount, partial.tokens], [3, 46]);
      assert.equal(await readFile(cache, 'utf8'), saved);
    }
    await rm(file);
    assert.equal((await scan()).tokens, 46);
  });

  test(id + ' keeps undated corrections over an older copy and preserves the billing date', async t => {
    const { root, dir, file } = await fixture(t);
    const initial = request(root, 's', 'r', 34);
    const correction = JSON.parse(request(root, 's', 'r', 6));
    delete correction.timestamp;
    await writeFile(file, initial + '\n' + JSON.stringify(correction));
    await writeFile(join(dir, 'two.jsonl'), initial);
    const provider = new Provider({ dataDirectory: root });
    for (const force of [true, false]) {
      const result = await provider.scan({ ...context, force });
      if (!result.ok) assert.fail(result.error);
      assert.deepEqual(result.records.map(r => [r.timestampMs, r.inputTokens]), [[JSON.parse(initial).timestamp, 6]]);
    }
  });

  test(id + ' unions partial overlaps without collapsing equal deltas or ambiguous display IDs', async t => {
    const { root, dir, file } = await fixture(t);
    /** @param {string} session @param {string} key */
    const row = (session, key) => request(root, session, key, 6);
    await writeFile(file, [row('s', 'a'), row('s', 'b'), row('s:x', 'z')].join('\n'));
    await writeFile(join(dir, 'copy.jsonl'), [row('s', 'b'), row('s', 'c'), row('s', 'x:z'), row('t', 'b')].join('\n'));
    const provider = new Provider({ dataDirectory: root });
    for (const force of [false, false, true]) {
      const result = await provider.scan({ ...context, force });
      if (!result.ok) assert.fail(result.error);
      assert.deepEqual(result.records.map(r => [r.sessionId, r.id, r.inputTokens]).sort(), [
        ['s', 's:a', 6], ['s', 's:b', 6], ['s', 's:c', 6], ['s', 's:x:z', 6], ['s:x', 's:x:z', 6], ['t', 't:b', 6]
      ]);
    }
  });

  test(id + ' never treats basenames or generated line IDs as shared identities', async t => {
    const { root, dir, file } = await fixture(t);
    const sub = join(dir, 'nested');
    await mkdir(sub);
    const rows = [event(11), request(root, 'one', '', 12), request(root, 'one', codex ? '3' : 'line-2', 13)];
    for (const path of [file, join(sub, 'one.jsonl')]) await writeFile(path, rows.join('\n'));
    const provider = new Provider({ dataDirectory: root });
    for (const force of [true, false]) {
      const result = await provider.scan({ ...context, force });
      if (!result.ok) assert.fail(result.error);
      assert.deepEqual(result.records.map(r => r.inputTokens).sort(), [11, 11, 12, 12, 13]);
      assert.ok(result.records.every(r => !('request' in r)));
    }
  });

  test(id + ' protects complete usage and cache on corrupt JSONL and recovers on ordinary scans', async t => {
    const { file, cache, scan, history } = await fixture(t);
    await writeFile(file, event(123));
    const good = await scan();
    assert.equal(good.tokens, 123);
    const saved = await readFile(cache, 'utf8');
    const previous = [...history.values()][0];
    for (const bad of ['private-text\n', event(6) + '\nprivate-text\n' + event(7),
      event(9) + '\n{"private-text":']) {
      await writeFile(file, bad);
      const partial = await scan(true);
      assert.equal(partial.tokens, 123);
      assert.ok(partial.stale);
      assert.notEqual(partial.status, 'ok');
      assert.equal(partial.lastSuccessAtMs, good.lastSuccessAtMs);
      assert.equal([...history.values()][0], previous);
      assert.equal(await readFile(cache, 'utf8'), saved);
    }
    await appendFile(file, 'true}');
    const recovered = await scan();
    assert.equal(recovered.tokens, 9);
    assert.equal(recovered.status, 'ok');
    assert.ok(!recovered.stale);
    for (const empty of ['', '\n \t\r\n', '{"type":"user"}']) {
      await writeFile(file, empty);
      const clean = await scan();
      assert.equal(clean.status, 'ok');
      assert.equal(clean.tokens, 0);
      assert.deepEqual(JSON.parse(await readFile(cache, 'utf8')).files[file].records, []);
      await writeFile(file, event(15));
      assert.equal((await scan()).tokens, 15);
    }
    await rm(cache);
    await writeFile(file, event(2) + '\nprivate-text');
    const uncached = await scan();
    assert.ok(uncached.stale);
    assert.equal(uncached.tokens, 15);
  });

  test(id + ' keeps healthy siblings and later appends visible around isolated damage', async t => {
    const { dir, file, cache, scan, history } = await fixture(t);
    const sibling = join(dir, 'two.jsonl');
    await writeFile(file, event(20));
    await writeFile(sibling, event(10));
    assert.equal((await scan()).tokens, 30);
    const saved = await readFile(cache, 'utf8');
    await appendFile(file, '\nprivate-text');
    await writeFile(sibling, event(100));
    const partial = await scan();
    assert.ok(partial.stale);
    assert.equal(partial.tokens, 120);
    await appendFile(file, '\n' + event(7));
    const continued = await scan(true);
    assert.ok(continued.stale);
    assert.equal(continued.tokens, 127);
    assert.equal(await readFile(cache, 'utf8'), saved);
    history.clear();
    const restarted = await scan();
    assert.ok(restarted.stale);
    assert.equal(restarted.lastSuccessAtMs, undefined);
    assert.equal(restarted.tokens, 127);
    assert.equal(history.size, 0);
  });

  test(id + ' never caches a bad first read or discloses malformed lines', async t => {
    const { root, file, cache } = await fixture(t);
    const provider = new Provider({ dataDirectory: root });
    await writeFile(file, 'private-text');
    const failed = await provider.scan(context);
    assert.ok(!failed.ok);
    assert.doesNotMatch(JSON.stringify(failed), /private-text/);
    await appendFile(file, '\r\n' + event(5));
    const partial = await provider.scan(context);
    if (!partial.ok) assert.fail(partial.error);
    assert.ok(partial.warning);
    assert.equal(partial.records[0].inputTokens, 5);
    assert.doesNotMatch(JSON.stringify(partial), /private-text/);
    await assert.rejects(readFile(cache), { code: 'ENOENT' });
  });

  test(id + ' rebuilds trimmed paths and scopes POSIX names on fresh and cached scans', async t => {
    const { root, file, cache } = await fixture(t);
    const provider = new Provider({ dataDirectory: root });
    const cwd = '/tmp/repo ';
    const inherited = codex ? [
      { type: 'session_meta', payload: { cwd } },
      { type: 'token_usage_record', payload: { usage: { input_tokens: 10 } } }
    ] : [
      { type: 'user', cwd },
      { type: 'assistant', message: { usage: { input_tokens: 10 } } }
    ];
    await writeFile(file, [...inherited.map(row => JSON.stringify(row)), event(20, '/tmp/repo\\sub ')].join('\n'));
    await provider.scan(context);
    const old = JSON.parse(await readFile(cache, 'utf8'));
    old.parserVersion = codex ? 1 : undefined;
    old.files[file].records[0].projectPath = '/tmp/repo';
    await writeFile(cache, JSON.stringify(old));
    for (let i = 0; i < 2; i++) {
      const result = await provider.scan(context);
      if (!result.ok) assert.fail(result.error);
      assert.deepEqual(result.records.map(row => [row.projectPath, row.projectName]),
        [['/tmp/repo ', 'repo '], ['/tmp/repo\\sub ', 'repo\\sub ']]);
      for (const path of ['/tmp/repo', '/tmp/repo ', '/tmp/repo\\sub ']) {
        const filtered = filterUsageRecordsByScope(result.records, {
          platform: 'posix', mode: 'current', workspaceFolders: [{ path }]
        });
        assert.equal(filtered.records.length, path === '/tmp/repo' ? 0 : 1);
      }
    }
    assert.equal(JSON.parse(await readFile(cache, 'utf8')).files[file].records[0].projectPath, '/tmp/repo ');
  });
}

test('a valid JSONL prefix cannot replace cached usage if the file changes during parsing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-changing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions');
  await mkdir(dir);
  const file = join(dir, 'active.jsonl');
  await writeFile(file, JSON.stringify({
    type: 'token_usage_record', payload: { usage: { output_tokens: 8 } }
  }));
  const provider = new CodexProvider({ dataDirectory: root });
  await provider.scan(context);
  const name = 'codex-usage-cache.json';
  const cache = join(root, 'plugin_data', 'extensor', name);
  const saved = await readFile(cache, 'utf8');
  const partial = await scanSessionFiles({ dataDirectory: root }, 'sessions', name, { id: 'codex', label: 'Codex' }, true,
    async path => {
      await appendFile(path, '\n{}');
      return { records: [], integrity: 'complete' };
    }, JSON.parse(saved).parserVersion);
  if (!partial.ok) assert.fail(partial.error);
  assert.ok(partial.warning);
  assert.equal(partial.records[0].outputTokens, 8);
  assert.equal(await readFile(cache, 'utf8'), saved);
});
