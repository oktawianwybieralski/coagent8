export function isRateLimitError(text?: string | null): boolean {
  if (!text || typeof text !== 'string') return false;

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Partial output:') || trimmed.startsWith('Partial review:')) {
      break; // Stop parsing before generated model responses
    }

    if (/["'](?:status|code|statusCode)["']\s*:\s*(?:429(?!\d)|["']rate_limit_exceeded["'])/i.test(trimmed)) {
      return true;
    }

    if (
      /\b(?:http\s*status\s*[:=]?\s*|status\s*(?:code)?\s*[:=]?\s*|api\s*error\s*[:=]?\s*|http[\s/]+(?:1\.[01]|2(?:\.0)?)?\s*)429(?!\.[a-zA-Z0-9])(?:\s|$|[:,\r\n"]|too\s+many\s+requests)/i.test(
        trimmed,
      )
    ) {
      return true;
    }

    if (/\b(?:429\s+)?too\s+many\s+requests\b/i.test(trimmed)) {
      return true;
    }

    if (
      /\b(?:rate[\s_-]?limit\s*(?:exceeded|reached)|usage\s*limit\s*(?:exceeded|reached)?|hit\s*(?:your\s*)?usage\s*limit|spend\s*cap)\b/i.test(
        trimmed,
      )
    ) {
      return true;
    }
    // agy 1.4: "Individual quota reached. Please upgrade your subscription ... Resets in 19h30m48s."
    if (/\b(?:exceeded\s*your\s*(?:current\s*)?quota|insufficient_quota|individual\s*quota\s*reached)\b/i.test(trimmed)) {
      return true;
    }
    if (/\b(?:credit\s*balance\s*is\s*too\s*low|organization\s*has\s*run\s*out\s*of\s*credits)\b/i.test(trimmed)) {
      return true;
    }
    if (/\brate_limit_error\b/i.test(trimmed)) {
      return true;
    }
  }

  return false;
}

export interface ParsedResetTime {
  resetDate: Date;
  cooldownMs: number;
}

export function parseResetTimestamp(text?: string | null): ParsedResetTime | null {
  if (!text || typeof text !== 'string') return null;

  const MAX_COOLDOWN_MS = 7 * 24 * 3600 * 1000;

  // Exact timestamp matches: "try again at <timestamp>", "resets at <timestamp>"
  const dateMatch = /(?:try again at|resets? at)\s+([^\r\n]+?)(?:\.\s|\.\n|\.$|\r|\n|$)/i.exec(text);
  if (dateMatch) {
    const rawDate = dateMatch[1]
      .trim()
      .replace(/\.$/, '')
      .replace(/(\d+)(st|nd|rd|th)/gi, '$1');
    const parsedMs = Date.parse(rawDate);
    if (Number.isFinite(parsedMs)) {
      const now = Date.now();
      const diffMs = parsedMs - now;
      if (diffMs > 0) {
        const effectiveMs = Math.min(diffMs, MAX_COOLDOWN_MS);
        return { resetDate: new Date(parsedMs), cooldownMs: effectiveMs };
      }
    }
  }

  // Relative duration matches: "try again in 3 hours, 14 minutes", "in 1.5s", "in 20ms".
  // Milliseconds are listed before minutes so "ms" is never read as "m".
  const unitPattern = '(?:milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])';
  const relativeMatch = new RegExp(`try again in\\s+((?:\\d+(?:\\.\\d+)?\\s*${unitPattern}[,\\s]*(?:and\\s+)?)+)`, 'i').exec(text);
  if (relativeMatch) {
    const durationStr = relativeMatch[1];
    let totalMs = 0;
    const partRegex = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${unitPattern})`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = partRegex.exec(durationStr)) !== null) {
      const val = Number.parseFloat(m[1]);
      const unit = m[2].toLowerCase();
      if (unit === 'ms' || unit.startsWith('milli')) totalMs += val;
      else if (unit.startsWith('d')) totalMs += val * 24 * 3600 * 1000;
      else if (unit.startsWith('h')) totalMs += val * 3600 * 1000;
      else if (unit.startsWith('m')) totalMs += val * 60 * 1000;
      else if (unit.startsWith('s')) totalMs += val * 1000;
    }
    totalMs = Math.round(totalMs);
    if (totalMs > 0) {
      const effectiveMs = Math.min(totalMs, MAX_COOLDOWN_MS);
      return { resetDate: new Date(Date.now() + effectiveMs), cooldownMs: effectiveMs };
    }
  }

  return null;
}

const RESET_ISO = /\b(?:resets?|try again)\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;
const RESET_UNIT = '(?:milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])';
const RESET_RELATIVE = new RegExp(`\\b(?:resets?|try again)\\s+in\\s+((?:\\d+(?:\\.\\d+)?\\s*${RESET_UNIT}[,\\s]*(?:and\\s+)?)+)`, 'i');

/**
 * When a provider limit resets, as a rate-limit error reports it (#262).
 * @param error - The error: a structured `resetsAt` field wins over its message.
 * @param recordedAt - Epoch milliseconds when the error was recorded; a relative form such as agy's
 * "Resets in 109h59m8s." counts from it.
 * @returns The reset as an ISO 8601 time, or undefined when the error carries none. A time already
 * past is kept: it says the limit may have reset.
 */
export function parseResumeAfter(error: { message?: string; resetsAt?: string } | undefined, recordedAt: number): string | undefined {
  if (!error) return undefined;
  const structured = typeof error.resetsAt === 'string' ? Date.parse(error.resetsAt) : Number.NaN;
  if (Number.isFinite(structured)) return new Date(structured).toISOString();
  const text = typeof error.message === 'string' ? error.message : '';
  const exact = RESET_ISO.exec(text);
  if (exact) {
    const at = Date.parse(exact[1]);
    if (Number.isFinite(at)) return new Date(at).toISOString();
  }
  const relative = RESET_RELATIVE.exec(text);
  if (relative && Number.isFinite(recordedAt)) {
    let totalMs = 0;
    const part = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${RESET_UNIT})`, 'gi');
    for (let m = part.exec(relative[1]); m !== null; m = part.exec(relative[1])) {
      const value = Number.parseFloat(m[1]);
      const unit = m[2].toLowerCase();
      if (unit === 'ms' || unit.startsWith('milli')) totalMs += value;
      else if (unit.startsWith('d')) totalMs += value * 24 * 3600 * 1000;
      else if (unit.startsWith('h')) totalMs += value * 3600 * 1000;
      else if (unit.startsWith('m')) totalMs += value * 60 * 1000;
      else totalMs += value * 1000;
    }
    const at = recordedAt + Math.round(totalMs);
    if (totalMs > 0 && Number.isFinite(at) && Math.abs(at) <= 8.64e15) return new Date(at).toISOString();
  }
  return undefined;
}

/**
 * When a limit that just stopped a turn resets: the error's own time, else the one its session
 * recorded earlier, if that is still ahead (#330).
 * @param error - The rate-limit error of the turn.
 * @param known - The session's recorded `resumeAfter`.
 */
export function resumeAfterLimit(
  error: { message?: string; resetsAt?: string } | undefined,
  known: string | undefined,
): string | undefined {
  const now = Date.now();
  return parseResumeAfter(error, now) ?? (known && Date.parse(known) > now ? known : undefined);
}
