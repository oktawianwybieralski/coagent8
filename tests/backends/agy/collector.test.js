'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGeminiCollector } = require('../../../src/backends/agy/collector.ts');

function collect(...records) {
  const events = [];
  const collector = createGeminiCollector(event => events.push(event));
  for (const record of records) collector.line(JSON.stringify(record));
  return events.filter(event => event.type === 'tool_finished');
}

const step = (state, message) => ({
  type: 'step_update',
  step_update: {
    step_index: 1,
    state,
    step_type: 'tool',
    tool_name: 'run_command',
    tool_info: { name: 'run_command', ...(message === undefined ? {} : { error: { message } }) },
  },
});

test('agy collector keeps what a failed step says as one bounded, redacted line (#227)', () => {
  const key = `sk-${'a1B2'.repeat(8)}`;
  const failed = message => collect(step('ACTIVE'), step('ERROR', message))[0];
  assert.equal(
    failed(`lookup failed ${key.slice(0, 8)}\u001b[0m${key.slice(8)}\nprivate-second-line`).reason,
    'lookup failed sk-***[REDACTED]***',
  );
  assert.ok(Buffer.byteLength(failed('word '.repeat(5000)).reason) <= 300);
  assert.equal(failed(undefined).reason, 'step state ERROR');
  assert.equal(failed('\nprivate command output').reason, 'step state ERROR');
  assert.equal(collect(step('ACTIVE'), step('DONE'))[0].reason, undefined);
});

test('agy collector names a denial without the command it denied (#227)', () => {
  const failed = message => collect(step('ACTIVE'), step('ERROR', message))[0].reason;
  assert.equal(
    failed('permission check failed for unsandboxed "private-command": user denied permission to run command:\nprivate-command'),
    'denied by the headless permission check',
  );
  assert.equal(
    failed('permission check failed for write_file "/private": Permission denied. Matches user-configured deny rule.'),
    'denied by a deny rule or a pre-tool hook',
  );
});

test('agy collector keeps the reason of a failed tool_result of the earlier protocol (#227)', () => {
  const use = { type: 'tool_use', tool_id: 't1', tool_name: 'read_file' };
  const failed = extra => collect(use, { type: 'tool_result', tool_id: 't1', status: 'error', ...extra })[0].reason;
  assert.equal(failed({ error: { message: 'file not found' } }), 'file not found');
  assert.equal(failed({}), 'status error');
  assert.equal(failed({ error: '\nprivate command output' }), 'status error');
});
