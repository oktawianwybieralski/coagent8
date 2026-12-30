'use strict';

/** Snapshots as the reader gives them, for tests of the views of the live panel. */
const entry = (id, overrides = {}) => ({
  kind: 'task',
  id,
  dataDir: '~/.coagent8',
  sessionHandle: 'syn_sess_0123456789abcdef',
  role: 'delegate',
  backend: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'high',
  state: 'running',
  workspace: '/work/project',
  startedAt: new Date(0).toISOString(),
  finishedAt: null,
  elapsedMs: 65_000,
  progress: 'tool started: shell',
  usage: null,
  cost: null,
  children: [],
  ...overrides,
});

const snapshot = (overrides = {}) => ({
  version: 1,
  generatedAt: new Date(0).toISOString(),
  workspace: null,
  sources: [{ dataDir: '~/.coagent8', warnings: [] }],
  roots: [],
  tasks: [],
  turns: [],
  ...overrides,
});

module.exports = { entry, snapshot };
