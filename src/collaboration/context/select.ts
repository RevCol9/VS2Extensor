import { authorizeAccess, requiresApproval } from '../domain/access';
import type { AccessPurpose } from '../domain/types';
import type {
  ContextOmission,
  ContextPlanInput,
  ContextProvenance,
  ContextRevisionCandidate,
  ContextSelectionResult,
  InvalidationWarning,
  OrderedContextResult,
  SelectedRevisionItem
} from './types';

function accessPurposeFor(purpose: ContextPlanInput['purpose'], isRestore: boolean): AccessPurpose {
  if (purpose === 'restore' && isRestore) return 'restore';
  return 'target-context';
}

function canReadRevision(
  input: ContextPlanInput,
  rev: ContextRevisionCandidate,
  checkPurpose: AccessPurpose
): { allowed: boolean; code?: string } {
  if (rev.evidenceValid === false) {
    return { allowed: false, code: 'EVIDENCE_INVALID' };
  }
  const decision = authorizeAccess({
    trusted: input.target.trusted,
    projectMatches: input.target.projectMatches,
    groupMatches: input.target.groupMatches,
    bindingMatches: input.target.bindingMatches,
    actor: 'member',
    purpose: checkPurpose,
    scope: 'shared',
    membershipActive: input.target.membershipActive,
    subscribed: rev.subscribed,
    mode: input.target.mode,
    permissions: input.target.permissions,
    revisionStatus: rev.status,
    risk: rev.risk,
    approval: rev.approval,
    isAuthor: rev.isAuthor,
    wasReceived: rev.wasReceived
  });
  return decision.allowed ? { allowed: true } : { allowed: false, code: decision.code };
}

/**
 * M05-01: Classifies candidate revisions into A (authorized active), K (known received ∪ authored),
 * R (restore subset), and N (deliverable new subset) on a single snapshot without side effects.
 * Authorizes BEFORE exposing any body and ensures blocked pending updates never leak titles.
 */
