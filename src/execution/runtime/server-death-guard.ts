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

/** Name of the shell in its own messages, which tells a failed start from output of the program. */
const LAUNCH_NAME = 'coagent8-launch';

// The pipe is the signal because the system closes it however the server ends; a line on it is a
// normal end. The second fork leaves the program no child it did not start. The guard gives up the
// program's streams and directory, or their users would wait for it. It ignores the SIGTERM it sends
// to its own group, and SIGKILL then ends it with what is left. PATH may lack the system's `sleep`.
const GUARD_SCRIPT = `( (
trap '' TERM HUP INT
cd /
exec 0<&3 3<&- >/dev/null 2>&1
read -r line && exit 0
PATH="$PATH:/usr/bin:/bin"
kill -s TERM 0
i=0
while [ $i -lt 10 ] && sleep 1 && kill -s 0 $$; do i=$((i+1)); done
kill -s KILL 0
) & )
exec 3<&-
exec "$@"`;

/**
 * The command line that starts a program with its guard.
 * @param command - Absolute path of the program.
 * @param args - Its arguments.
 * @param env - Its environment.
 * @returns The shell and its arguments, or undefined when the program must start without a guard.
 * @remarks
 * dash and busybox drop variables whose names are not identifiers (`a-b`, `BASH_FUNC_x%%`). bash keeps
 * them, and `-p` stops it from running `BASH_ENV` or importing functions. Without bash such an
 * environment starts unguarded, since a program that misses variables fails for no visible reason.
 * As process 1 this server would inherit the ended guards and never reap them.
 */
export function guardedCommand(command: string, args: string[], env: NodeJS.ProcessEnv): { command: string; args: string[] } | undefined {
  if (process.pid === 1) return undefined;
  const program = ['-c', GUARD_SCRIPT, LAUNCH_NAME, command, ...args];
  if (fs.existsSync('/bin/bash')) return { command: '/bin/bash', args: ['-p', ...program] };
  const keepsEnvironment = Object.keys(env).every(name => env[name] === undefined || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  return keepsEnvironment && fs.existsSync('/bin/sh') ? { command: '/bin/sh', args: program } : undefined;
}

/**
 * Recognizes that the shell could not become the program.
 * @param exitCode - Exit code of the run.
 * @param stderr - Its standard error.
 * @returns The error, or undefined when the program itself ran.
 */
export function guardedStartFailure(exitCode: number | null, stderr: string): Pick<ExecutionError, 'code' | 'message'> | undefined {
  if (exitCode !== 126 && exitCode !== 127) return undefined;
  const reason = new RegExp(`^${LAUNCH_NAME}: (?:exec: )?(?:(?:line )?\\d+: )?(?:exec: )?(.+)`).exec(stderr)?.[1];
  if (!reason) return undefined;
  const missing = exitCode === 127 || /No such file/.test(reason);
  return { code: missing ? 'CLI_NOT_FOUND' : 'PROCESS_ERROR', message: `The CLI could not be started: ${reason}` };
}
