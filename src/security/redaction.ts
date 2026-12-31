/**
 * Automated secret redaction for credentials, tokens, and sensitive diagnostics.
 *
 * @remarks
 * Preserves public Markdown answers and ordinary code while redacting high-confidence
 * secret formats, diagnostic keywords, and user home directory paths.
 *
 * @packageDocumentation
 */

import fs from 'node:fs';
import os from 'node:os';
import { truncateToByteLength } from '../execution/runtime/stream.js';

/** Errors for which a home directory simply has no canonical path to add. */
const UNRESOLVABLE_HOME = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);
let canonicalHome: { home: string; canonical: string } | undefined;

/**
 * The spellings of the home directory: as the environment gives it and its
 * canonical path. A short 8.3 name, junction or symlink in the home path gives a
 * different string than canonical paths such as resolved workspaces use.
 *
 * Redaction runs inside error handlers, so it never throws: when the canonical
 * path cannot be read, the literal spelling is still redacted. An unexpected
 * failure is reported by its code only, because its message names the home path.
 */
function homeSpellings(home: string): string[] {
  if (canonicalHome?.home !== home) {
    try {
      canonicalHome = { home, canonical: fs.realpathSync.native(home) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      if (!UNRESOLVABLE_HOME.has(code)) process.stderr.write(`Warning: canonical home directory not resolved for redaction: ${code}\n`);
      return [home];
    }
  }
  return canonicalHome.canonical === home ? [home] : [home, canonicalHome.canonical];
}

/**
 * Filters high-confidence credential formats in public Markdown and model answers
 * without rewriting ordinary code or keyword assignments.
 *
 * @param text - Input text to scan and redact.
 * @returns Redacted text with credentials replaced by placeholders.
 */
export function redactCredentialFormats(text: string): string {
  // PEM private keys. The key type is bounded, so repeated BEGIN or END markers cost
  // constant work each instead of backtracking over the rest of the text (CodeQL js/polynomial-redos).
  text = text.replace(
    /-----BEGIN [A-Z0-9 _-]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]{0,40}PRIVATE KEY-----|$)/gi,
    '-----BEGIN PRIVATE KEY-----\n***[REDACTED]***\n-----END PRIVATE KEY-----',
  );

  // Authorization headers with specific scheme and high-entropy credential tokens (at least 16 chars with digits)
  text = text.replace(
    /\bAuthorization\s*:\s*(Bearer|Token)\s+(?=[A-Za-z0-9._~+/-]*\d)([A-Za-z0-9._~+/-]{16,}={0,2})(?![A-Za-z0-9._~+/=-])/gi,
    'Authorization: $1 ***[REDACTED]***',
  );

  // Standalone Bearer tokens (require digit or non-letter mixed in to avoid replacing ordinary prose/identifiers)
  text = text.replace(/\b(Bearer)\s+(?=[A-Za-z0-9._~+/-]*\d)([A-Za-z0-9._~+/-]{16,}={0,2})(?![A-Za-z0-9._~+/=-])/gi, '$1 ***[REDACTED]***');

  // Basic tokens (in Authorization: Basic or standalone, only when valid Base64 that decodes to printable user:password)
  text = text.replace(/\b(?:Authorization\s*:\s*)?(Basic)\s+([A-Za-z0-9+/]{6,}={0,2})(?![A-Za-z0-9+/=])/gi, (match, prefix, b64) => {
    // Buffer.from does not throw on malformed base64; it decodes what it can.
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (decoded.includes(':') && /^[\x20-\x7E]+$/.test(decoded)) {
      return match.startsWith('Authorization') ? `Authorization: ${prefix} ***[REDACTED]***` : `${prefix} ***[REDACTED]***`;
    }
    return match;
  });

  // OpenAI API keys
  text = text.replace(/\b(?:sk-[a-zA-Z0-9_-]{20,})\b/g, 'sk-***[REDACTED]***');

  // Stripe live secret keys (AUD-P2-13)
  text = text.replace(/\b(?:sk_live_[a-zA-Z0-9]{24,})\b/g, 'sk_live_***[REDACTED]***');

  // Google AI / Maps API keys
  text = text.replace(/(?:AIza[0-9A-Za-z-_]{35})/g, 'AIza***[REDACTED]***');

  // Google OAuth access tokens (AUD-P2-13)
  text = text.replace(/(?:ya29\.[0-9A-Za-z_\.-]{20,})/g, 'ya29.***[REDACTED]***');

  // GitHub access tokens (classic PAT, OAuth, user-to-server, server-to-server, fine-grained PAT)
  text = text.replace(/(?:(ghp|gho|ghu|ghs)_[a-zA-Z0-9]{36})/g, '$1_***[REDACTED]***');
  text = text.replace(/(?:github_pat_[a-zA-Z0-9_]{80,})/g, 'github_pat_***[REDACTED]***');

  // GitLab Personal Access Tokens (AUD-P2-13)
  text = text.replace(/(?:glpat-[a-zA-Z0-9_\-]{20,})/g, 'glpat-***[REDACTED]***');

  // Context7 API keys (Context7 documentation "API keys", read 2026-12-31)
  text = text.replace(/ctx7sk-[a-zA-Z0-9_-]{20,}/g, 'ctx7sk-***[REDACTED]***');

  // npm access tokens (AUD-P2-13)
  text = text.replace(/(?:npm_[a-zA-Z0-9]{36})/g, 'npm_***[REDACTED]***');

  // Hugging Face user access tokens (AUD-P2-13)
  text = text.replace(/(?:hf_[a-zA-Z0-9]{34,})/g, 'hf_***[REDACTED]***');

  // Bare JWTs (AUD-P2-13)
  text = text.replace(/\beyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g, 'eyJ***[REDACTED]***');

  // AWS access key IDs (AKIA/ASIA/ABIA/ACCA followed by exactly 16 uppercase alphanumeric chars)
  text = text.replace(/\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b/g, (_m, p) => p.slice(0, 4) + '***[REDACTED]***');

  // Slack tokens (xoxb, xoxa, xoxp, xoxr, xoxs followed by digits and token string)
  text = text.replace(/\b(xox[baprs])-[0-9]+-[A-Za-z0-9-]{8,}\b/g, 'xox-***[REDACTED]***');

  // The runner may already have bounded a diagnostic at a credential boundary.
  text = text.replace(
    /(?:ctx7sk-|(?<![A-Za-z0-9_])(?:sk-|sk_live_|AIza|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|npm_|hf_|ya29\.|AKIA|ASIA|ABIA|ACCA|xox[baprs]-|eyJ))[a-zA-Z0-9_.-]{4,}(?=\s*\.\.\.\[truncated\])/g,
    '***[REDACTED]***',
  );
  text = text.replace(/(?<![A-Za-z0-9_])(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}(?=\s*\.\.\.\[truncated\])/gi, '$1 ***[REDACTED]***');

  // Embedded credentials in URLs (any scheme with user:pass@ or :pass@, skipping whole-token template expressions and placeholders)
  const isUrlPlaceholder = (token: string) =>
    /^\$\{[^}]*\}$|^<[^>]+>$|^\{[^}]+\}$/.test(token) || /%[sd](?![0-9A-Fa-f])|%\([A-Za-z_]\w*\)s/.test(token);
  text = text.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^:@\s\/?#]*):([^\s\/?#]+)@/gi, (match, scheme, user, pass) => {
    if (isUrlPlaceholder(pass)) {
      return match;
    }
    return `${scheme}://${user}:***[REDACTED]***@`;
  });

  return text;
}

