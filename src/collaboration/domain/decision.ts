import { privateText } from './redaction';
import { revisionFields, revisionTopics } from './revision-fields';

// A decision is only a hint. The store independently resolves its key and previous
// value against an active, subscribed agreement, or checks a new key for collisions.
export type Decision = { subject: string; previousEvent?: string } & (
  | { before?: string; after: string; create?: true }
  | { withdraw: true }
);

const uncertain = /(?:考虑|也许|可能|暂|先不|不要|不改|不确定|不再|是否|建议|待定|待确认|取消|撤销|否决|假设|例如|如果|示例|引用|计划|讨论|测试通过|尚未|未定|再说|还是|改回|再改|改成|改为|换成|切换|确认|决定|或者|上面|那个|这样|之前|原来|保持|不变|别改|不能|禁止|不准|不对|没定|否定|未批准)|^(?:tbd|todo|unknown|maybe|pending|unchanged|later|instead|cancelled|canceled|rejected|example|it|this|that|other|previous|none-yet|not|no|revert|undecided)$/i;
const sensitive = /密[钥鑰匙码碼]|口令|凭证|憑證|令牌|token|passw(?:or)?d|pwd|secret|credential|(?:api|private|access|auth|signing)[\s._-]*key|authorization|cookie|bearer|(?:^|[._-])(?:sk|gh[pousr]|glpat)[_-]/i;

export function isSensitiveDecisionField(value: string) {
  return sensitive.test(value) || privateText(value) !== value;
}

const atom = /^[\p{Script=Han}a-zA-Z0-9_][\p{Script=Han}a-zA-Z0-9_.-]*$/u;

function safeAtom(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && atom.test(value) &&
    !uncertain.test(value) && !isSensitiveDecisionField(value) &&
    !/[a-zA-Z0-9_-]{32,}/.test(value);
}

export function isDecisionValue(value: unknown): value is string {
  // A trailing question or reversal can attach directly to an identifier in
  // Chinese. Keep Chinese keys and titles, but require a bounded scalar value.
  return safeAtom(value, 64) && /^[a-z0-9_]+(?:[.-][a-z0-9_]+)*$/i.test(value);
}

export function isDecision(value: unknown): value is Decision {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const fields = Object.getOwnPropertyDescriptors(value);
  const followup = Object.hasOwn(fields, 'previousEvent');
  if (followup && (typeof fields.previousEvent.value !== 'string' ||
      !/^decision\.[a-f0-9]{64}$/.test(fields.previousEvent.value))) return false;
  const size = Reflect.ownKeys(value).length - Number(followup);
  if (!safeAtom(fields.subject?.value, revisionFields.subject)) return false;
  if (Object.hasOwn(fields, 'create')) {
    return !followup && size === 3 && fields.create.value === true && isDecisionValue(fields.after?.value) &&
      fields.subject.value.length <= revisionFields.title &&
      revisionTopics.some(topic => fields.subject.value.startsWith(topic + '.')) &&
      /^[a-z]+\.[a-z0-9_]+(?:[.-][a-z0-9_]+)*$/i.test(fields.subject.value);
  }
  if (Object.hasOwn(fields, 'withdraw')) return size === 2 && fields.withdraw.value === true;
  return isDecisionValue(fields.after?.value) &&
    (Object.hasOwn(fields, 'before')
      ? size === 3 && isDecisionValue(fields.before.value) && fields.before.value !== fields.after.value
      : size === 2);
}

// Require an entire, explicit user declaration. Never pick a substring out of
// quoted text, a speculative question, a transcript or a pasted handoff.
const chinese = /^(?:(?:我|我们)?(?:最终|已经|已|正式|现在)?(?:确认|确定|决定|定了)|就这么定了|更正|刚才说错了)[，,:： ]*\s*(?:把|将)?\s*(.+)$/u;
const english = /^(?:(?:final )?decision|correction|confirmed|(?:we|i) (?:have )?decided to)[:, ]+\s*(?:change |switch |set |update )?(.+)$/i;
const zhChange = /^([^\s]+?)\s*(?:从|由)\s*(\S+?)\s*(?:改成|改为|改用|换成|换为|调整为|切换到|切换为|变更为)\s*(\S+)$/u;
const zhSet = /^([^\s]+?)\s*(?:改成|改回|改为|改用|换成|换为|调整为|切换到|切换为|变更为|设为|统一采用|统一使用|采用|使用|=)\s*(\S+)$/u;
const zhFinal = /^(\S+?)\s*(?:最终确定为|最终定为|最终采用|最终改为|最终改成|最终决定用)\s*(\S+)$/u;
const enChange = /^(\S+)\s+from\s+(\S+)\s+to\s+(\S+)$/i;
const enSet = /^(\S+?)(?:\s+(?:to|is)\s+|\s*=\s*)(\S+)$/i;

function cleanDeclaration(text: string) {
  if (typeof text !== 'string' || text.length > 320 || /[\x00-\x1f\x7f\u2028\u2029]/u.test(text) ||
      privateText(text) !== text) return;
  const line = text.trim().replace(/[。.!！]$/u, '');
  return line.replace(/(?<![a-zA-Z0-9_.-])\x60([a-zA-Z0-9_.-]+)\x60(?![a-zA-Z0-9_.-])/g, '$1');
}

export function recognizeFollowup(text: string, subject: string, previousEvent: string): Decision | undefined {
  const clean = cleanDeclaration(text);
  if (!clean) return;
  const withdraw = /^(?:撤销刚才的决定|撤回刚才的变更|cancel (?:my |the )?last decision)$/i.test(clean);
  const after = /^(?:(?:刚才说错了|更正)[，,:： ]+\s*(?:改用|改成|改为|改回)\s*|correction[:, ]+use )(\S+)$/i.exec(clean)?.[1];
  const decision = withdraw ? { subject, previousEvent, withdraw: true } : { subject, previousEvent, after };
  return isDecision(decision) ? decision : undefined;
}

export function recognizeDecision(text: string): Decision | undefined {
  const clean = cleanDeclaration(text);
  if (!clean) return;
  // New local rules require a topic-prefixed key and an explicit creation verb.
  const create = /^(?:确认新增(?:约定)?\s*|confirmed:\s*add\s+)(\S+?)\s*=\s*(\S+)$/i.exec(clean);
  if (create) {
    const decision = { subject: create[1], after: create[2], create: true };
    return isDecision(decision) ? decision : undefined;
  }
  const subject = /^(?:撤销|撤回|取消)\s*(\S+?)\s*(?:的)?(?:变更|修改|更改|决定)$/u.exec(clean)?.[1]
    ?? /^先不改\s*(\S+?)\s*了$/u.exec(clean)?.[1]
    ?? /^(?:cancel|withdraw|retract) (?:the )?(?:change to|decision (?:for|on)) (\S+)$/i.exec(clean)?.[1];
  if (subject) {
    const decision = { subject, withdraw: true };
    return subject !== '刚才' && isDecision(decision) ? decision : undefined;
  }
  const zh = chinese.exec(clean);
  const tokens = (zh ?? english.exec(clean))?.[1];
  if (!tokens) {
    const final = zhFinal.exec(clean);
    const decision = final && { subject: final[1], after: final[2] };
    return isDecision(decision) ? decision : undefined;
  }
  const full = (zh ? zhChange : enChange).exec(tokens);
  const single = full ? undefined : (zh ? zhSet : enSet).exec(tokens);
  const decision = full ? { subject: full[1], before: full[2], after: full[3] } :
    single ? { subject: single[1], after: single[2] } : undefined;
  return isDecision(decision) ? decision : undefined;
}
