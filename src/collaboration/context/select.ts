import { authorizeAccess, requiresApproval } from '../domain/access';
import { contextLabels } from './language';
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

function canReadRevision(
  input: ContextPlanInput,
  rev: ContextRevisionCandidate,
  isKnown: boolean
): boolean {
  return authorizeAccess({
    trusted: input.target.trusted,
    projectMatches: input.target.projectMatches,
    groupMatches: input.target.groupMatches,
    bindingMatches: input.target.bindingMatches,
    actor: 'member',
    purpose: input.purpose === 'restore' && isKnown ? 'restore' : 'target-context',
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
  }).allowed;
}

// Use only the known subject and old sequence, never the replacement's title or body.
export function missingReplacement(
  subject: string, oldSeq: number, action: string, language?: ContextPlanInput['language']
): InvalidationWarning {
  return {
    kind: 'subject_pending_update',
    subject,
    oldSeq,
    message: language === 'en'
      ? `Agreement ${subject} (v${oldSeq}) is outdated. The new version is missing from this context. ${action}`
      : `约定 ${subject}（原 v${oldSeq}）旧版已失效，新版未纳入正文。${action}`
  };
}

function replacementAction(
  input: ContextPlanInput,
  head: ContextRevisionCandidate | undefined,
  readable: boolean
): string {
  const labels = contextLabels(input.language);
  if (input.purpose === 'handoff') return labels.verifySource;
  if (!head || !head.subscribed) return labels.verifySubscription;
  if (input.target.mode === 'paused') return labels.resume;
  if (head.status === 'review') return labels.review;
  if (head.evidenceValid === false) return labels.evidence;
  if (!readable) {
    return requiresApproval(input.target.mode, head.risk) && head.approval !== 'approved'
      ? labels.verifyReceipt : labels.verifyAccess;
  }
  return head.wasReceived || head.isAuthor ? labels.verifyScope : labels.sendUpdate;
}

/**
 * M05-01: Classifies candidate revisions into A (authorized active), K (known received ∪ authored),
 * R (restore subset), and N (deliverable new subset) on a single snapshot without side effects.
 * Authorizes BEFORE exposing any body and ensures blocked pending updates never leak titles.
 */
