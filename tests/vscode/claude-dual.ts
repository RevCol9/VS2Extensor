import * as vscode from 'vscode';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pairClaudeFile } from '../../src/collaboration/adapters/claude-file';
import { claudeAvailable, claudeTerminalOptions, verifiedClaude } from '../../src/collaboration/host/claude-terminal';
import { CollaborationHostController } from '../../src/collaboration/host/controller';
import { openPullTerminal } from '../../src/collaboration/host/pull-terminal';
import type { PrivateProposal } from '../../src/collaboration/domain/proposal';
import type { CollabSessionDetailData } from '../../src/collaboration/host/types';
import { CollaborationWorkerClient } from '../../src/collaboration/storage/worker-client';
import { modelName, scriptedClaude, tools } from './claude-model';

const cwd = join(__dirname, 'workspace');
const home = join(__dirname, 'claude');
const file = process.env.EXTENSOR_TEST_CLAUDE!;
const worker = (name: string) => join(process.env.EXTENSOR_TEST_DIST!, name + '.cjs');
const flags = ['-p', '--restricted', '--disable-slash-commands', '--no-chrome',
  '--model', modelName, '--permission-mode', 'dontAsk', '--system-prompt', 'Synthetic test.'];

function plan(text: string, seqs: number[]) {
  assert.doesNotMatch(text, /PRIVATE_/);
  assert.ok(seqs.every(seq => text.includes('MARKER_' + seq)), 'Missing approved delivery (' + text.length + ' characters)');
  const { planId, seqs: delivered } = JSON.parse(text.split('\n')[0]);
  assert.equal(typeof planId, 'string');
  assert.deepEqual(delivered, seqs);
  return { planId, seqs };
}

