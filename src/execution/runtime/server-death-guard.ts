/**
 * Start of a POSIX program with a guard that ends its process group when this server dies (#186).
 *
 * @remarks
 * A dead server can signal nothing, and a process ID kept elsewhere could name a foreign process by
 * then. So the guard is a member of the group it ends: the shell leads the new group, leaves the
 * guard in it and becomes the program, whose process ID, streams and exit status stay its own. Only
 * the leader can do that, because a group cannot be joined from another session.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import type { ExecutionError } from '../../contracts/index.js';

/** Descriptor of the pipe the server holds open while the guard is on duty. */
export const GUARD_DESCRIPTOR = 3;

/** Descriptor that carries the program's standard error past the shell's start. */
export const PROGRAM_STDERR_DESCRIPTOR = 4;

/** Name of the shell in its own messages, which tells a failed start from output of the program. */
const LAUNCH_NAME = 'coagent8-launch';

/**
 * Seconds between the guard's SIGTERM and its SIGKILL to a program that does not end.
 * @remarks
 * Codex exits by itself at most 45 s after its input closed; killed earlier, it would leave commands
 * it started in their own sessions, so the wait is longer than that.
 */
const KILL_AFTER_SECONDS = 50;

// The pipe is the signal because the system closes it however the server ends; a line on it is a
// normal end. The second fork leaves the program no child it did not start. The guard gives up the
// program's streams and directory, or their users would wait for it. It ignores the SIGTERM it sends
// to its own group, and SIGKILL then ends it with what is left. bash ends a `read` after an inherited
// TMOUT, which would pass for a closed pipe. The user's PATH may lack `sleep` or name a replacement
// that does not wait, so the system's directories come first.
// bash warns on descriptor 2 while it starts, for example about a locale that is not installed, and
// that is not the program's output.
const guardScript = (killAfterSeconds: number) => `( (
trap '' TERM HUP INT
cd /
exec 0<&3 3<&- 4>&- >/dev/null 2>&1
unset TMOUT
read -r line && exit 0
PATH="/usr/bin:/bin:$PATH"
kill -s TERM 0
i=0
while [ $i -lt ${killAfterSeconds} ] && sleep 1 && kill -s 0 $$; do i=$((i+1)); done
kill -s KILL 0
) & )
exec 3<&- 2>&4 4>&-
exec "$@"`;

/**
 * The command line that starts a program with its guard.
 * @param command - Absolute path of the program.
 * @param args - Its arguments.
 * @param env - Its environment.
 * @param killAfterSeconds - Whole seconds the program has after the guard's SIGTERM.
 * @returns The shell and its arguments, or undefined when the program must start without a guard.
 * @remarks
 * dash and busybox drop variables whose names are not identifiers (`a-b`, `BASH_FUNC_x%%`). bash keeps
 * them, and `-p` stops it from running `BASH_ENV` or importing functions. Without bash such an
 * environment starts unguarded, since a program that misses variables fails for no visible reason.
 * As process 1 this server would inherit the ended guards and never reap them.
 */
export function guardedCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  killAfterSeconds = KILL_AFTER_SECONDS,
): { command: string; args: string[] } | undefined {
  if (process.pid === 1) return undefined;
  const program = ['-c', guardScript(killAfterSeconds), LAUNCH_NAME, command, ...args];
  if (fs.existsSync('/bin/bash')) return { command: '/bin/bash', args: ['-p', ...program] };
  const keepsEnvironment = Object.keys(env).every(name => env[name] === undefined || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  return keepsEnvironment && fs.existsSync('/bin/sh') ? { command: '/bin/sh', args: program } : undefined;
}

/**
 * Whether a program, or the interpreter it names as a script, is missing.
 * @remarks
 * The exit code alone does not tell: bash 3.2, the one of macOS, exits with 126 for an absent program
 * and with 1 for a missing interpreter (`exec_builtin` in its `builtins/exec.def`).
 */
function programMissing(program: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(program, 'r');
    const start = Buffer.alloc(512);
    const interpreter = /^#![ \t]*(\/[^\s]*)/.exec(start.toString('latin1', 0, fs.readSync(descriptor, start)))?.[1];
    return interpreter !== undefined && !fs.existsSync(Buffer.from(interpreter, 'latin1'));
  } catch (err) {
    // A program that exists but cannot be read is not missing.
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/**
 * Recognizes that the shell could not become the program.
 * @param program - Path of the program.
 * @param exitCode - Exit code of the run.
 * @param stderr - Its standard error.
 * @returns The error, or undefined when the program itself ran.
 * @remarks The shell's words after its name are in the user's language, so only the name counts.
 */
export function guardedStartFailure(
  program: string,
  exitCode: number | null,
  stderr: string,
): Pick<ExecutionError, 'code' | 'message'> | undefined {
  if ((exitCode !== 1 && exitCode !== 126 && exitCode !== 127) || !stderr.startsWith(`${LAUNCH_NAME}: `)) return undefined;
  return exitCode === 127 || programMissing(program)
    ? { code: 'CLI_NOT_FOUND', message: `The CLI could not be started: ${program} or its interpreter was not found.` }
    : { code: 'PROCESS_ERROR', message: `The CLI could not be started: the system cannot execute ${program}.` };
}