export function classifyContextCandidates(input: ContextPlanInput): ContextSelectionResult {
  const english = input.language === 'en';
  const knownReceivedSeqs: number[] = [];
  const knownAuthoredSeqs: number[] = [];
  const warnings: InvalidationWarning[] = [];
  const omissions: ContextOmission[] = [];

  const authorizedBySeq = new Map<number, ContextRevisionCandidate>();
  const restoreSet = new Set<number>();
  const newSet = new Set<number>();

  const taskReqSet = input.taskRequiredSeqs ? new Set(input.taskRequiredSeqs) : undefined;
  const allowedNewSet = new Set(input.allowedNewSeqs ?? []);

  const knownInactive = new Map<string, ContextRevisionCandidate>();
  const heads = new Map<string, ContextRevisionCandidate>();
  let cleared = false;
  for (const rev of input.revisions) {
    const isKnown = rev.wasReceived || rev.isAuthor;
    if (rev.wasReceived) knownReceivedSeqs.push(rev.seq);
    if (rev.isAuthor) knownAuthoredSeqs.push(rev.seq);
    // Cleared revisions have no public subject. Never reproduce internal deletion markers.
    if (rev.status === 'withdrawn' && !rev.subject) {
      if (isKnown) cleared = true;
      continue;
    }
    if (rev.status === 'active' || rev.status === 'review') {
      heads.set(rev.subject, rev);
    } else if (isKnown && rev.seq > (knownInactive.get(rev.subject)?.seq ?? 0)) {
      knownInactive.set(rev.subject, rev);
    }

    if (rev.status !== 'active') {
      if (isKnown || taskReqSet?.has(rev.seq) || allowedNewSet.has(rev.seq)) {
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          subject: rev.subject,
          reason: 'SUPERSEDED_OR_WITHDRAWN',
          message: english
            ? `v${rev.seq} (${rev.subject}) was omitted because it is outdated or withdrawn.`
            : `v${rev.seq}（${rev.subject}）已失效或撤回，不纳入正文。`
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
        message: english
          ? `v${rev.seq} (${rev.subject}) was omitted because its evidence is no longer valid.`
          : `v${rev.seq}（${rev.subject}）关联证据已失效，已排除。`
      });
      continue;
    }

    // Read permission alone never selects an unreceived update for restore.
    const readable = canReadRevision(input, rev, isKnown);
    if (readable) authorizedBySeq.set(rev.seq, rev);

    // Check restore eligibility (R = A ∩ K ∩ taskRequiredRefs)
    if (isKnown) {
      if (readable) {
        if (!taskReqSet || taskReqSet.has(rev.seq)) {
          restoreSet.add(rev.seq);
        }
      } else {
        omissions.push({
          kind: 'revision',
          ref: `v${rev.seq}`,
          seq: rev.seq,
          reason: input.target.mode === 'paused' ? 'PAUSED' : 'NOT_AUTHORIZED',
          message: input.target.mode === 'paused'
            ? (english ? `v${rev.seq} was omitted. Resume incoming updates and preview again.` : `v${rev.seq} 暂未纳入，请恢复接收后重新预览。`)
            : (english ? `Check subscriptions and permissions before restoring v${rev.seq}.` : `v${rev.seq} 当前无有效恢复授权，请核对订阅和权限。`)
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
          message: english
            ? `The target session has paused incoming updates. The new revision (${rev.subject}) was omitted.`
            : `目标会话已暂停接收，新修订（${rev.subject}）未纳入。`
        });
        continue;
      }
      if (readable) {
        newSet.add(rev.seq);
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
            ? (english ? `The update to ${rev.subject} needs separate approval.` : `主题 ${rev.subject} 有待确认更新，需单独批准后方可纳入。`)
            : (english ? `Access to ${rev.subject} is unavailable. It was omitted.` : `主题 ${rev.subject} 当前未获授权，已排除。`)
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
        message: english ? `This task requires approval for ${rev.subject}.` : `任务前置引用（${rev.subject}）尚未获准纳入。`
      });
    }
  }

  if (cleared) warnings.push({
    kind: 'subject_withdrawn', message: contextLabels(input.language).cleared
  });
  for (const [subject, old] of knownInactive) {
    const head = heads.get(subject);
    if (!head && !old.hasCurrentRevision) {
      warnings.push({
        kind: 'subject_withdrawn',
        subject,
        oldSeq: old.seq,
        message: english
          ? `Agreement ${subject} (v${old.seq}) is withdrawn or outdated. Its text was omitted. Check its current status first.`
          : `约定 ${subject}（原 v${old.seq}）已撤回或失效，原正文不再纳入，请先核实当前状态。`
      });
    } else if (!head || (!restoreSet.has(head.seq) && !newSet.has(head.seq))) {
      const readable = head !== undefined && authorizedBySeq.has(head.seq);
      warnings.push(missingReplacement(subject, old.seq, replacementAction(input, head, readable), input.language));
    }
  }

  // Also check if any revision hit by both restoreSet & allowedNewSet (e.g., caller explicitly passed a known seq in allowedNewSeqs).
  // Per M05-02.2: deduplicate into one entry while preserving provenance ['restore', 'new'] when explicitly requested in both.
  const selected: SelectedRevisionItem[] = [];
  const orderedSeqs = [...restoreSet, ...newSet].sort((a, b) => a - b);
  for (const seq of orderedSeqs) {
    const rev = authorizedBySeq.get(seq);
    if (!rev) continue;
    const provenance: ContextProvenance[] = [];
    if (restoreSet.has(seq)) provenance.push('restore');
    if (newSet.has(seq) || (restoreSet.has(seq) && allowedNewSet.has(seq))) provenance.push('new');
    const replacesKnownSeq = knownInactive.get(rev.subject)?.seq;
    selected.push({ revision: rev, provenance, ...(replacesKnownSeq !== undefined ? { replacesKnownSeq } : {}) });
  }

  return {
    authorizedSeqs: [...authorizedBySeq.keys()].sort((a, b) => a - b),
    knownReceivedSeqs: knownReceivedSeqs.sort((a, b) => a - b),
    knownAuthoredSeqs: knownAuthoredSeqs.sort((a, b) => a - b),
    restoreSeqs: [...restoreSet].sort((a, b) => a - b),
    newSeqs: [...newSet].sort((a, b) => a - b),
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
  const english = input.language === 'en';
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
        detail: english ? `v${seq} was blocked by a dependency cycle.` : `v${seq} 存在循环前置依赖，已阻塞以避免不一致结论。`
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
        blocked.set(seq, {
          reason: 'MISSING_PREREQUISITE',
          detail: english
            ? `v${seq} needs v${prereqSeq}. Verify that the prerequisite is current and approved before including it.`
            : `v${seq} 缺少必要前置 v${prereqSeq}，已暂缓输出。请核实前置版本仍有效且已获准纳入。`
        });
        visited.delete(seq);
        return false;
      }
      if (!visit(prereqSeq)) {
        const prereqBlock = blocked.get(prereqSeq);
        blocked.set(seq, {
          reason: prereqBlock?.reason ?? 'MISSING_PREREQUISITE',
          detail: english
            ? `v${seq} was deferred because its prerequisite v${prereqSeq} is blocked.`
            : `v${seq} 依赖的前置 v${prereqSeq} 已被阻塞，已级联暂缓。`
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
    if (item?.replacesKnownSeq !== undefined) {
      warnings.push(missingReplacement(item.revision.subject, item.replacesKnownSeq,
        contextLabels(input.language).verifyDependencies, input.language));
    }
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
