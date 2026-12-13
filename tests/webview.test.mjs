import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { getWebviewHtml } from '../src/webview.mjs';

test('generates a webview with a syntactically valid inline client', () => {
  const html = getWebviewHtml('testNonce');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];

  assert.equal(scripts.length, 1);
  for (const [, source] of scripts) {
    assert.doesNotThrow(
      () => new Script(source, { filename: 'generated-webview.js' })
    );
  }
});

test('keeps the webview content security policy restrictive', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /default-src 'none'/);
  assert.match(html, /style-src 'unsafe-inline'/);
  assert.match(html, /script-src 'nonce-testNonce'/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /\binnerHTML\b/);
});

test('renders untrusted values through text content and exposes retry', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /node\.textContent = text/);
  assert.match(html, /function renderUnavailable/);
  assert.match(html, /Retry/);
  assert.match(html, /vscode\.postMessage\(\{ type: 'ready' \}\)/);
});
