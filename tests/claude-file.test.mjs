import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeInstallation, pairClaudeFile } from '../src/collaboration/adapters/claude-file';
import { canonical, currentUser } from '../src/collaboration/adapters/codex-file';
import { ownWindowsFixture } from './fixtures/windows-owner.mjs';

const signal = new AbortController().signal;

/** @param {...object} rows */
function jsonl(...rows) {
  return rows.map(row => JSON.stringify(row) + '\r\n').join('');
}

/** @param {import('node:test').TestContext} t */
async function fixture(t, longPath = false) {
  const scratch = join(await realpath(fileURLToPath(new URL('..', import.meta.url))), '.vscode-test');
  await mkdir(scratch, { recursive: true });
  assert.equal(await realpath(scratch), scratch);
  const base = await mkdtemp(join(scratch, 'm86-pair-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(base, 'Workspace');
  const home = longPath ? join(base, 'a'.repeat(120), 'b'.repeat(120), 'config') : join(base, "config [test] $x's");
  const folder = join(home, 'projects', longPath ? 'workspace' : canonical(root).replace(/[^a-z0-9]/gi, '-'));
  await Promise.all([mkdir(root), mkdir(folder, { recursive: true })]);
  const sessionId = randomUUID();
  const file = join(folder, sessionId + '.jsonl');
  const second = join(folder, randomUUID() + '.jsonl');
  if (process.platform === 'win32') {
    // Subsequent writes truncate the same files, preserving their owners.
    await Promise.all([writeFile(file, ''), writeFile(second, '')]);
    await ownWindowsFixture(base, [root, file, second]);
  }
  const route = { type: 'api-request-route', sessionId, credential: 'synthetic-credential' };
  const queue = { type: 'queue-operation', sessionId, content: 'synthetic-queue-content' };
  const user = { type: 'user', sessionId, cwd: root, isSidechain: false, entrypoint: 'sdk-cli',
    version: '2.1.358', message: { content: 'synthetic-message' } };
  return { base, root, home, folder, file, second, route, queue, user };
}

test('M08-06 Claude 2.1.358 pairs only the selected root and returns no transcript or path', async t => {
  const { root, home, file, second, route, queue, user } = await fixture(t);
  const contents = jsonl(route, queue, queue, user) + 'not another header\n';
  const other = { ...user, sessionId: basename(second, '.jsonl') };
  await Promise.all([writeFile(file, contents), writeFile(second, jsonl(other))]);
  const installationId = createHash('sha256').update(JSON.stringify([currentUser(), canonical(home)])).digest('hex');
  assert.equal(await claudeInstallation(home), installationId);
  const picker = [root, home, file].map(path => path.replace(/^[A-Z]:/, drive => drive.toLowerCase()));
  const expected = { adapterId: 'claude-code', environmentId: 'local:' + process.platform,
    installationId, nativeSessionId: user.sessionId, nativeAgentId: null };
  assert.deepEqual(await pairClaudeFile(picker[0], picker[1], picker[2], signal), expected);
  assert.deepEqual(await pairClaudeFile(root, home, second, signal), { ...expected, nativeSessionId: other.sessionId });
  assert.equal(await readFile(file, 'utf8'), contents);
});

test('M08-06 Claude verifies Windows ownership for long configuration and transcript paths', {
  skip: process.platform !== 'win32'
}, async t => {
  const { root, home, file, user } = await fixture(t, true);
  await writeFile(file, jsonl(user));
  assert.ok(home.length > 260);
  const installationId = await claudeInstallation(home);
  assert.ok(installationId);
  assert.deepEqual(await pairClaudeFile(root, home, file, signal), {
    adapterId: 'claude-code', environmentId: 'local:win32', installationId,
    nativeSessionId: user.sessionId, nativeAgentId: null
  });
});

test('M08-06 Claude rejects partial, conflicting, cross-project and child identities before a good row', async t => {
  const { root, home, file, route, queue, user } = await fixture(t);
  const other = randomUUID();
  for (const row of [
    { ...route, sessionId: other }, { ...queue, agentId: 'worker' }, { ...queue, isSidechain: false },
    { ...route, cwd: root }, { ...user, sessionId: other }, { ...user, sessionId: undefined },
    { ...user, session_id: other }, { ...user, isSidechain: true }, { ...user, isSidechain: 'false' },
    { ...user, isSidechain: undefined }, { ...user, is_sidechain: true }, { ...user, agentId: 'worker' },
    { ...user, agentId: null }, { ...user, agent_id: 'worker' }, { ...user, parentSessionId: other },
    { ...user, cwd: undefined }, { ...user, cwd: '.' }, { ...user, cwd: home }, { ...user, cwd: root + ' ' },
    { ...user, cwd: join(root, 'child') }, { ...user, cwd: root.replace('Workspace', 'workspace') }
  ]) {
    await writeFile(file, jsonl(route, row, user));
    assert.equal(await pairClaudeFile(root, home, file, signal), undefined);
  }
});

test('M08-06 Claude bounds the complete header, handles split lines and cancels without leaking errors', async t => {
  const { root, home, file, route, user } = await fixture(t);
  const snapshot = { type: 'file-history-snapshot', content: '文'.repeat(2000) };
  await writeFile(file, jsonl(snapshot, route, user));
  assert.equal((await pairClaudeFile(root, home, file, signal))?.nativeSessionId, user.sessionId);
  const controller = new AbortController();
  const pending = pairClaudeFile(root, home, file, controller.signal);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(await pairClaudeFile(root, home, file, controller.signal), undefined);
  for (const contents of [
    '', jsonl(route), JSON.stringify(user), '{"credential":"synthetic-secret"\n' + jsonl(user),
    'null\n' + jsonl(user), '[]\n' + jsonl(user), jsonl(route).repeat(16) + jsonl(user),
    jsonl({ ...route, content: 'x'.repeat(128 * 1024) }, user)
  ]) {
    await writeFile(file, contents);
    assert.equal(await pairClaudeFile(root, home, file, signal), undefined);
  }
});

test('M08-06 Claude checks local, real configuration and the exact projects/folder/UUID.jsonl layout', async t => {
  const { base, root, home, folder, file, user } = await fixture(t);
  const name = basename(file);
  const contents = jsonl(user);
  await writeFile(file, contents);
  for (const bad of ['relative', '//remote/share', file, join(base, 'absent')]) {
    assert.equal(await claudeInstallation(bad), undefined);
  }
  assert.notEqual(await claudeInstallation(root), await claudeInstallation(home));
  const outside = join(base, 'other', 'projects', 'folder', name);
  const nested = join(folder, user.sessionId, 'subagents', name);
  for (const bad of [outside, nested, join(home, 'projects', name), join(folder, 'agent-' + name),
    join(folder, 'bad.jsonl'), join(folder, name + '.bak')]) {
    await mkdir(dirname(bad), { recursive: true });
    await writeFile(bad, contents);
    assert.equal(await pairClaudeFile(root, home, bad, signal), undefined);
  }
  const traversal = [folder, 'ignored', '..', name].join(sep);
  for (const [project, directory, path] of [[root, home, file + sep], ['.', home, file], [root, home, traversal],
    [root, home, name], [root, home, join(folder, randomUUID() + '.jsonl')]]) {
    assert.equal(await pairClaudeFile(project, directory, path, signal), undefined);
  }
  await writeFile(file, jsonl({ ...user, cwd: base }));
  assert.equal(await pairClaudeFile(base, home, file, signal), undefined);
});

test('M08-06 Claude refuses redirected directories, symlinks and hard links', async t => {
  const { base, root, home, folder, file, user } = await fixture(t);
  const alias = join(base, 'alias');
  const projectLink = join(base, 'project-link');
  const redirect = join(home, 'projects', 'redirect');
  const other = join(base, 'other');
  const name = basename(file);
  await Promise.all([writeFile(file, jsonl(user)), mkdir(other), symlink(home, alias, 'junction'),
    symlink(folder, redirect, 'junction'), symlink(root, projectLink, 'junction')]);
  await symlink(join(home, 'projects'), join(other, 'projects'), 'junction');
  assert.equal(await claudeInstallation(alias), undefined);
  assert.equal(await pairClaudeFile(projectLink, home, file, signal), undefined);
  for (const [directory, path] of [[alias, join(alias, 'projects', basename(folder), name)],
    [other, join(other, 'projects', basename(folder), name)], [home, join(redirect, name)]]) {
    assert.equal(await pairClaudeFile(root, directory, path, signal), undefined);
  }
  if (process.platform !== 'win32') {
    const target = join(base, 'transcript');
    const linked = join(folder, randomUUID() + '.jsonl');
    await writeFile(target, jsonl({ ...user, sessionId: basename(linked, '.jsonl') }));
    await symlink(target, linked);
    assert.equal(await pairClaudeFile(root, home, linked, signal), undefined);
  }
  await link(file, join(base, 'hard-link'));
  assert.equal(await pairClaudeFile(root, home, file, signal), undefined);
});