/**
 * Preserves public Markdown and code while filtering known credential formats.
 * @deprecated Use redactCredentialFormats instead.
 */
export const redactSecrets = redactCredentialFormats;

/**
 * A JSON.stringify replacer that removes terminal sequences from strings and property names. Of
 * two names that become equal, one is kept with its value.
 */
function strippingReplacer(): (key: string, entry: unknown) => unknown {
  // One copy for each object, so that JSON.stringify still recognizes a circular value.
  const copies = new WeakMap<object, object>();
  return (_key, entry) => {
    if (typeof entry === 'string') return stripTerminalSequences(entry);
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    // An object with clean names stays itself: a copy would not be a boxed primitive any more.
    if (Object.keys(entry).every(name => stripTerminalSequences(name) === name)) return entry;
    let copy = copies.get(entry);
    if (!copy) {
      copy = Object.fromEntries(Object.entries(entry).map(([name, item]) => [stripTerminalSequences(name), item]));
      copies.set(entry, copy);
    }
    return copy;
  };
}

/**
 * Diagnostic, stderr, error, and bug report redaction.
 * In addition to high-confidence credential formats, filters keyword=value rules
 * (token=, password:, auth=) and redacts the local user home directory.
 *
 * @remarks Terminal sequences are removed first: one inside a credential hides it from the patterns,
 * and removing it afterwards would join the parts again (#526).
 * @param value - Diagnostic message, Error, or structured object to redact.
 * @param budget - Maximum byte length for the returned diagnostic string (default 4096).
 * @returns Bounded, redacted diagnostic string.
 */
