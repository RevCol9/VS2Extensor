// Test-only wrapper. The shipped worker and its message protocol have no fault switches.
const { readFileSync, writeFileSync } = require('node:fs');
const { parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

const config = globalThis.__EXTENSOR_FAULT__;
if (!config || typeof config.stateFile !== 'string') {
  throw new Error('Missing __EXTENSOR_FAULT__.stateFile configuration.');
}

function readState() {
  return JSON.parse(readFileSync(config.stateFile, 'utf8'));
}

function writeState(state) {
  writeFileSync(config.stateFile, JSON.stringify(state));
}

const initialState = readState();
initialState.spawnCount = (initialState.spawnCount || 0) + 1;
writeState(initialState);

const plannedFaults = new Map();
let activeCallId;

function matchRule(request) {
  const state = readState();
  const rules = Array.isArray(state.rules) ? state.rules : [];
  for (const rule of rules) {
    if (rule.consumed) continue;
    if (rule.type && rule.type !== request.type) continue;
    if (rule.operation && rule.operation !== request.operation) continue;
    if (rule.requestId && rule.requestId !== request.requestId) continue;
    if (rule.once !== false) {
      rule.consumed = true;
      writeState(state);
    }
    return {
      action: rule.action,
      stage: rule.stage || 'reply',
      delayMs: rule.delayMs || 0,
      exitCode: rule.exitCode ?? 75
    };
  }
  return undefined;
}

const origOn = parentPort.on.bind(parentPort);
parentPort.on = function (event, listener) {
  if (event !== 'message') return origOn(event, listener);
  return origOn('message', request => {
    if (request && Number.isSafeInteger(request.callId)) {
      const matched = matchRule(request);
      if (matched) plannedFaults.set(request.callId, matched);
      activeCallId = request.callId;
    }
    return listener(request);
  });
};

const origExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  const fault = activeCallId !== undefined ? plannedFaults.get(activeCallId) : undefined;
  if (!fault || sql !== 'COMMIT') return origExec.call(this, sql);
  if (fault.stage === 'before_commit') {
    if (fault.action === 'exit') process.exit(fault.exitCode);
    if (fault.action === 'drop') {
      throw new Error('FAULT_DROP_BEFORE_COMMIT');
    }
  }
  const result = origExec.call(this, sql);
  if (fault.stage === 'after_commit' && fault.action === 'exit') {
    process.exit(fault.exitCode);
  }
  return result;
};

const origPostMessage = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = function (message, ...rest) {
  const callId = message && message.callId;
  const fault = callId !== undefined ? plannedFaults.get(callId) : undefined;
  if (activeCallId === callId) activeCallId = undefined;
  if (!fault) return origPostMessage(message, ...rest);
  plannedFaults.delete(callId);
  if (fault.action === 'exit') {
    process.exit(fault.exitCode);
  }
  if (fault.action === 'drop') {
    return;
  }
  if (fault.action === 'delay') {
    setTimeout(() => {
      try {
        origPostMessage(message, ...rest);
      } catch {
        // Worker may already be terminating.
      }
    }, Math.max(1, fault.delayMs));
    return;
  }
  return origPostMessage(message, ...rest);
};

require('../../dist/collaboration-worker.cjs');
