import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUsageSnapshot } from '../src/provider';
import { ClaudeCodeProvider } from '../src/providers/claude-code';
import { CodexProvider } from '../src/providers/codex';
import { scanSessionFiles } from '../src/providers/file-cache';
import { filterUsageRecordsByScope } from '../src/workspace/scope';

/** @type {import('../src/providers/types').ProviderContext} */
const context = {
  workspaceFolders: [], timeRange: { preset: 'all', startMs: 0, endMs: Number.MAX_SAFE_INTEGER },
  force: false, env: {}
};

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
    async function scan(force = false) {
      const snapshot = await readUsageSnapshot({
        dataDirectory: join(root, 'missing'), includeCli: false, scope: 'all', force,
        includeCodex: codex, includeClaude: !codex, codexDataDirectory: root, claudeDataDirectory: root
      }, history);
      if (!snapshot.ok) assert.fail(snapshot.message);
      const health = snapshot.providers.find(row => row.providerId === id);
      assert.ok(health);
      assert.doesNotMatch(JSON.stringify(snapshot), /private-text/);
      return { ...health, tokens: snapshot.data.totalTokens };
    }
    return { root, file, cache, dir, scan, history };
  }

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