export function redactDiagnostic(value: unknown, budget = 4096): string {
  let input: string;
  if (typeof value === 'string') input = stripTerminalSequences(value);
  else if (value instanceof Error) input = stripTerminalSequences(value.message);
  else {
    try {
      // Stripped before they are written as JSON, which turns a control character into plain ones.
      input = JSON.stringify(value, strippingReplacer()) ?? 'Unknown execution error.';
    } catch {
      input = 'Unserializable execution error.';
    }
  }

  // 1. High-confidence credential formats
  let text = redactCredentialFormats(input);

  // Diagnostic Authorization headers (catch-all for diagnostic/issue reporting)
  text = text.replace(/Authorization\s*:\s*(Bearer|Basic|Token)\s+[^\s,;]+/gi, 'Authorization: $1 ***[REDACTED]***');
  text = text.replace(/Authorization\s*:\s*(?!Bearer|Basic|Token)[^\s,;]+/gi, 'Authorization: ***[REDACTED]***');

  // Diagnostic URL userinfo stripping (strips any user/token in URLs in issue/error reports across any scheme)
  text = text.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^\s\/?#]+)@/gi, '$1://***[REDACTED]***@');

  // 2. Keyword=value rules for diagnostic contexts
  text = text.replace(
    /(aws_access_key_id|aws_secret_access_key|aws_session_token|aws_security_token)\s*[:=]\s*[^\s,;]+/gi,
    '$1=***[REDACTED]***',
  );

  text = text.replace(
    /(["']?(?:api[_-]?key|token|secret|password|passwd|auth|access[_-]?key|aws_access_key_id|aws_secret_access_key|aws_session_token|aws_security_token)["']?\s*[:=]\s*)(["'])(?:\\[\s\S]|(?!\2)[^\\])*(?:\2|\\?$)/gi,
    '$1$2***[REDACTED]***$2',
  );

  text = text.replace(
    /(["']?(?:api[_-]?key|token|secret|password|passwd|auth|access[_-]?key|aws_access_key_id|aws_secret_access_key|aws_session_token|aws_security_token)["']?\s*[:=]\s*)(?!["'])([^"'\s,\r\n}{]+)/gi,
    '$1***[REDACTED]***',
  );

  text = text.replace(/([?&](?:token|key|secret|apiKey)=)[^&\s]+/gi, '$1***[REDACTED]***');

  // 3. User home directory redaction
  text = redactHomePath(text);

  return truncateToByteLength(text, budget);
}

/**
 * Strips ANSI escape codes and terminal control sequences (including CSI,
 * OSC clipboard/title commands, and the C0 and C1 control characters) from
 * text destined for human-readable terminal display, preserving standard formatting
 * (newlines, carriage returns, tabs) and ordinary text/code.
 *
 * @remarks Its result holds nothing that a second call would remove. It redacts nothing, and text
 * that was redacted before it can come out with a credential joined again (#526).
 * @param text - Untrusted input text to sanitize.
 * @returns Clean text safe for direct terminal output.
 */
export function stripTerminalSequences(text: string): string {
  if (!text) return text;
  // 1. Control characters that neither begin nor end a sequence. A terminal goes on with the
  // sequence around one, so they go first. Kept: \t, \n, \r and what the next steps need.
  let cleaned = text.replace(/[\x00-\x06\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x8f\x91-\x97\x99\x9a]/g, '');
  // BEL ends a string, but does not stop an escape from beginning one.
  cleaned = cleaned.replace(/\x1b\x07+(?=[\]PX^_])/g, '\x1b');

  // 2. Operating System Command (OSC, e.g. OSC 52 clipboard commands), DCS, SOS, PM and APC strings
  cleaned = cleaned.replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '');

  // 3. The ends of such strings that ended none
  cleaned = cleaned.replace(/[\x07\x9c]/g, '');

  // 4. Control Sequence Introducer (CSI) sequences (colors, cursor movements, screen clearing)
  cleaned = cleaned.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '');

  // 5. Other escape sequences (charset shifts, cursor save/restore)
  cleaned = cleaned.replace(/\x1b[ -/]*[@-~]/g, '');

  // 6. What began no complete sequence
  cleaned = cleaned.replace(/[\x1b\x9b]/g, '');

  return cleaned;
}

/** Byte bound of the stored reason of a failed tool call. */
const TOOL_REASON_MAX_BYTES = 300;
/** Length of a line that is redacted at once; a longer one is cut at white space first. */
const TOOL_REASON_SCAN_CHARS = 16 * 1024;

