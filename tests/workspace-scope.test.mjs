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