export function classifyContextCandidates(input: ContextPlanInput): ContextSelectionResult {
  const authorizedSeqs: number[] = [];
  const knownReceivedSeqs: number[] = [];
  const knownAuthoredSeqs: number[] = [];
  const restoreSeqs: number[] = [];
  const newSeqs: number[] = [];
  const warnings: InvalidationWarning[] = [];
  const omissions: ContextOmission[] = [];

  const authorizedBySeq = new Map<number, ContextRevisionCandidate>();
  const restoreSet = new Set<number>();
  const newSet = new Set<number>();

  const taskReqSet = input.taskRequiredSeqs ? new Set(input.taskRequiredSeqs) : undefined;
  const allowedNewSet = new Set(input.allowedNewSeqs ?? []);

  // Index subjects to detect replaced-old + pending-new coexistence (M05-01.2 / U07).
  const bySubject = new Map<string, ContextRevisionCandidate[]>();
  for (const rev of input.revisions) {
    const list = bySubject.get(rev.subject) ?? [];
    list.push(rev);
    bySubject.set(rev.subject, list);
  }

  // Separate known received vs known authored (M05-01.1: never conflate author activity with receipts).
  for (const rev of input.revisions) {
    if (rev.wasReceived) knownReceivedSeqs.push(rev.seq);
    if (rev.isAuthor) knownAuthoredSeqs.push(rev.seq);
  }

  // Detect superseded/withdrawn previously known subjects without leaking blocked pending titles.
  const warnedSubjects = new Set<string>();
  for (const [subject, group] of bySubject) {
    const knownInactive = group.filter(r =>
      (r.wasReceived || r.isAuthor) && (r.status === 'replaced' || r.status === 'withdrawn')
    );
    if (knownInactive.length === 0) continue;

    const latestOld = knownInactive.reduce((acc, r) => (r.seq > acc.seq ? r : acc));
    const activeHead = group.find(r => r.status === 'active' || r.status === 'review');

    if (!activeHead) {
      if (!warnedSubjects.has(subject)) {
        warnedSubjects.add(subject);
        warnings.push({
          kind: 'subject_withdrawn',
          subject,
          oldSeq: latestOld.seq,
          message: `约定 ${subject}（原 v${latestOld.seq}）已撤回或失效，原正文不再纳入恢复，请先核实当前状态。`
        });
      }
      continue;
    }

    const headCheck = canReadRevision(
      input,
      activeHead,
      accessPurposeFor(input.purpose, activeHead.wasReceived || activeHead.isAuthor)
    );
    if (!headCheck.allowed) {
      warnedSubjects.add(subject);
      // M05-01.2: NEVER include activeHead.title or body in this warning!
      warnings.push({
        kind: 'subject_pending_update',
        subject,
        oldSeq: latestOld.seq,
        message: `约定 ${subject}（原 v${latestOld.seq}）已有待确认更新，旧版已失效且新版未获授权，双方正文均已排除。`
      });
    }
  }

  for (const rev of input.revisions) {
    const isKnown = rev.wasReceived || rev.isAuthor;

    if (rev.status !== 'active') {
      if (isKnown || taskReqSet?.has(rev.seq) || allowedNewSet.has(rev.seq)) {
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          subject: rev.subject,
          reason: 'SUPERSEDED_OR_WITHDRAWN',
          message: `v${rev.seq}（${rev.subject}）已失效或撤回，不纳入正文。`
        });
      }
      continue;
    }

    if (rev.evidenceValid === false) {
      omissions.push({
        kind: 'revision',
        ref: `v${rev.seq}`,
        seq: rev.seq,
        subject: rev.subject,
        reason: 'EVIDENCE_INVALID',
        message: `v${rev.seq}（${rev.subject}）关联证据已失效，已排除。`
      });
      continue;
    }

    // Check restore eligibility (R = A ∩ K ∩ taskRequiredRefs)
    if (isKnown) {
      const restoreCheck = canReadRevision(input, rev, accessPurposeFor(input.purpose, true));
      if (restoreCheck.allowed) {
        if (!authorizedBySeq.has(rev.seq)) {
          authorizedBySeq.set(rev.seq, rev);
          authorizedSeqs.push(rev.seq);
        }
        if (!taskReqSet || taskReqSet.has(rev.seq)) {
          restoreSet.add(rev.seq);
          restoreSeqs.push(rev.seq);
        }
      } else {
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          subject: rev.subject,
          reason: input.target.mode === 'paused' ? 'PAUSED' : 'NOT_AUTHORIZED',
          message: `v${rev.seq}（${rev.subject}）当前无有效恢复授权。`
        });
      }
    }

    // Check independent new deliverable eligibility (N = A ∩ allowedNewSeqs - K)
    if (allowedNewSet.has(rev.seq) && !isKnown) {
      if (input.target.mode === 'paused') {
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          subject: rev.subject,
          reason: 'PAUSED',
          message: `目标会话已暂停接收，新修订（${rev.subject}）未纳入。`
        });
        continue;
      }
      const newCheck = canReadRevision(input, rev, 'target-context');
      if (newCheck.allowed) {
        if (!authorizedBySeq.has(rev.seq)) {
          authorizedBySeq.set(rev.seq, rev);
          authorizedSeqs.push(rev.seq);
        }
        newSet.add(rev.seq);
        newSeqs.push(rev.seq);
      } else {
        const needsApp = requiresApproval(input.target.mode, rev.risk) && rev.approval !== 'approved';
        // Never leak title of an unapproved or unauthorized revision.
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          subject: rev.subject,
          reason: needsApp ? 'APPROVAL_REQUIRED' : 'NOT_AUTHORIZED',
          message: needsApp
            ? `主题 ${rev.subject} 有待确认更新，需单独批准后方可纳入。`
            : `主题 ${rev.subject} 当前未获授权，已排除。`
        });
      }
    } else if (!isKnown && taskReqSet?.has(rev.seq) && !allowedNewSet.has(rev.seq)) {
      const needsApp = requiresApproval(input.target.mode, rev.risk) && rev.approval !== 'approved';
      omissions.push({
        kind: 'revision',
        ref: `v${rev.seq}`,
        seq: rev.seq,
        subject: rev.subject,
        reason: needsApp ? 'APPROVAL_REQUIRED' : 'NOT_AUTHORIZED',
        message: `任务前置引用（${rev.subject}）尚未获准纳入。`
      });
    }
  }

  // Also check if any revision hit by both restoreSet & allowedNewSet (e.g., caller explicitly passed a known seq in allowedNewSeqs).
  // Per M05-02.2: deduplicate into one entry while preserving provenance ['restore', 'new'] when explicitly requested in both.
  const selected: SelectedRevisionItem[] = [];
  const orderedSeqs = [...new Set([...restoreSeqs, ...newSeqs])].sort((a, b) => a - b);
  for (const seq of orderedSeqs) {
    const rev = authorizedBySeq.get(seq);
    if (!rev) continue;
    const provenance: ContextProvenance[] = [];
    if (restoreSet.has(seq)) provenance.push('restore');
    if (newSet.has(seq) || (restoreSet.has(seq) && allowedNewSet.has(seq))) provenance.push('new');
    selected.push({ revision: rev, provenance });
  }

  return {
    authorizedSeqs: authorizedSeqs.sort((a, b) => a - b),
    knownReceivedSeqs: knownReceivedSeqs.sort((a, b) => a - b),
    knownAuthoredSeqs: knownAuthoredSeqs.sort((a, b) => a - b),
    restoreSeqs: restoreSeqs.sort((a, b) => a - b),
    newSeqs: newSeqs.sort((a, b) => a - b),
    selected,
    warnings,
    omissions
  };
}

