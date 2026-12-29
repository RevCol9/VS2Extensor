import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { getWebviewHtml } from '../../src/webview.mjs';

/** @param {Parameters<typeof getWebviewHtml>[1]} options @param {string} [savedTab] */
export function open(options, savedTab = 'sessions') {
  const html = getWebviewHtml('nonce', options);
  const source = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(source);
  class Node {
    id = '';
    tagName = '';
    value = '';
    textContent = '';
    hidden = false;
    disabled = false;
    checked = false;
    selected = false;
    selectionStart = 0;
    selectionEnd = 0;
    /** @type {Node | undefined} */ parent;
    /** @returns {boolean} */
    get isConnected() { return this === body || !!this.parent?.isConnected; }
    get firstChild() { return this.childNodes[0]; }
    /** @param {Node} node */
    contains(node) { return this.all().includes(node); }
    /** @param {string} value */
    set innerHTML(value) { throw new Error('HTML sink: ' + value); }
    style = {};
    classList = { add() {}, remove() {} };
    handlers = new Map();
    attrs = new Map();
    dataset = { tab: '', dayRange: '' };
    /** @type {Node[]} */
    childNodes = [];
    /** @returns {Node[]} */
    all() { return [this, ...this.childNodes.flatMap(n => n.all())]; }
    get text() { return this.all().map(n => n.textContent).filter(Boolean).join(' '); }
    /** @param {...Node} children */
    append(...children) {
      for (const child of children) {
        child.parent = this;
        if (this.tagName === 'select' && (!this.childNodes.length || child.selected)) this.value = child.value;
        this.childNodes.push(child);
      }
    }
    remove() {
      if (this.parent) this.parent.childNodes = this.parent.childNodes.filter(node => node !== this);
      this.parent = undefined;
    }
    /** @param {...Node} children */
    replaceChildren(...children) {
      for (const child of this.childNodes) child.parent = undefined;
      this.childNodes = [];
      this.append(...children);
    }
    /** @param {string} key @param {string} value */
    setAttribute(key, value) { this.attrs.set(key, value); }
    /** @param {string} key @param {Function} fn */
    addEventListener(key, fn) { this.handlers.set(key, fn); }
    focus() { document.activeElement = this; }
  }
  const body = new Node();
  const header = html.split('<script')[0];
  for (const [, id] of header.matchAll(/ id="([^"]+)"/g)) {
    const node = new Node();
    node.id = id;
    if (id.startsWith('tab-')) node.dataset.tab = id.slice(4);
    body.append(node);
  }
  for (const [, range] of header.matchAll(/ data-day-range="([^"]+)"/g)) {
    const node = new Node();
    node.id = 'show-' + range;
    node.dataset.dayRange = range;
    body.append(node);
  }
  /** @param {string} id */
  const get = id => body.all().find(n => n.id === id);
  const document = {
    body, activeElement: body, createElement: (/** @type {string} */ tagName) => Object.assign(new Node(), { tagName }),
    createElementNS: () => new Node(), getElementById: get,
    querySelector: () => null,
    querySelectorAll: (/** @type {string} */ key) => key === '.tab-button' ? body.childNodes.filter(n => n.dataset.tab) :
      key === '.scope-button[data-day-range]' ? body.childNodes.filter(n => n.dataset.dayRange) : []
  };
  const listeners = new Map();
  /** @type {Array<{type: string, requestId?: string, payload?: object, expectedStateRevision?: number}>} */
  const messages = [];
  /** @type {object[]} */
  const saved = [];
  new Script(source).runInNewContext({
    document, setTimeout, clearTimeout, crypto,
    window: { addEventListener: listeners.set.bind(listeners), scrollTo() {} },
    acquireVsCodeApi: () => ({
      getState: () => ({ tab: savedTab }), setState(/** @type {object} */ value) { saved.push(structuredClone(value)); },
      postMessage(/** @type {typeof messages[number]} */ msg) { messages.push(structuredClone(msg)); }
    })
  });
  /** @param {object} data */
  const receive = data => listeners.get('message')({ data });
  return { html, header, document, messages, saved, get, receive };
}