/**
 * The reason of a failed tool call as events and the history keep it (#227): the first line of
 * what the CLI reports, redacted, at most 300 bytes.
 * @remarks Only the first line, because what follows can be the output of the tool; a blank first
 * line therefore gives no reason. The line is taken from the input as it is, because a terminal
 * sequence that spans a line break would join a later line to it. Its terminal sequences are
 * removed before its white space is joined and the line is cut, so that neither falls inside a credential.
 * @param value - Text the CLI reports for the failure; anything but a string gives no reason.
 * @returns The reason, or undefined when the first line has no text.
 */
export function toolFailureReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let line = stripTerminalSequences(value.split(/[\r\n\u2028\u2029]/, 1)[0])
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return undefined;
  // A cut inside a word could leave the start of a credential, which no rule recognizes.
  if (line.length > TOOL_REASON_SCAN_CHARS) line = line.slice(0, Math.max(0, line.lastIndexOf(' ', TOOL_REASON_SCAN_CHARS)));
  // A redaction can put a block of several lines in place of one, so the bound comes after it is one line again.
  const redacted = redactDiagnostic(line, Number.MAX_SAFE_INTEGER).replace(/\s+/g, ' ').trim();
  return truncateToByteLength(redacted, TOOL_REASON_MAX_BYTES) || undefined;
}

/**
 * Redacts occurrences of the user's home directory path to `~`
 * across different casing and path separator variations, without
 * truncating or rewriting keyword assignments.
 *
 * @param text - Text potentially containing local home directory paths.
 * @returns Text with home directory paths replaced by `~`.
 */
export function redactHomePath(text: string): string {
  if (!text) return text;
  const variants = new Set(homeSpellings(os.homedir()).flatMap(home => [home, home.replace(/\\/g, '/')]));
  // Serialized diagnostics can contain JSON inside JSON, doubling backslashes
  // at each boundary. Replace longer encodings first so no private prefix survives.
  for (let level = 0; level < 4; level++) {
    for (const variant of [...variants]) variants.add(JSON.stringify(variant).slice(1, -1));
  }
  let result = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (!variant) continue;
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(escaped + '(?=$|[\\\\/\\s"\'`,;:}\\]])', process.platform === 'win32' ? 'gi' : 'g'), '~');
  }
  return result;
}

/**
 * Redacts high-confidence credential formats and user home directory paths
 * for public conversation content, model answers, and session records,
 * preserving ordinary code and keyword assignments without truncation.
 *
 * @remarks Keeps terminal sequences, and does not recognize a credential that one splits;
 * {@link redactShownText} does.
 * @param text - Public text or Markdown to sanitize.
 * @returns Sanitized public text.
 */
export function redactPublicContent(text: string): string {
  return redactHomePath(redactCredentialFormats(text));
}

/**
 * Public text as a person is shown it: without terminal sequences, then redacted like
 * {@link redactPublicContent}. In this order, because removing a sequence afterwards would join
 * the parts of a credential it splits (#526).
 *
 * @param text - Public text or Markdown to show.
 * @returns Sanitized text, safe for direct terminal output.
 */
export function redactShownText(text: string): string {
  return redactPublicContent(stripTerminalSequences(text));
}

/**
 * Recursively sanitizes strings in an object, array, or primitive for public output.
 * Redacts high-confidence credential formats and user home paths without keyword
 * rewriting or byte truncation.
 *
 * @remarks A string keeps its terminal sequences, unless one of them hides a credential or a home
 * path from the redaction: then it is returned without any (#526).
 * @param value - Value to recursively sanitize.
 * @returns Sanitized value of the same structure.
 */
export function redactPublicData<T>(value: T): T {
  if (typeof value === 'string') {
    const redacted = redactPublicContent(value);
    const shown = redactShownText(value);
    return (stripTerminalSequences(redacted) === shown ? redacted : shown) as unknown as T;
  }
  if (Array.isArray(value)) return value.map(v => redactPublicData(v)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactPublicData(v)])) as unknown as T;
  }
  return value;
}

/**
 * Recursively redacts strings in an object, array, or primitive for diagnostic output.
 * Replaces credentials, tokens, sensitive keywords, and user home directory paths.
 *
 * @param value - Value to recursively redact.
 * @param budget - Max byte length per string (default 2048).
 * @returns Redacted value of the same structure.
 */
export function redactDiagnosticData<T>(value: T, budget = 2048): T {
  if (typeof value === 'string') return redactDiagnostic(value, budget) as unknown as T;
  if (Array.isArray(value)) return value.map(v => redactDiagnosticData(v, budget)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDiagnosticData(v, budget)])) as unknown as T;
  }
  return value;
}
