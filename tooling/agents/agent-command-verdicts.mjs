// Verdict helpers shared by the command guard and its hook contract (#368).

/** Returns a denial verdict for `inspectCommand`. */
export const deny = reason => ({ kind: 'deny', reason });

/** Formats PreToolUse denial JSON for Claude Code and Codex hooks. */
export function claudeDenial(failures) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: failures.join('\n'),
    },
  });
}
