import * as vscode from 'vscode';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runCodexCompaction } from '../../src/collaboration/adapters/codex-app-server';
import { openPullChannel } from '../../src/collaboration/adapters/context-mcp';
import { pairCodexFile } from '../../src/collaboration/adapters/local-pipe';
import { codexTerminalOptions } from '../../src/collaboration/host/codex-terminal';
import { CollaborationHostController } from '../../src/collaboration/host/controller';
import { CollaborationWorkerClient } from '../../src/collaboration/storage/worker-client';
import type { PrivateProposal } from '../../src/collaboration/domain/proposal';
import type { CollabSessionDetailData } from '../../src/collaboration/host/types';
import { scriptedModel } from './codex-model';

const cwd = join(__dirname, 'workspace');
const home = join(__dirname, 'codex');
const worker = (name: string) => join(process.env.EXTENSOR_TEST_DIST!, name + '.cjs');

function rollout() {
  const id = randomUUID();
  const dir = join(home, 'sessions', '2026', '12', '20');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'rollout-2026-12-20T03-45-00-' + id + '.jsonl');
  const timestamp = '2026-12-20T03:45:00.000Z';
  writeFileSync(file, JSON.stringify({ timestamp, type: 'session_meta', payload: {
    id, timestamp, cwd, originator: 'codex_vscode', cli_version: '0.179.0', source: 'vscode',
    model_provider: 'fixture', base_instructions: { text: 'Synthetic integration test.' }
  } }) + '\n', { flag: 'wx' });
  if (process.env.EXTENSOR_TEST_COMPACT === '1') {
    writeFileSync(file, JSON.stringify({ timestamp, type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic test.' }]
    } }) + '\n', { flag: 'a' });
  }
  return { id, file };
}

function plan(text: string, seq: number) {
  assert.ok(text.includes('DECISION_' + seq) && !text.includes('PRIVATE_'), 'Wrong content or leaked role');
  assert.equal(text.match(/DECISION_\d+/g)?.length, 1);
  const header = JSON.parse(text.split('\n')[0]);
  assert.deepEqual(header.seqs, [seq]);
  assert.equal(typeof header.planId, 'string');
  return header as { planId: string; seqs: number[] };
}

