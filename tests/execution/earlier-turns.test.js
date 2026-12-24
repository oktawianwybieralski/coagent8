const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withEarlierWarnings } = require('../../src/execution/earlier-turns.ts');
const { UNCONFIRMED_TREE_WARNING } = require('../../src/execution/controller.ts');

test('the unconfirmed process tree of an earlier turn stays current, outside the cap (#407)', () => {
  const adapter = ['A1', 'A2', 'A3', 'A4', 'A5'];
  const marked = adapter.map(warning => `Earlier turn: ${warning}`);
  const second = withEarlierWarnings([...adapter, UNCONFIRMED_TREE_WARNING], { warnings: [] });
  assert.deepEqual(second.warnings, [UNCONFIRMED_TREE_WARNING, ...marked]);
  const third = withEarlierWarnings(second.warnings, { warnings: ['B'] });
  assert.deepEqual(third.warnings, [
    'B',
    UNCONFIRMED_TREE_WARNING,
    'Earlier turn: A1',
    'Earlier turn: A2',
    'Earlier turn: A3',
    'Earlier turn: A4',
    'Earlier turn: A5',
  ]);
  const repeated = withEarlierWarnings(second.warnings, { warnings: [UNCONFIRMED_TREE_WARNING] });
  assert.deepEqual(repeated.warnings, [UNCONFIRMED_TREE_WARNING, ...marked]);
});
