import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { configuredCollaborationRoot, dashboardSettings } from '../src/settings';
import { displayLanguage } from '../src/shared/language';

/** @param {Record<string, unknown>} values @returns {Parameters<typeof dashboardSettings>[0]} */
function config(values) {
  return {
    get: (key, fallback) => Object.hasOwn(values, key) ? /** @type {typeof fallback} */ (values[key]) : fallback
  };
}

test('v0.6 display language defaults to Chinese and follows English only in auto mode', () => {
  assert.equal(dashboardSettings(config({}), 'en-US').language, 'zh-CN');
  assert.equal(dashboardSettings(config({ language: 'auto' }), 'en-US').language, 'en');
  assert.equal(displayLanguage('en', 'zh-CN'), 'en');
  assert.equal(displayLanguage('zh-CN', 'en'), 'zh-CN');
  for (const host of ['en', 'EN-gb', 'en-US']) assert.equal(displayLanguage('auto', host), 'en');
  for (const host of ['zh', 'zh-CN', 'fr', 'english', undefined]) {
    assert.equal(displayLanguage('auto', host), 'zh-CN');
  }
  for (const preference of [undefined, null, false, 1, {}, 'EN', 'en-US']) {
    assert.equal(displayLanguage(preference, 'en-US'), 'zh-CN');
  }
});

/** @param {import('node:test').TestContext} t */
function clearDesktopEnvironment(t) {
  const previous = process.env.ANTIGRAVITY_APP_DATA_DIR;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previous;
  });
}

test('v0.6 collaboration prefers the explicit directory, then desktop settings and environment', t => {
  clearDesktopEnvironment(t);
  assert.equal(configuredCollaborationRoot(config({})), undefined);
  const custom = resolve('custom');
  const desktop = resolve('desktop');
  const environment = resolve('environment');
  process.env.ANTIGRAVITY_APP_DATA_DIR = environment;
  assert.equal(configuredCollaborationRoot(config({ collaborationDataDir: ' ', antigravityDataDir: '' })), environment);
  assert.equal(configuredCollaborationRoot(config({ antigravityDataDir: ' ' + desktop + ' ' })), desktop);
  assert.equal(configuredCollaborationRoot(config({
    collaborationDataDir: ' ' + custom + ' ', antigravityDataDir: 'invalid'
  })), custom);
});

test('v0.6 invalid collaboration roots never resolve against the working directory or current drive', t => {
  clearDesktopEnvironment(t);
  const invalid = ['.', 'relative/data', '//server/share'];
  if (process.platform === 'win32') invalid.push('D:folder', '/Users', '\\Users', '\\\\server\\share');
  for (const root of invalid) {
    process.env.ANTIGRAVITY_APP_DATA_DIR = root;
    assert.equal(configuredCollaborationRoot(config({})), '', 'environment ' + root);
  }
  process.env.ANTIGRAVITY_APP_DATA_DIR = resolve('environment');
  for (const root of [...invalid, false, null]) {
    assert.equal(configuredCollaborationRoot(config({ antigravityDataDir: root })), '', 'desktop ' + root);
    assert.equal(configuredCollaborationRoot(config({
      collaborationDataDir: root, antigravityDataDir: resolve('desktop')
    })), '', 'collaboration ' + root);
  }
});