export async function run() {
  const report: Record<string, unknown> = { vscode: vscode.version, node: process.version };
  let stage = 'setup';
  const a = await scriptedClaude(), b = await scriptedClaude();
  const propose = 'mcp__extensor__propose_update';
  const files = new Map<string, string>();
  const clients = new Map<string, typeof a>();
  const controller = new CollaborationHostController({
    workerClient: new CollaborationWorkerClient(worker('collaboration-worker')),
    getDataRoot: () => join(__dirname, 'data'),
    getWorkspaceState: () => ({ trusted: vscode.workspace.isTrusted, environmentId: 'local:win32',
      roots: [{ id: 'test', label: 'test', fsPath: cwd, scheme: 'file' }] }),
    async writeClipboard() { throw Error('Unexpected clipboard access'); },
    claudeAvailable,
    async approvePairing({ adapterId, sessionId, revoke }, cancel) {
      assert.equal(adapterId, 'claude-code');
      return revoke ? 'revoke' : pairClaudeFile(cwd, home, files.get(sessionId)!, cancel);
    },
    async openClaudePull(active, binding, cancel, current, closed, owner, prompt) {
      const { nativeSessionId: id } = binding;
      const permission = await prompt?.approve();
      if (prompt && !permission) return false;
      const allowed = permission ? [...tools, propose] : tools;
      return openPullTerminal(active, binding, cancel, current, closed, owner, env => {
        const launch = claudeTerminalOptions(file, cwd, home, worker('context-mcp'), id,
          { ...env, ...clients.get(id)!.env }, !!permission);
        assert.ok(Array.isArray(launch.shellArgs));
        launch.shellArgs.push(...flags, '--tools', 'Agent', '--allowedTools', ...allowed,
          '--agents', JSON.stringify({ probe: { description: 'Test child', prompt: 'Test.', tools: allowed } }), 'resume');
        return launch;
      }, permission);
    }
  });
  const viewId = randomUUID();
  controller.bindView(viewId);
  async function send<T = unknown>(op: string, payload: object, revision?: number) {
    const reply = await controller.handleRawMessage({ type: 'collab.' + op, protocol: 1, viewId,
      requestId: randomUUID(), payload, ...(revision === undefined ? {} : { expectedStateRevision: revision }) });
    if (!reply?.ok) throw Error(op + ': ' + reply?.error.code);
    return { data: reply.data as T, version: reply.stateRevision };
  }
  const detail = (sessionId: string) => send<CollabSessionDetailData>('getSession', { sessionId });
  async function change(op: string, sessionId: string) {
    await send(op, { sessionId }, (await detail(sessionId)).version);
  }
  try {
    assert.equal(relative(home, process.env.CLAUDE_CONFIG_DIR ?? ''), '');
    assert.ok(await claudeAvailable(), 'Expected trusted user-level Claude CLI setting');
    assert.ok(await verifiedClaude(file, AbortSignal.timeout(15_000)));
    const { groupId } = (await send<{groupId: string}>('createGroup', { name: 'test' })).data;
    async function create(client: typeof a) {
      const id = randomUUID();
      const cli = spawn(file, [...flags, '--strict-mcp-config', '--session-id', id, 'seed'],
        { cwd, env: { ...process.env, ...client.env }, windowsHide: true, stdio: 'ignore', timeout: 25000 });
      const exit = once(cli, 'close');
      await client.next();
      client.finish();
      assert.equal((await exit)[0], 0);
      const projects = join(home, 'projects');
      const log = readdirSync(projects, { recursive: true, encoding: 'utf8' }).find(n => n.endsWith(id + '.jsonl'));
      assert.ok(log);
      clients.set(id, client);
      const { sessionId } = (await send<{sessionId: string}>('createSession',
        { agent: 'Claude Code', name: 'Same', role: 'PRIVATE_' + clients.size })).data;
      files.set(sessionId, join(projects, log));
      const { membershipId } = (await send<{membershipId: string}>('join',
        { sessionId, groupId, topics: ['api'] })).data;
      await change('pairSession', sessionId);
      const paired = (await detail(sessionId)).data;
      assert.ok(paired.pullAvailable && paired.bindingSuffix === id.slice(-8) && !paired.compactAvailable);
      return { sessionId, membershipId };
    }
    stage = 'pair real roots';
    const left = await create(a), right = await create(b);
    async function grant(member: typeof left, seqs: number[]) {
      for (const seq of seqs) {
        await send('publish', { groupId, topic: 'api', subject: 'contract-' + seq,
          title: 'Contract', body: 'MARKER_' + seq, risk: 'critical' });
      }
      const { previewId } = (await send<{previewId: string}>('preview',
        { groupId, membershipId: member.membershipId, seqs })).data;
      await send('approveContext', { previewId, criticalSeqs: seqs });
    }
    const received = async (member: typeof left) =>
      (await detail(member.sessionId)).data.inbox!.counts.received;
    stage = 'grant';
    await grant(left, [1, 2]);
    await grant(right, [3]);
    stage = 'open A';
    await send('openProposalPull', left, (await detail(left.sessionId)).version);
    await a.next();
    stage = 'open B';
    await change('openPull', right.sessionId);
    await b.next();
    assert.equal((await detail(left.sessionId)).data.pullStatus, 'connected');
    assert.ok(a.hasTool(propose) && !b.hasTool(propose));
    const [get, ack] = tools;
    stage = 'deny child read';
    assert.doesNotMatch(await a.child(get), /MARKER_|planId/);
    stage = 'root A';
    const one = plan(await a.call(get, { tokens: 2048 }), [1, 2]);
    stage = 'root B';
    const three = plan(await b.call(get), [3]);
    assert.doesNotMatch(await b.call(ack, one), /Acknowledged/);
    stage = 'deny child receipt';
    assert.doesNotMatch(await a.child(ack, one), /Acknowledged/);
    assert.equal(await received(left), 0);
    stage = 'partial receipt';
    assert.match(await a.call(ack, { planId: one.planId, seqs: [1] }), /Acknowledged/);
    assert.match(await b.call(ack, three), /Acknowledged/);
    assert.equal(await received(left), 1);
    assert.equal(await received(right), 1);
    stage = 'private proposals';
    const proposal = { decision: 'confirmed', title: 'Box format', topic: 'api', subject: 'contract-1',
      sourcePlan: one.planId, before: 'MARKER_1', after: 'xyxy', risk: 'critical', evidence: 'Synthetic confirmation at turn 7' };
    const list = async (member: typeof left) => (await send<{ proposals: PrivateProposal[] }>(
      'listProposals', member, (await detail(member.sessionId)).version)).data.proposals;
    await a.child(propose, { ...proposal, after: 'child' });
    assert.deepEqual(await list(left), []);
    await a.call(propose, proposal);
    await a.call(propose, proposal);
    const saved = await list(left);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].baseSeq, 1);
    assert.equal(saved[0].planMatched, true);
    assert.equal(saved[0].after, 'xyxy');
    assert.deepEqual(await list(right), []);
    await send('dismissProposal', { ...left, id: saved[0].id }, (await detail(left.sessionId)).version);
    await a.call(propose, proposal);
    assert.deepEqual(await list(left), []);
    stage = 'private draft revision';
    const draft = { decision: 'confirmed', title: 'Page size', topic: 'api', subject: 'api.page_size',
      risk: 'normal', evidence: 'Synthetic root decision' };
    const firstRef = /draftRef: ([a-f0-9]{32})/.exec(await a.call(propose, { ...draft, operation: 'create', after: '20' }));
    assert.ok(firstRef);
    const edit = { ...draft, operation: 'revise', draftRef: firstRef[1], after: '50' };
    await a.child(propose, edit);
    assert.deepEqual((await list(left)).map(item => item.after), ['20']);
    const editedRef = /draftRef: ([a-f0-9]{32})/.exec(await a.call(propose, edit));
    assert.ok(editedRef);
    assert.deepEqual((await list(left)).map(item => item.after), ['50']);
    await a.call(propose, { ...draft, operation: 'retract', draftRef: editedRef[1] });
    assert.deepEqual(await list(left), []);
    assert.deepEqual(await list(right), []);
    assert.equal(await received(left), 1);
    const original = (await send<{revision: { status: string; body: string }}>('getRevision', { groupId, seq: 1 })).data.revision;
    assert.equal(original.status, 'active');
    assert.equal(original.body, 'MARKER_1');
    stage = 'revoke and unpair';
    await send('revokeApproval', { groupId, membershipId: left.membershipId, seq: 2 },
      (await detail(left.sessionId)).version);
    assert.doesNotMatch(await a.call(ack, { planId: one.planId, seqs: [2] }), /Acknowledged/);
    await grant(left, [4]);
    await send('revokeApproval', { groupId, membershipId: left.membershipId, seq: 4 },
      (await detail(left.sessionId)).version);
    assert.doesNotMatch(await a.call(get), /MARKER_|planId/);
    await grant(left, [5]);
    plan(await a.call(get), [5]);
    await grant(right, [6]);
    await change('unpairSession', right.sessionId);
    assert.doesNotMatch(await b.call(get), /MARKER_|planId/);
    assert.equal(await received(left), 1);
    await change('stopPull', left.sessionId);
    a.finish();
    b.finish();
    Object.assign(report, { roots: 2, childCallsDenied: 4, pendingDraftLifecycle: true, partialReceipt: true, privateProposals: true,
      wrongOwnerDenied: true, revokedReceiptDenied: true, revokedReadDenied: true, unboundReadDenied: true, passed: true });
  } catch (error) {
    report.failedStage = stage;
    report.terminals = vscode.window.terminals.length;
    report.error = error instanceof Error ? error.message.slice(0, 110) : 'unknown';
    throw error;
  } finally {
    await controller.dispose();
    a.close();
    b.close();
    writeFileSync(join(__dirname, 'report.json'), JSON.stringify({ ...report, requests: [a.requests(), b.requests()] }));
  }
}
