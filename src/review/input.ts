/**
 * Input completeness and identity for review approval.
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import { collectGitScope, createGitAnswers, snapshotId, type GitScopeInfo } from '../workspace/git.js';
import type { ReviewGateContext } from './gate.js';
import type { TimingTracer, BackendReadContext } from '../contracts/execution.js';

function isTimingTracer(val: unknown): val is TimingTracer {
  return typeof val === 'object' && val !== null && 'startPhase' in val && typeof (val as TimingTracer).startPhase === 'function';
}

function isAbortSignal(val: unknown): val is AbortSignal {
  return typeof val === 'object' && val !== null && ('addEventListener' in val || 'aborted' in val);
}

function isBackendReadContext(val: unknown): val is BackendReadContext {
  return typeof val === 'object' && val !== null && !isTimingTracer(val) && !isAbortSignal(val);
}

/** Captures review input together with the live workspace used for direct file reads. */
export async function collectReviewInput(
  scope: string | undefined,
  cwd: string,
  signalOrContext?: AbortSignal | null | BackendReadContext,
  tracerOrContext?: TimingTracer | BackendReadContext,
  optionsContext?: BackendReadContext,
) {
  let signal: AbortSignal | null = null;
  let tracer: TimingTracer | undefined = undefined;
  let context: BackendReadContext | undefined = undefined;

  if (isAbortSignal(signalOrContext)) {
    signal = signalOrContext;
  } else if (isBackendReadContext(signalOrContext)) {
    context = signalOrContext;
    signal = context.abortSignal ?? null;
  }

  if (isTimingTracer(tracerOrContext)) {
    tracer = tracerOrContext;
  } else if (isBackendReadContext(tracerOrContext)) {
    context = tracerOrContext;
    if (!signal) signal = context.abortSignal ?? null;
  }

  if (optionsContext) {
    context = optionsContext;
    if (!signal) signal = context.abortSignal ?? null;
  }

  if (signal && !context) {
    context = { abortSignal: signal };
  }

  const span = tracer?.startPhase('git_collection');
  try {
    // Staged changes and the work tree around them are one state, so a question both ask has one answer.
    const answers = createGitAnswers(cwd, signal, context);
    const info = await collectGitScope(scope, cwd, signal, context, answers);
    // A committed scope is its commits, read in a snapshot of them: the work tree beside it is no
    // part of the reviewed state (#281). Staged changes are reviewed with the work tree around them.
    const working =
      info.type === 'uncommitted'
        ? info
        : info.type === 'staged'
          ? await collectGitScope('uncommitted', cwd, signal, context, answers)
          : undefined;
    const identity = await snapshotId(info, cwd, signal, context, answers);
    const workingIdentity = working ? await snapshotId(working, cwd, signal, context, answers) : undefined;
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          identity,
          base: info.base,
          head: info.head,
          workingIdentity,
          diff: info.diff,
          // The text above is trimmed; this binds what Git gave, whitespace at its ends included.
          diffDigest: info.diffDigest,
          workingDiffDigest: working?.diffDigest,
          workspace: working?.diff,
          changedPaths: info.changedPaths,
          // Named to the reviewer, so a change to one is a different review.
          generatedPaths: info.generatedPaths,
          generatedIds: info.generatedIds,
          // The exact bytes of untracked text files, which the decoded diff text may not keep.
          untrackedIds: info.untrackedIds,
          workingUntrackedIds: working?.untrackedIds,
          workingGeneratedIds: working?.generatedIds,
          omissions: [...info.omissions, ...(working?.omissions ?? [])],
          // Binary contents are not in the diff text; their identities bind the snapshot to them.
          binaryFiles: info.binaryFiles,
          workingBinaryFiles: working?.binaryFiles,
        }),
      )
      .digest('hex');
    const reviewGateContext: ReviewGateContext = {
      expectedSnapshot: `${identity}#${digest}`,
      inputComplete: info.inputComplete && (working?.inputComplete ?? true),
      ...(info.binaryFiles.length ? { unreviewedBinaryFiles: info.binaryFiles.length } : {}),
      ...(info.changedPathsCut ? { binaryListCut: true } : {}),
      requiredChecks: proseOnly(info) ? [] : ['typecheck', 'tests'],
      // Generated files are part of the change too: a denied read of one blocks like any other.
      requiredFiles: [...info.changedPaths, ...info.generatedPaths],
      workspaceRoot: cwd,
    };
    return { info, context: reviewGateContext };
  } finally {
    span?.end();
  }
}

export function proseOnly(info: GitScopeInfo): boolean {
  // Generated files are part of the change too: a lockfile alone is no prose.
  return [...info.changedPaths, ...info.generatedPaths].every(file => /\.md$/i.test(file));
}
