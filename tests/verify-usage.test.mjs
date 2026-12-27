import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

test('R02 usage verification respects the extension data root and leaves the alternate root untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-verify-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const selected = join(root, 'selected');
  const legacy = join(root, 'legacy');
  await Promise.all([mkdir(join(selected, 'conversations'), { recursive: true }), mkdir(legacy)]);
  const db = new DatabaseSync(join(selected, 'conversations', 'sample.db'));
  try {
    db.exec("CREATE TABLE steps(idx, metadata); CREATE TABLE gen_metadata(idx, data);" +
      "INSERT INTO gen_metadata VALUES(1, X'0A0422021007')");
  } finally {
    db.close();
  }
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/verify-real-usage.mjs'], {
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: selected, EXTENSOR_DATA_DIR: legacy,
      ANTIGRAVITY_CLI_DATA_DIR: '', CODEX_HOME: join(root, 'codex'), CLAUDE_CONFIG_DIR: join(root, 'claude'),
      EXTENSOR_WORKSPACE: root, USERPROFILE: root, HOME: root }
  });
  const result = JSON.parse(stdout);
  assert.equal(result.dataDirectory, selected);
  assert.equal(result.all.actual.input, 7);
  assert.deepEqual(await readdir(legacy), []);
});