/**
 * M05-02: Resolves direct prerequisite dependencies for selected revisions,
 * blocks dependents whose prerequisites are missing/unapproved/cyclic without leaking
 * unauthorized prerequisite titles, and outputs deterministic topological order
 * (prerequisites before dependents, independent tasks unaffected).
 */
export function orderContextWithDependencies(
  input: ContextPlanInput,
  selection: ContextSelectionResult
): OrderedContextResult {
  const bySeq = new Map<number, SelectedRevisionItem>();
  for (const item of selection.selected) {
    bySeq.set(item.revision.seq, item);
  }
  const allRevBySeq = new Map<number, ContextRevisionCandidate>();
  for (const rev of input.revisions) {
    allRevBySeq.set(rev.seq, rev);
  }

  const prereqsFor = (seq: number): number[] => {
    const set = new Set<number>();
    const rev = allRevBySeq.get(seq);
    if (rev?.requiresSeqs) {
      for (const req of rev.requiresSeqs) set.add(req);
    }
    const extra = input.directPrerequisites?.[seq];
    if (extra) {
      for (const req of extra) set.add(req);
    }
    return [...set].sort((a, b) => a - b);
  };

  const blocked = new Map<number, { reason: 'MISSING_PREREQUISITE' | 'DEPENDENCY_CYCLE'; detail: string }>();
  const visited = new Map<number, 'visiting' | 'done'>();
  const ordered: SelectedRevisionItem[] = [];

  const visit = (seq: number): boolean => {
    if (blocked.has(seq)) return false;
    const state = visited.get(seq);
    if (state === 'done') return true;
    if (state === 'visiting') {
      blocked.set(seq, {
        reason: 'DEPENDENCY_CYCLE',
        detail: `v${seq} 存在循环前置依赖，已阻塞以避免不一致结论。`
      });
      return false;
    }

    const item = bySeq.get(seq);
    if (!item) return false;

    visited.set(seq, 'visiting');
    for (const prereqSeq of prereqsFor(seq)) {
      if (!bySeq.has(prereqSeq)) {
        // Prerequisite is missing, unapproved, withdrawn, or outside authorized scope.
        // Never leak unauthorized prerequisite title!
        const rawPrereq = allRevBySeq.get(prereqSeq);
        const subjectHint = rawPrereq?.subject ? `（${rawPrereq.subject}）` : '';
        blocked.set(seq, {
          reason: 'MISSING_PREREQUISITE',
          detail: `v${seq} 依赖的必要前置 v${prereqSeq}${subjectHint} 未获准或已失效，已暂缓输出依赖结论。`
        });
        visited.delete(seq);
        return false;
      }
      if (!visit(prereqSeq)) {
        const prereqBlock = blocked.get(prereqSeq);
        blocked.set(seq, {
          reason: prereqBlock?.reason ?? 'MISSING_PREREQUISITE',
          detail: `v${seq} 依赖的前置 v${prereqSeq} 已被阻塞，已级联暂缓。`
        });
        visited.delete(seq);
        return false;
      }
    }

    visited.set(seq, 'done');
    ordered.push(item);
    return true;
  };

  // Deterministic traversal order: ascending seq.
  for (const item of selection.selected) {
    visit(item.revision.seq);
  }

  const warnings: InvalidationWarning[] = [...selection.warnings];
  const omissions: ContextOmission[] = [...selection.omissions];
  const blockedSeqs = [...blocked.keys()].sort((a, b) => a - b);

  for (const seq of blockedSeqs) {
    const info = blocked.get(seq)!;
    const item = bySeq.get(seq);
    warnings.push({
      kind: 'prerequisite_blocked',
      blockedSeq: seq,
      ...(item ? { subject: item.revision.subject } : {}),
      message: info.detail
    });
    omissions.push({
      kind: 'revision',
      ref: `v${seq}`,
      seq,
      ...(item ? { subject: item.revision.subject } : {}),
      reason: info.reason,
      message: info.detail
    });
  }

  return { ordered, blockedSeqs, warnings, omissions };
}
