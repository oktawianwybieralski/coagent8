/**
 * Bounded stdio probes for installation; owns the process it starts and awaits its teardown.
 * @packageDocumentation
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveCliCommand } from '../execution/cli-resolver.js';
import { launch, terminateProcessTree } from '../execution/process.js';
import { createLineDecoder } from '../execution/runtime/stream.js';

/** How long a stopped probe's exit is waited for before its end counts as unconfirmed. */
const EXIT_CONFIRM_MS = 2000;

/** Narrows an untrusted protocol/configuration value to an object. */
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
  return value as Record<string, unknown>;
}

/**
 * Starts a probe with bounded output and requests, and awaits teardown on every exit.
 * @param command - Executable or supported shim; no command text is parsed by a shell.
 * @param args - Host/server arguments, without credentials in diagnostics.
 * @param operation - Requests to issue after process startup.
 * @param options - Effective local environment, working directory, request deadline, `onEnded`,
 * which gets the started process's PID after teardown only when its exit was observed and must not
 * throw, and `explain`, which reads a failed process's own reason from its standard error.
 * @returns The operation result after owned process cleanup.
 * @throws On malformed output, request deadline, process failure, or protocol errors.
 */
export async function withStdioRpc<T>(
  command: string,
  args: string[],
  operation: (rpc: {
    request: (method: string, params: unknown) => Promise<unknown>;
    notify: (method: string, params?: unknown) => void;
  }) => Promise<T>,
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
    onEnded?: (pid: number) => void;
    explain?: (stderr: string) => string | undefined;
  } = {},
): Promise<T> {
  const resolved = resolveCliCommand(command, options);
  const proc = launch(
    resolved.command,
    [...resolved.argsPrefix, ...args],
    options.cwd ?? process.cwd(),
    options.env ?? process.env,
  ) as ChildProcessWithoutNullStreams;
  const exited = new Promise<boolean>(resolve => proc.once('exit', () => resolve(true)));
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  let next = 1;
  let failure: Error | undefined;
  let closing = false;
  let bytes = 0;
  function fail(message: string) {
    failure ||= new Error(message);
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(failure);
    }
    pending.clear();
    proc.stdin.destroy();
  }
  const decoder = createLineDecoder(line => {
    const message = object(JSON.parse(line));
    if (message.id == null) return;
    if (typeof message.id !== 'number' || !pending.has(message.id)) throw new Error('Unexpected response.');
    const item = pending.get(message.id)!;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error != null || !Object.hasOwn(message, 'result')) item.reject(new Error('Host rejected the probe request.'));
    else item.resolve(message.result);
  });
  proc.stdout.on('data', (chunk: Buffer) => {
    try {
      bytes += chunk.length;
      if (bytes > 512 * 1024) throw new Error('Probe output exceeds the byte limit.');
      decoder.push(chunk);
    } catch {
      fail('Malformed or oversized probe output.');
    }
  });
  let diagnostics = '';
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
  proc.stderr.on('data', (chunk: Buffer) => {
    if (diagnostics.length < 4096) diagnostics += chunk.toString('utf8');
    bytes += chunk.length;
    if (bytes > 512 * 1024) fail('Probe output exceeds the byte limit.');
  });
  proc.stdout.on('end', () => {
    try {
      decoder.finish();
    } catch {
      fail('Malformed probe output.');
    }
  });
  proc.on('error', () => fail('Probe process could not start.'));
  proc.stdin.on('error', () => fail('Probe input closed unexpectedly.'));
  proc.on('exit', () => {
    if (!closing) fail('Probe process exited before completion.');
  });
  const deadline = setTimeout(() => fail('Probe deadline exceeded.'), options.timeoutMs ?? 30_000);
  const send = (value: unknown) => {
    if (failure) throw failure;
    proc.stdin.write(JSON.stringify(value) + '\n');
  };
  /** The process's own reason, which says more than a protocol failure after its end. */
  const explained = async (cause: unknown): Promise<unknown> => {
    if (!options.explain) return cause;
    // The exit is reported before the last of standard error is read.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>(resolve => (timer = setTimeout(resolve, 1_000)))]);
    clearTimeout(timer);
    const reason = options.explain(diagnostics);
    return reason ? new Error(reason) : cause;
  };
  let result: T;
  let failed: { error: unknown } | undefined;
  try {
    result = await operation({
      request(method, params) {
        if (failure) return Promise.reject(failure);
        if (pending.size >= 8) return Promise.reject(new Error('Too many pending probe requests.'));
        return new Promise((resolve, reject) => {
          const id = next++;
          const timer = setTimeout(() => fail('Probe request timed out.'), options.timeoutMs ?? 30_000);
          pending.set(id, { resolve, reject, timer });
          try {
            send({ jsonrpc: '2.0', id, method, params });
          } catch {
            fail('Probe request could not be sent.');
          }
        });
      },
      notify(method, params) {
        send({ jsonrpc: '2.0', method, params });
      },
    });
  } catch (error) {
    failed = { error };
  } finally {
    clearTimeout(deadline);
    closing = true;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('Probe closed.'));
    }
    pending.clear();
    await terminateProcessTree(proc);
    // A forced stop can return before the process is gone.
    if (options.onEnded && proc.pid) {
      let wait: NodeJS.Timeout | undefined;
      const unconfirmed = new Promise<boolean>(resolve => (wait = setTimeout(resolve, EXIT_CONFIRM_MS, false)));
      if (await Promise.race([exited, unconfirmed])) options.onEnded(proc.pid);
      clearTimeout(wait);
    }
    try {
      decoder.finish();
    } catch {
      fail('Malformed probe output.');
    }
  }
  if (failed || failure) throw await explained(failed ? failed.error : failure);
  return result!;
}
