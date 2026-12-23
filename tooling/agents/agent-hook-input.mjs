// Hook input/output contracts for Claude Code, Codex and Antigravity (#368).
// Shared stdin runner (`runHook`) and per-tool command/folder extraction.

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { claudeDenial } from './agent-command-verdicts.mjs';

/**
 * Validates that a hook input folder is an existing absolute directory.
 * Throws if unreadable so Codex and Antigravity hooks do not silently fall back
 * to the guard process's working directory.
 *
 * @param {string} tool
 * @param {string} field
 * @param {unknown} value
 * @returns {string}
 */
export function commandFolder(tool, field, value) {
  const named = `the ${tool} hook input's ${field} ${JSON.stringify(value)}`;
  if (typeof value !== 'string' || !value) throw new Error(`${named} names no folder`);
  if (!path.isAbsolute(value)) throw new Error(`${named} is not an absolute path`);
  let folder = false;
  try {
    folder = statSync(value).isDirectory();
  } catch {
    // Unreadable path is not a usable working directory.
  }
  if (!folder) throw new Error(`${named} is no existing folder`);
  return value;
}

function notice(warnings) {
  if (!warnings.length) return '';
  const text = warnings.join('\n');
  return JSON.stringify({
    systemMessage: text,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: text,
    },
  });
}

/**
 * Per-tool hook contracts selected via `--tool` (defaults to `claude`):
 * - `claude`: `tool_input.command`, `cwd`; `permissionDecision: "deny"` in
 *   `hookSpecificOutput` denies, empty stdout or only `additionalContext` allows.
 * - `codex`: `tool_name === 'Bash'`, `tool_input.command`, `cwd` + optional `tool_input.workdir`.
 * - `antigravity`: `toolCall.name === 'run_command'`, `toolCall.args.CommandLine`, `cwd`;
 *   always replies with `{"decision": "allow" | "deny", "reason"?: ...}`.
 */
export const HOOK_TOOLS = {
  claude: {
    command: input => input.tool_input?.command ?? '',
    folder: input => input.cwd,
    answer: (failures, warnings = []) => (failures.length ? claudeDenial(failures) : notice(warnings)),
  },
  codex: {
    command: input => (input.tool_name === 'Bash' ? input.tool_input?.command : undefined),
    folder: input => {
      const cwd = commandFolder('codex', 'cwd', input.cwd);
      const workdir = input.tool_input?.workdir;
      if (workdir === undefined || workdir === null || workdir === '') return cwd;
      if (typeof workdir !== 'string') return commandFolder('codex', 'tool_input.workdir', workdir);
      return commandFolder('codex', 'tool_input.workdir', path.resolve(cwd, workdir));
    },
    answer: (failures, warnings = []) => (failures.length ? claudeDenial(failures) : notice(warnings)),
  },
  antigravity: {
    command: input => (input.toolCall?.name === 'run_command' ? input.toolCall.args?.CommandLine : undefined),
    folder: input => commandFolder('antigravity', 'cwd', input.cwd),
    answer: (failures, warnings = []) =>
      JSON.stringify(
        failures.length
          ? { decision: 'deny', reason: failures.join('\n') }
          : { decision: 'allow', reason: warnings.join('\n') || undefined },
      ),
  },
};

/**
 * Reads hook JSON from stdin, invokes `hookAnswer`, writes stdout/stderr and
 * sets `process.exitCode`.
 *
 * @param {(args: string[], raw: string) => { stdout: string, stderr: string, exitCode: number }} hookAnswer
 */
export function runHook(hookAnswer) {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    // Unreadable stdin leaves raw empty so hookAnswer reports an invalid payload.
  }
  const answer = hookAnswer(process.argv.slice(2), raw);
  process.stdout.write(answer.stdout);
  process.stderr.write(answer.stderr);
  process.exitCode = answer.exitCode;
}