export async function run() {
  assert.equal(relative(home, process.env.CODEX_HOME ?? ''), '');
  const signal = AbortSignal.timeout(135_000);
  const report: Record<string, unknown> = { vscode: vscode.version, node: process.version };
  const terminals: vscode.Terminal[] = [];
  const a = await scriptedModel(signal);
  const b = await scriptedModel(signal);
  const first = rollout(), second = rollout();
  const files = new Map<string, string>();
  const detect = process.env.EXTENSOR_TEST_DECISIONS === '1';
  let stage = 'setup';
  let calls = 0, channels = 0;
  function host() {
    const controller = new CollaborationHostController({
      workerClient: new CollaborationWorkerClient(worker('collaboration-worker')),
      getDataRoot: () => join(__dirname, 'data'),
      getWorkspaceState: () => ({ trusted: vscode.workspace.isTrusted, environmentId: 'local:win32',
        roots: [{ id: 'test', label: 'test', fsPath: cwd, scheme: 'file' }] }),
      async writeClipboard() { throw Error('Unexpected clipboard access'); },
      async codexAvailable() { return true; },
      compactAvailable: () => process.env.EXTENSOR_TEST_COMPACT === '1',
      compactCodex: (_, target) => runCodexCompaction(process.env.EXTENSOR_TEST_CODEX!, home, target),
      async approvePairing({ sessionId, revoke }, cancel) {
        return revoke ? 'revoke' : pairCodexFile(worker('pairing-worker'), cwd, home, files.get(sessionId)!, cancel);
      },
      async openPull(active, binding, cancel, current, closed, owner, prompt) {
        const threadId = binding.nativeSessionId;
        assert.ok(threadId === first.id || threadId === second.id);
        const model = threadId === first.id ? a : b;
        const proposalGrant = await prompt?.approve(detect ? {
          home, localOnly: true, onInvalid() { report.detectionInvalidated = true; }
        } : undefined);
        if (prompt && !proposalGrant) return false;
        channels++;
        return openPullChannel({
          signal: cancel, current, threadId, bindingId: binding.id, owner, proposalGrant,
          onClose() { channels--; closed(); },
          connection: { ...active.connection, mutate(...args) { calls++; return active.connection.mutate(...args); } },
          async launch(env) {
            const options = codexTerminalOptions(process.env.EXTENSOR_TEST_CODEX!, cwd, home,
              worker('context-mcp'), threadId, env);
            assert.ok(Array.isArray(options.shellArgs));
            // Scoped only to the disposable CLI processes. No account, model key or config file.
            const overrides = ['model_provider="fixture"', 'model_providers.fixture={name="fixture",base_url="' +
              model.url + '",wire_api="responses"}', 'sandbox_mode="read-only"', 'check_for_update_on_startup=false',
              'analytics.enabled=false', 'feedback.enabled=false', 'projects={' + JSON.stringify(cwd) +
              '={trust_level="trusted"}}', 'mcp_servers.extensor.default_tools_approval_mode="approve"'];
            options.shellArgs.splice(-2, 0, ...overrides.flatMap(v => ['-c', v]));
            options.shellArgs.push(detect ? '检测框格式最终确定为 xyxy。' :
              proposalGrant ? 'Confirmed: change contract-2 from DECISION_2 to xyxy' : 'Extensor synthetic test');
            // The dual-session fixture drives the CLI through the mock endpoint.
            // Keep keyboard input and terminal switches away from its pending turns.
            const interactive = detect || process.env.EXTENSOR_TEST_COMPACT === '1';
            const terminal = vscode.window.createTerminal({ ...options, hideFromUser: !interactive });
            terminals.push(terminal);
            if (interactive) terminal.show(true);
            return terminal.processId;
          }
        });
      }
    });
    let viewId = randomUUID();
    controller.bindView(viewId);
    async function send<T = unknown>(op: string, payload: object, revision?: number) {
      const result = await controller.handleRawMessage({ type: 'collab.' + op, protocol: 1, viewId,
        requestId: randomUUID(), payload, ...(revision === undefined ? {} : { expectedStateRevision: revision }) });
      if (!result?.ok) throw Error(op + ': ' + result?.error.code);
      return { data: result.data as T, revision: result.stateRevision };
    }
    const session = (sessionId: string) => send<CollabSessionDetailData>('getSession', { sessionId });
    function rotateView() {
      viewId = randomUUID();
      controller.bindView(viewId);
    }
    return { controller, send, session, rotateView, async change(op: string, sessionId: string) {
      await send(op, { sessionId }, (await session(sessionId)).revision);
    } };
  }
  const main = host(), other = host();
  try {
    const { groupId } = (await main.send<{groupId: string}>('createGroup', { name: 'test' })).data;
    async function create(role: string, file: string) {
      const { sessionId } = (await main.send<{sessionId: string}>('createSession',
        { agent: 'Codex', name: 'Same name', role })).data;
      const { membershipId } = (await main.send<{membershipId: string}>('join',
        { sessionId, groupId, topics: ['api'] })).data;
      files.set(sessionId, file);
      await main.change('pairSession', sessionId);
      return { sessionId, membershipId };
    }
    const left = await create('PRIVATE_ALGORITHM', first.file);
    const right = await create('PRIVATE_BACKEND', second.file);
    if (process.env.EXTENSOR_TEST_COMPACT === '1') {
      // Only the synthetic model and native modal choice are substituted. Resume the
      // paired file from disk and follow real notifications through the Host and SQLite.
      stage = 'compact-setup';
      writeFileSync(join(home, 'config.toml'), [
        'model_provider="fixture"', 'model="gpt-5.4"', 'sandbox_mode="read-only"',
        'check_for_update_on_startup=false', '[model_providers.fixture]',
        'name="fixture"', 'base_url="' + a.url + '"', 'wire_api="responses"',
        '[analytics]', 'enabled=false', '[feedback]', 'enabled=false',
        '[projects.' + JSON.stringify(cwd) + ']', 'trust_level="trusted"'
      ].join('\n'), { flag: 'wx' });
      const { sessionId } = left;
      const before = await main.session(sessionId);
      assert.ok(before.data.compactAvailable);
      assert.equal(before.data.contextState.epoch, 0);
      let expectedEpoch = 0;
      for (const outcome of ['success', 'failed', 'success', 'rebound'] as const) {
        stage = 'compact-' + outcome + '-' + a.requests();
        const attempt = main.change('compactCodex', sessionId);
        const firstEvent = await Promise.race([a.next(), attempt.then(() => 'early')]);
        assert.notEqual(firstEvent, 'early');
        if (outcome === 'rebound') await other.change('pairSession', sessionId);
        if (outcome === 'failed') a.rejectRequest();
        else a.finish();
        if (outcome === 'success') {
          await attempt;
          expectedEpoch++;
        } else await assert.rejects(attempt, /compactCodex: OUTCOME_UNKNOWN/);
        const { contextState: state } = (await main.session(sessionId)).data;
        assert.equal(state.epoch, expectedEpoch);
        assert.ok(state.needsRestore && state.lastSavedAtMs && !state.missingCheckpoint);
        assert.equal((await main.session(right.sessionId)).data.contextState.epoch, 0);
      }
      const preview = await main.send<{epoch: number; needsRestore: boolean}>('restorePreview', { sessionId });
      assert.ok(preview.data.needsRestore && preview.data.epoch === 2);
      assert.deepEqual([a.requests(), b.requests(), calls], [4, 0, 0]);
      assert.doesNotMatch(readFileSync(first.file, 'utf8'), /PRIVATE_ALGORITHM|PRIVATE_BACKEND|extensor-context/);
      Object.assign(report, { nativeRequests: a.requests(), epoch: 2, failedIgnored: true, rebindIgnored: true,
        manualRestore: true, passed: true });
      return;
    }
    async function grant(member: typeof left, seq: number) {
      await main.send('publish', { groupId, topic: 'api', subject: 'contract-' + seq,
        title: 'Contract', body: 'DECISION_' + seq, risk: 'critical' });
      const preview = await main.send<{previewId: string}>('preview', {
        groupId, membershipId: member.membershipId, seqs: [seq]
      });
      await main.send('approveContext', { previewId: preview.data.previewId, criticalSeqs: [seq] });
    }
    const inbox = async (target: typeof left) => (await main.session(target.sessionId)).data.inbox!;
    if (detect) {
      stage = 'watch new user decisions';
      await main.send('publish', { groupId, topic: 'api', subject: 'contract-1',
        title: '检测框格式', body: '检测框格式为 xywh', risk: 'normal' });
      await main.send('openProposalPull', left, (await main.session(left.sessionId)).revision);
      await a.next();
      const list = async () => (await main.send<{ proposals: PrivateProposal[] }>(
        'listProposals', left, (await main.session(left.sessionId)).revision)).data.proposals;
      assert.deepEqual(await list(), []);
      a.finish();
      stage = 'completed root turn';
      let saved: PrivateProposal[] = [];
      for (let i = 0; i < 80 && !saved.length; i++) {
        await delay(125);
        saved = await list();
      }
      assert.equal(saved.length, 1);
      assert.deepEqual([saved[0].detected, saved[0].subject, saved[0].before, saved[0].after, saved[0].risk],
        [true, 'contract-1', 'xywh', 'xyxy', 'critical']);
      assert.equal((await inbox(left)).counts.received, 0);
      const base = await main.send<{ revision: { body: string; status: string } }>('getRevision', { groupId, seq: 1 });
      assert.equal(base.data.revision.body, '检测框格式为 xywh');
      assert.equal(base.data.revision.status, 'active');
      assert.equal(a.requests(), 1);
      assert.equal((await main.session(left.sessionId)).data.autoDetect, 'local');
      async function followup(message: string, expected: string[]) {
        stage = message;
        await delay(350);
        terminals[0].sendText(message, false);
        await delay(350);
        terminals[0].sendText('', true);
        await a.next();
        a.finish();
        for (let i = 0; i < 80; i++) {
          await delay(125);
          const current = await list();
          if (current.length === expected.length && current.every((p, j) => p.after === expected[j])) {
            assert.ok(current.every(p => p.operation === 'create'
              ? p.before === undefined && p.baseSeq === null : p.before === 'xywh' && p.baseSeq === saved[0].baseSeq));
            return;
          }
        }
        assert.fail('Expected private review change');
      }
      await followup('Correction: use cxcywh', ['cxcywh']);
      await followup('Cancel my last decision', []);
      await followup('Confirmed: add api.transport = grpc', ['grpc']);
      await followup('Cancel my last decision', []);
      assert.equal(a.requests(), 5);
      assert.equal(a.proposalAdvertised(), false);
      await main.change('stopPull', left.sessionId);
      assert.equal((await list()).length, 0);
      Object.assign(report, { localOnly: true, autoDetected: true, created: true, corrected: true, withdrawn: true,
        requests: a.requests(), passed: true });
      return;
    }
    await grant(right, 1);
    assert.equal(channels, 0);
    stage = 'stop pending launch';
    const revision = (await main.session(left.sessionId)).revision;
    const cancelled = assert.rejects(main.send('openPull', { sessionId: left.sessionId }, revision),
      /openPull: INVALID_STATE/);
    await main.send('stopPull', { sessionId: left.sessionId }, revision);
    await cancelled;
    assert.equal(terminals.length, 0);
    assert.equal(channels, 0);
    report.cancelledBeforeLaunch = true;
    stage = 'terminals';
    await main.send('openProposalPull', left, (await main.session(left.sessionId)).revision);
    await main.change('openPull', right.sessionId);
    await Promise.all([a.next(), b.next()]);
    assert.equal(channels, 2);
    const rightPage = (await main.session(right.sessionId)).data;
    assert.equal(rightPage.pullStatus, 'connected', 'Host and MCP must share a connection owner');
    assert.equal(rightPage.inbox!.counts.received, 0);
    stage = 'B only after sidebar rotation';
    main.rotateView();
    assert.equal(channels, 2);
    stage = 'A empty context after sidebar rotation';
    assert.ok((await a.call('get_context')) === '', 'A must get empty content');
    stage = 'retracting a private change preserves the approved handoff';
    const list = async (member: typeof left) => (await main.send<{ proposals: PrivateProposal[] }>(
      'listProposals', member, (await main.session(member.sessionId)).revision)).data.proposals;
    const ref = (reply: string) => {
      const match = /draftRef: ([a-f0-9]{32})/.exec(reply);
      assert.ok(match, 'Expected a blind draft reference');
      return match[1];
    };
    const candidate = { decision: 'confirmed', title: 'Contract amendment', topic: 'api', subject: 'contract-1',
      risk: 'normal', evidence: 'PRIVATE_DECISION' };
    const pendingRef = ref(await a.call('propose_update',
      { ...candidate, operation: 'update', before: 'DECISION_1', after: 'PRIVATE_NEW_VALUE' }));
    assert.deepEqual((await list(left)).map(item => item.after), ['PRIVATE_NEW_VALUE']);
    assert.deepEqual(await list(right), []);
    assert.equal(await a.call('get_context'), '');
    await a.call('propose_update', { ...candidate, operation: 'retract', draftRef: pendingRef });
    assert.deepEqual(await list(left), []);
    assert.equal(await a.call('get_context'), '');
    report.privateChangeRetracted = true;
    stage = 'B approved context after sidebar rotation';
    const one = plan(await b.call('get_context'), 1);
    assert.equal((await inbox(right)).counts.received, 0);
    stage = 'wrong connection';
    assert.ok(!(await a.call('acknowledge', one)).includes('Acknowledged'));
    assert.equal((await inbox(right)).counts.received, 0);
    stage = 'receipt after sidebar rotation';
    main.rotateView();
    assert.equal(channels, 2);
    assert.ok((await b.call('acknowledge', one)).includes('Acknowledged'));
    assert.equal((await inbox(right)).items[0].evidence, 'agent');
    report.sidebarRotations = 2;
    assert.equal((await inbox(left)).counts.received, 0);
    stage = 'A only';
    await grant(left, 2);
    assert.ok((await b.call('get_context')) === '');
    const two = plan(await a.call('get_context'), 2);
    stage = 'private proposals';
    const proposal = { decision: 'confirmed', title: 'Box coordinates', topic: 'api', subject: 'contract-2',
      sourcePlan: two.planId, before: 'DECISION_2', after: 'xyxy', risk: 'critical', evidence: 'Synthetic decision in the current turn' };
    assert.doesNotMatch(await b.call('propose_update', { ...proposal, subject: 'contract-1' }), /Private review/);
    assert.deepEqual(await list(right), []);
    assert.match(await a.call('propose_update', { ...proposal, sourcePlan: one.planId }), /Private review/);
    assert.deepEqual(await list(left), []);
    for (let i = 0; i < 2; i++) assert.match(await a.call('propose_update', proposal), /Private review/);
    const saved = await list(left);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].baseSeq, 2);
    assert.equal(saved[0].planMatched, true);
    assert.equal(saved[0].after, 'xyxy');
    assert.deepEqual(await list(right), []);
    await main.send('dismissProposal', { ...left, id: saved[0].id }, (await main.session(left.sessionId)).revision);
    assert.match(await a.call('propose_update', proposal), /Private review/);
    assert.deepEqual(await list(left), []);
    const draft = { decision: 'confirmed', operation: 'create', title: 'Transport', topic: 'api',
      subject: 'api.transport', after: 'grpc', risk: 'normal', evidence: 'Synthetic confirmation' };
    const draftRef = ref(await a.call('propose_update', draft));
    const [created] = await list(left);
    assert.equal(created.baseSeq, null);
    assert.equal(created.operation, 'create');
    const edit = { ...draft, operation: 'revise', draftRef, after: 'http' };
    assert.doesNotMatch(await b.call('propose_update', edit), /Private review/);
    const nextRef = ref(await a.call('propose_update', edit));
    assert.notEqual(nextRef, draftRef);
    assert.deepEqual((await list(left)).map(p => p.after), ['http']);
    await main.send('dismissProposal', { ...left, id: created.id }, (await main.session(left.sessionId)).revision);
    await a.call('propose_update', { ...edit, after: 'late' });
    assert.deepEqual((await list(left)).map(p => p.after), ['http']);
    const { after: _value, ...fields } = draft;
    await a.call('propose_update', { ...fields, draftRef: nextRef, operation: 'retract' });
    assert.deepEqual(await list(left), []);
    assert.deepEqual(await list(right), []);
    report.pendingDraftLifecycle = true;
    const original = (await main.send<{ revision: { status: string; body: string } }>(
      'getRevision', { groupId, seq: 2 })).data.revision;
    assert.equal(original.status, 'active');
    assert.equal(original.body, 'DECISION_2');
    assert.equal((await inbox(left)).counts.received, 0);
    report.privateProposals = true;
    stage = 'swap';
    for (const member of [left, right]) await other.change('unpairSession', member.sessionId);
    files.set(left.sessionId, second.file);
    files.set(right.sessionId, first.file);
    for (const member of [left, right]) await other.change('pairSession', member.sessionId);
    await grant(right, 3);
    assert.ok(!(await a.call('acknowledge', two)).includes('Acknowledged'));
    for (const model of [a, b]) assert.ok((await model.call('get_context')) === '');
    assert.equal((await inbox(left)).counts.received, 0);
    assert.equal((await inbox(right)).counts.received, 1);
    // Reading both details rechecks ownership. Neither pre-swap channel may survive.
    assert.equal(channels, 0, 'Reading the replacement bindings should close both old channels');
    report.staleRejected = true;
    stage = 'offline';
    await main.change('stopPull', left.sessionId);
    const beforeOffline = calls;
    const start = performance.now();
    const unavailable = await a.call('get_context');
    assert.ok(!unavailable.includes('DECISION_') && performance.now() - start < 10000);
    report.offlineMs = Math.round(performance.now() - start);
    assert.equal(calls, beforeOffline);
    a.finish();
    b.finish();
    await delay(1000);
    async function retire(terminal: vscode.Terminal) {
      if (terminal.exitStatus) return;
      await new Promise<void>(resolve => {
        const listener = vscode.window.onDidCloseTerminal(closed => {
          if (closed !== terminal) return;
          listener.dispose();
          resolve();
        });
        terminal.dispose();
      });
    }
    stage = 'reconnect A';
    await retire(terminals[0]);
    await other.change('openPull', right.sessionId);
    await a.next();
    const three = plan(await a.call('get_context'), 3);
    assert.ok((await a.call('acknowledge', three)).includes('Acknowledged'));
    assert.equal((await inbox(right)).counts.received, 2);
    assert.equal((await inbox(left)).counts.received, 0);
    report.newConnection = true;
    a.finish();
    stage = 'reconnect B';
    await retire(terminals[1]);
    await main.change('openPull', left.sessionId);
    await b.next();
    assert.equal(await b.call('get_context'), '');
    b.finish();
    await delay(1000);
    stage = 'idle';
    assert.equal(channels, 2);
    const before = [calls, a.requests(), b.requests()];
    await delay(60000);
    assert.deepEqual([calls, a.requests(), b.requests()], before);
    assert.equal(channels, 2);
    report.idleSeconds = 60;
    report.idleCalls = 0;
    stage = 'teardown';
    await other.change('stopPull', right.sessionId);
    assert.equal(channels, 1);
    terminals.at(-1)!.dispose();
    for (let i = 0; i < 100 && channels; i++) await delay(100);
    assert.equal(channels, 0);
    report.terminalClose = true;
    report.passed = true;
  } catch (error) {
    report.failedStage = stage;
    if (detect) {
      const events = readFileSync(first.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      report.events = events.map(row => row.type === 'event_msg' ? row.payload?.type : row.type);
      report.trigger = events.find(row => row.payload?.type === 'task_started')?.payload?.turn_attribution?.turn_trigger;
    }
    report.terminalCount = terminals.length;
    report.exitCodes = terminals.map(terminal => terminal.exitStatus?.code);
    report.modelRequests = [a.requests(), b.requests()];
    report.error = error instanceof Error ? error.message.slice(0, 150) : 'unknown';
    throw error;
  } finally {
    await Promise.all([main.controller.dispose(), other.controller.dispose()]);
    a.close();
    b.close();
    for (const terminal of terminals) terminal.dispose();
    writeFileSync(join(__dirname, 'report.json'), JSON.stringify({ ...report, channels, calls }));
  }
}
