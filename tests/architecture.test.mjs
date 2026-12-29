import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';

const vscodeAdapters = new Set([
  'collaboration/host/history-dialog.ts',
  'extension.ts', 'collaboration/host/pairing-dialog.ts', 'collaboration/host/pull-terminal.ts',
  'collaboration/host/codex-terminal.ts', 'collaboration/host/claude-terminal.ts'
]);

/** @param {Map<string, string>} sources */
function violations(sources) {
  const issues = /** @type {string[]} */ ([]);
  const graph = /** @type {Map<string, string[]>} */ (new Map());
  for (const [file, text] of sources) {
    const edges = /** @type {string[]} */ ([]);
    graph.set(file, edges);
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    /** @param {ts.Node} node */
    function visit(node) {
      let specifier;
      let typeOnly = false;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        specifier = node.moduleSpecifier;
        typeOnly = ts.isImportDeclaration(node) ? !!node.importClause?.isTypeOnly : node.isTypeOnly;
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        specifier = node.arguments[0];
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        specifier = node.argument.literal;
        typeOnly = true;
      }
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const name = specifier.text;
        if (name === 'vscode' && !vscodeAdapters.has(file)) issues.push('vscode: ' + file);
        if (name.startsWith('.')) {
          const base = posix.join(posix.dirname(file), name);
          const target = [base, base + '.ts', base + '/index.ts'].find(path => sources.has(path));
          if (file.startsWith('collaboration/domain/') && /^collaboration\/(host|storage)\//.test(base)) {
            issues.push('domain: ' + file + ' -> ' + base);
          }
          if (target && !typeOnly) edges.push(target);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  const done = new Set();
  const path = /** @type {string[]} */ ([]);
  function walk(/** @type {string} */ file) {
    if (path.includes(file)) {
      issues.push('cycle: ' + [...path.slice(path.indexOf(file)), file].join(' -> '));
      return;
    }
    if (done.has(file)) return;
    path.push(file);
    for (const target of graph.get(file) ?? []) walk(target);
    path.pop();
    done.add(file);
  }
  for (const file of graph.keys()) walk(file);
  return issues;
}

test('F10 domain dependencies, VS Code adapters and runtime dependency cycles stay isolated', () => {
  const sources = new Map();
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (/\.(ts|mjs)$/.test(file)) sources.set(file.replaceAll('\\', '/'), readFileSync('src/' + file, 'utf8'));
  }
  assert.ok(sources.has('collaboration/domain/index.ts'));
  assert.deepEqual(violations(sources), []);
});

test('F10 architecture rules detect synthetic violations and ignore type-only cycles', () => {
  const errors = violations(new Map([
    ['collaboration/domain/a.ts', "import type { T } from '../host/t'; export * from '../storage/b'"],
    ['collaboration/storage/b.ts', "import('vscode'); import '../domain/a'"],
    ['collaboration/host/unlisted.ts', "import * as vscode from 'vscode'"],
    ['a.ts', "import type { B } from './b'"], ['b.ts', "import './a'"]
  ]));
  assert.deepEqual(errors.map(error => error.split(':')[0]), ['domain', 'domain', 'vscode', 'vscode', 'cycle']);
});
