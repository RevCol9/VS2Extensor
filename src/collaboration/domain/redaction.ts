const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const BIDI_AND_INVISIBLE_RE =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const FRAME_MARKER_RE = /<\s*\/?\s*extensor-context\b[^>]*>/gi;

const PEM_FULL_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g;
const PEM_TRUNCATED_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----(?:\r?\n(?:[A-Za-z-]+:[ \t]*[^\r\n]+|[ \t]*))*(?:\r?\n[A-Za-z0-9+/=]{16,})+/g;
const AWS_KEY_RE = /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g;
const PROVIDER_TOKEN_RE =
  /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,})\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const AUTH_TOKEN_RE = /\b(authorization['"]?\s*[:=]\s*['"]?\s*token)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
// Redis and other services accept password-only userinfo (scheme://:password@host).
const URL_CRED_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)(@)/gi;
const KV_VALUE = '[A-Za-z0-9/+=._!#$%^*~@-](?:[A-Za-z0-9/+=._!#$%^*~@-]{14,}[A-Za-z0-9/+=_!#$%^*~@-])';
const GENERIC_KV_RE = new RegExp(
  `\\b([\\w.-]{0,64}?(?:(?:api|access|secret|private|auth)[_-]?key|secret[_-]?access[_-]?key|secret|token|passwd|password|authorization))(['"]?\\s*[:=]\\s*)(['"]?)(${KV_VALUE})(['"]?)`,
  'gi'
);
const CJK_KV_RE = new RegExp(
  `(^|[^\\p{L}\\p{N}_])(密码|密碼|密钥|密鑰|口令)((?:[^\\p{L}\\n:=：\\[][^\\n:=：\\[]{0,16})?[:=：]\\s*)(['"]?)(${KV_VALUE})(['"]?)`,
  'gu'
);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RedactionResult {
  text: string;
  redactions: number;
}

export function stripBidiAndInvisible(text: string): string {
  return text.replace(ANSI_RE, '').replace(BIDI_AND_INVISIBLE_RE, '');
}

function isHighEntropySegment(segment: string): boolean {
  if (segment.length < 10) return false;
  const classes =
    Number(/[a-z]/.test(segment)) +
    Number(/[A-Z]/.test(segment)) +
    Number(/[0-9]/.test(segment));
  return classes >= 3 || (segment.length >= 16 && classes >= 2);
}

function isPathLike(value: string): boolean {
  if (/[+=!#$%^*~@]/.test(value)) return false;
  const explicitPrefix = /^(?:\.\.?\/|~\/|\/)/.test(value);
  if (!explicitPrefix && !value.includes('/')) return false;
  const segments = value.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some(isHighEntropySegment)) return false;
  if (explicitPrefix) return true;
  return segments.every(seg => /^[a-z0-9._-]+$/.test(seg));
}

function isBenignKvValue(value: string): boolean {
  if (UUID_RE.test(value)) return true;
  if (value.startsWith('[redacted:')) return true;
  return isPathLike(value);
}

export function redactCredentials(input: string): RedactionResult {
  let redactions = 0;
  const replace = (text: string, pattern: RegExp, fn: (...args: string[]) => string): string =>
    text.replace(pattern, (...args: string[]) => fn(...args));

  let text = stripBidiAndInvisible(input);
  text = replace(text, PEM_FULL_RE, () => {
    redactions += 1;
    return '[redacted:private-key]';
  });
  text = replace(text, PEM_TRUNCATED_RE, () => {
    redactions += 1;
    return '[redacted:private-key]';
  });
  text = replace(text, AWS_KEY_RE, () => {
    redactions += 1;
    return '[redacted:aws-key]';
  });
  text = replace(text, PROVIDER_TOKEN_RE, () => {
    redactions += 1;
    return '[redacted:provider-token]';
  });
  text = replace(text, JWT_RE, () => {
    redactions += 1;
    return '[redacted:jwt]';
  });
  text = replace(text, BEARER_RE, (_match, scheme, space) => {
    redactions += 1;
    return `${scheme}${space}[redacted:bearer]`;
  });
  text = replace(text, AUTH_TOKEN_RE, (_match, prefix, space) => {
    redactions += 1;
    return `${prefix}${space}[redacted:token]`;
  });
  text = replace(text, URL_CRED_RE, (_match, scheme, user, _pass, at) => {
    redactions += 1;
    return `${scheme}${user}:[redacted:url-password]${at}`;
  });
  text = replace(text, GENERIC_KV_RE, (match, key, sep, openQuote, value, closeQuote) => {
    if (isBenignKvValue(value)) return match;
    redactions += 1;
    return `${key}${sep}${openQuote}[redacted:credential]${closeQuote}`;
  });
  text = replace(text, CJK_KV_RE, (match, lead, key, sep, openQuote, value, closeQuote) => {
    if (isBenignKvValue(value)) return match;
    redactions += 1;
    return `${lead}${key}${sep}${openQuote}[redacted:credential]${closeQuote}`;
  });

  return { text, redactions };
}

export function defuseHostTriggers(text: string): string {
  return text
    .replace(/!`([^`\n]+)`/g, '! `$1`')
    .replace(/\{(?=\{)/g, '{ ')
    .replace(/\}(?=\})/g, '} ');
}

export function neutralizeFrameMarkers(text: string): string {
  return text.replace(FRAME_MARKER_RE, match => match.replace(/</g, '[ ').replace(/>/g, ' ]'));
}

export function sanitizeUntrustedSegment(input: string): RedactionResult {
  const redacted = redactCredentials(input);
  const safe = neutralizeFrameMarkers(defuseHostTriggers(redacted.text));
  return { text: safe, redactions: redacted.redactions };
}

// A history excerpt may be published later. Mask even short assignments
// (such as CLI passwords) beyond the shared high-confidence credential rules.
const assignedSecret = /(\b(?:[\w-]{0,32}_)?(?:api[_-]?key|token|password|passwd|secret)|密码|密钥)(["']?[ \t]*[:=：][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;
const argumentSecret = /(--(?:[\w-]{1,32}-)?(?:password|passwd|token|api[-_]?key|secret|auth)(?:[ \t]*=[ \t]*|[ \t]+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;
const authorization = /(\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:(?:basic|bearer|token)[ \t]+)?)[^\s"',;]+/gi;
export function privateText(text: string) {
  return redactCredentials(text).text
    .replace(authorization, '$1[redacted:credential]')
    .replace(argumentSecret, '$1[redacted:credential]')
    .replace(assignedSecret, '$1$2[redacted:credential]');
}
