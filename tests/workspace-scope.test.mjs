import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterUsageRecordsByScope,
  findWorkspaceForPath,
  isUsageScopeMode,
  isPathWithinWorkspace,
  normalizeWorkspacePath
} from '../src/workspace/scope';

/** @typedef {import('../src/model/usage').UsageRecord} UsageRecord */

/**
 * @param {string} id
 * @param {string} [projectPath]
 * @returns {UsageRecord}
 */
function record(id, projectPath) {
  return {
    id,
    agent: 'test',
    sessionId: `session-${id}`,
    timestampMs: 1000,
    model: 'Test Model',
    ...(projectPath ? { projectPath } : {}),
    inputTokens: 10,
    cacheReadTokens: 5,
    outputTokens: 2,
    status: 'ok'
  };
}

test('accepts only supported usage scope values', () => {
  assert.equal(isUsageScopeMode('current'), true);
  assert.equal(isUsageScopeMode('all'), true);
  assert.equal(isUsageScopeMode('workspace'), false);
  assert.equal(isUsageScopeMode(undefined), false);
});

test('normalizes Windows paths and respects directory boundaries', () => {
  assert.equal(
    normalizeWorkspacePath('D:\\NIII\\Extensor\\', 'win32'),
    'd:/niii/extensor'
  );
  assert.equal(
    isPathWithinWorkspace(
      'D:\\NIII\\extensor',
      'd:/NIII/extensor/src/index.ts',
      'win32'
    ),
    true
  );
  assert.equal(
    isPathWithinWorkspace(
      'D:\\NIII\\extensor',
      'D:\\NIII\\extensor-old\\file.ts',
      'win32'
    ),
    false
  );
  assert.equal(
    isPathWithinWorkspace('/work/extensor', '/work/extensor/src/file.ts', 'posix'),
    true
  );
  assert.equal(
    isPathWithinWorkspace('C:\\', 'C:\\project\\file.ts', 'win32'),
    true
  );
});

for (const platform of /** @type {const} */ (['win32', 'posix'])) {
  const base = platform === 'win32' ? 'D:/Work' : '/work';
  const root = base + '/repo';

  test('F13 resolves dot segments before matching roots and candidates on ' + platform, () => {
    assert.equal(isPathWithinWorkspace(root, root + '/../other', platform), false);
    assert.equal(isPathWithinWorkspace(root, root + '/src/../../repo-old', platform), false);
    assert.equal(isPathWithinWorkspace(root, base + '/other/../repo/./src', platform), true);
    assert.equal(isPathWithinWorkspace(root + '/./src/..', root, platform), true);
    assert.equal(isPathWithinWorkspace(root, 'relative/../repo', platform), false);

    const outer = { path: root + '/long-folder/..' };
    const inner = { path: root + '/app' };
    const folders = [outer, inner];
    assert.equal(findWorkspaceForPath(root + '/app/../lib', folders, platform), outer);
    assert.equal(findWorkspaceForPath(root + '/lib/../app/src', folders, platform), inner);
    assert.equal(findWorkspaceForPath(root + '/app/../../other', folders, platform), undefined);
  });

  test('F13 current and all scopes agree on attribution on ' + platform, () => {
    const rows = [
      record('outside', root + '/../other'),
      record('inside', base + '/other/../repo/src'),
      record('same', root + '/./src/..'),
      record('missing')
    ];
    for (const mode of /** @type {const} */ (['current', 'all'])) {
      const result = filterUsageRecordsByScope(rows, {
        platform, mode, workspaceFolders: [{ path: root }, { path: root + '/src' }]
      });
      assert.deepEqual(result.records.map(row => row.id),
        mode === 'current' ? ['inside', 'same'] : ['outside', 'inside', 'same', 'missing']);
      assert.equal(result.totalRecords, 4);
      assert.equal(result.matchedRecords, 2);
      assert.equal(result.unattributedRecords, 2);
    }
  });
}

test('F13 preserves platform-specific separators, roots and filename characters', () => {
  assert.equal(isPathWithinWorkspace('D:\\Repo', 'd:/repo\\src/..\\..\\other', 'win32'), false);
  assert.equal(isPathWithinWorkspace('D:\\', 'D:\\..\\src', 'win32'), true);
  assert.equal(isPathWithinWorkspace('D:\\', 'D:repo\\src', 'win32'), false);
  assert.equal(isPathWithinWorkspace('\\\\host\\share\\repo', '\\\\host\\share\\repo\\..\\other', 'win32'), false);
  assert.equal(isPathWithinWorkspace('\\\\host\\share', '\\\\host\\share\\..\\repo', 'win32'), true);
  assert.equal(isPathWithinWorkspace('/repo', '/repo/..\\other', 'posix'), true);
  assert.equal(isPathWithinWorkspace('/repo', '/repo/.. ', 'posix'), true);
  assert.equal(isPathWithinWorkspace('/repo', '/repo/../Repo', 'posix'), false);
  assert.equal(isPathWithinWorkspace('/', '/../../other', 'posix'), true);
});

test('chooses the longest matching workspace in a multi-root project', () => {
  const folders = [
    { path: 'D:\\NIII\\extensor', name: 'extensor' },
    { path: 'D:\\NIII\\extensor\\packages\\app', name: 'app' }
  ];

  assert.equal(
    findWorkspaceForPath('d:/NIII/extensor/packages/app/src/file.ts', folders, 'win32')
      ?.name,
    'app'
  );
  assert.equal(
    findWorkspaceForPath('D:\\NIII\\extensor\\src\\file.ts', folders, 'win32')?.name,
    'extensor'
  );
});

test('filters usage to the current workspace and counts unattributed records', () => {
  const result = filterUsageRecordsByScope([
    record('inside', 'D:\\NIII\\extensor\\src\\index.ts'),
    record('outside', 'D:\\NIII\\other\\src\\index.ts'),
    record('missing')
  ], {
    mode: 'current',
    workspaceFolders: [{ path: 'D:\\NIII\\extensor' }],
    platform: 'win32'
  });

  assert.equal(result.mode, 'current');
  assert.equal(result.workspaceCount, 1);
  assert.equal(result.totalRecords, 3);
  assert.equal(result.matchedRecords, 1);
  assert.equal(result.unattributedRecords, 2);
  assert.deepEqual(result.records.map(item => item.id), ['inside']);
});

test('shows all records in all mode without double counting', () => {
  const result = filterUsageRecordsByScope([
    record('inside', 'D:\\NIII\\extensor\\src\\index.ts'),
    record('outside', 'D:\\NIII\\other\\src\\index.ts')
  ], {
    mode: 'all',
    workspaceFolders: [
      { path: 'D:\\NIII\\extensor' },
      { path: 'D:\\NIII\\extensor\\' }
    ],
    platform: 'win32'
  });

  assert.equal(result.mode, 'all');
  assert.equal(result.matchedRecords, 1);
  assert.equal(result.unattributedRecords, 1);
  assert.deepEqual(result.records.map(item => item.id), ['inside', 'outside']);
});

test('falls back to all mode when no workspace folder is open', () => {
  const result = filterUsageRecordsByScope([record('outside', 'D:\\other\\file.ts')], {
    mode: 'current',
    workspaceFolders: [],
    platform: 'win32'
  });

  assert.equal(result.mode, 'all');
  assert.deepEqual(result.records.map(item => item.id), ['outside']);
});
