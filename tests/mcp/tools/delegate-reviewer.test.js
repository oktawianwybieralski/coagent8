require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixtureRepo } = require('../../helpers/fixture-repo.cjs');
const { finishedTask } = require('../../helpers/task-case.cjs');

// #325: the loop's reviewer by list price. The CLIs are stubbed adapters; prices come from a local list.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-reviewer-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
const priceFile = path.join(tempDir, 'prices.json');
const listed = {
  'worker-a': 10,
  'strong-a': 15,
  'equal-a': 10,
  'weak-a': 1,
  'weaker-a': 0.5,
  'costly-a': 25,
  'costly-b': 25,
  'asked-a': 15,
  'denied-a': 15,
  'near-a': 11,
  'asked-b': 11,
};
const writePrices = prices =>
  fs.writeFileSync(
    priceFile,
    JSON.stringify({ data: Object.entries(prices).map(([id, usd]) => ({ id: `lab/${id}`, pricing: { completion: String(usd / 1e6) } })) }),
  );
writePrices(listed);
process.env.coagent8_PRICES_URL = priceFile;
// A model without a price, or at 20 USD or more, is asked for, and a review turn has no form to ask on.
fs.mkdirSync(process.env.coagent8_DIR, { recursive: true });
fs.writeFileSync(
  path.join(process.env.coagent8_DIR, 'config.json'),
  JSON.stringify({
    governance: { models: { allow: ['mystery-a', 'other-b', 'costly-b'], ask: ['asked-a', 'asked-b'], deny: ['denied-a'] } },
  }),
);

const { orderReviewers, reviewerStrength } = require('../../../src/models/reviewer-order.ts');
const { createReviewerChoice } = require('../../../src/execution/reviewer-choice.ts');
const { reviewOnAnotherBackend } = require('../../../src/execution/loop.ts');
const { ApprovalRequiredError, ToolError } = require('../../../src/contracts/error.ts');
const { withEarlierWarnings } = require('../../../src/execution/earlier-turns.ts');
const { resolveBackend, setCallerProvider } = require('../../../src/execution/routing.ts');
const { loadConfig, saveConfig } = require('../../../src/config.ts');
const { recordQuotaCooldown, resetQuotaCooldown } = require('../../../src/backends/availability.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { readPrices } = require('../../../src/models/prices.ts');
const { createExecutionBudget } = require('../../../src/execution/runtime/budget.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');

test.after(() => stopActiveDelegations());

test('reviewers are ordered by strength, then away from the client CLI', () => {
  const rows = [
    // [case, worker's price, candidates, client CLI, groups]
    ['stronger, the client CLI and weaker', 10, { codex: 15, claude: 1, agy: 12 }, 'codex', [['agy'], ['codex'], ['claude']]],
    ['an equal price is not weaker', 10, { claude: 9.99, agy: 10 }, null, [['agy'], ['claude']]],
    ['both strong keep their order in one group', 10, { agy: 20, claude: 10 }, null, [['agy', 'claude']]],
    ['unknown before weaker', 10, { claude: 1, agy: null }, null, [['agy'], ['claude']]],
    ['strong client CLI before unknown', 10, { claude: null, agy: 11 }, 'agy', [['agy'], ['claude']]],
    ['unknown client CLI before weaker', 10, { claude: null, agy: 1 }, 'claude', [['claude'], ['agy']]],
    ['unknown: the client CLI last', 10, { claude: null, agy: null }, 'agy', [['claude'], ['agy']]],
    ['weaker: the client CLI last', 10, { claude: 1, agy: 2 }, 'claude', [['agy'], ['claude']]],
    ['an unknown worker price makes all unknown', null, { claude: 1, agy: 100 }, null, [['claude', 'agy']]],
    ['no candidate', 10, {}, null, []],
  ];
  for (const [name, worker, prices, caller, groups] of rows) {
    const candidates = Object.entries(prices).map(([id, price]) => ({ id, price }));
    assert.deepEqual(orderReviewers(worker, candidates, caller), groups, name);
  }
  // #565: behind everyone who can run, in the same order.
  const signedOut = [
    { id: 'codex', price: 15, signedOut: true },
    { id: 'claude', price: 1, signedOut: true },
    { id: 'agy', price: 1, signedOut: false },
  ];
  assert.deepEqual(orderReviewers(10, signedOut, 'agy'), [['agy'], ['codex'], ['claude']]);
  assert.equal(reviewerStrength(10, 10), 'not-weaker');
  assert.equal(reviewerStrength(null, 10), 'unknown');
  assert.equal(reviewerStrength(10, null), 'unknown');
});

const FINDING = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: BLOCKED\nReviewed: a.ts\n[P1] a.ts:1\nProblem: wrong\nCHECKS: not run';
const READY = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: a.ts\nCHECKS: not run by the reviewer';

const WORKER = { provider: 'codex', result: { model: 'worker-a' }, warnings: [] };

/** Ends a cooldown as a turn that started after it would. */
const endCooldown = id => resetQuotaCooldown(id, Date.now() + 1);

let catalogs = 0;

/**
 * Replaces the three CLIs; each runs the model it is given, `models[id]` by default, and a reviewing one
 * answers with the next of `answers`. `listed` names the models a CLI lists; `onReview` runs in each review.
 */
async function withClis(models, run, { answers = [], limited = [], listModels = {}, listed: lists = {}, onReview, authStatus = {} } = {}) {
  const originals = { ...adapterRegistry };
  const reviews = [];
  const turns = [];
  // A stored catalog belongs to an installation, which this path tells apart.
  const configPath = path.join(tempDir, `cli-${++catalogs}.toml`);
  let written = 0;
  let repo;
  for (const [index, id] of ['codex', 'claude', 'agy'].entries()) {
    adapterRegistry[id] = {
      id,
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        configPath,
        authStatus: authStatus[id],
        config: { defaultModel: models[id] },
      }),
      ...(listModels[id] ? { listModels: listModels[id] } : {}),
      ...(lists[id]
        ? { listModels: async () => ({ source: 'fixture', models: lists[id].map(model => ({ id: model, efforts: [] })) }) }
        : {}),
      execute: async (prompt, options) => {
        const result = {
          status: 'completed',
          isError: false,
          truncated: false,
          continuationAvailable: true,
          nativeSessionId: `${index + 1}1111111-2222-3333-4444-555555555555`,
          model: options.model,
        };
        if (!prompt.includes('Review this change:')) {
          fs.writeFileSync(path.join(repo, 'a.ts'), `export const a = ${++written + 1};\n`);
          return { ...result, output: 'done' };
        }
        reviews.push(id);
        turns.push(`${options.model} on ${id}${options.nativeSessionId ? ', resumed' : ''}`);
        await onReview?.(reviews.length);
        if (limited.includes(id)) {
          return { ...result, status: 'failed', isError: true, output: '', error: { code: 'RATE_LIMITED', message: 'limit' } };
        }
        return { ...result, output: answers.shift() ?? READY };
      },
    };
  }
  try {
    const consent = { askConsent: async () => ({ approved: true, remember: false }) };
    const report = async (outcome, mode) => {
      const taskHandle = outcome.structuredContent?.taskHandle;
      const text = mode === 'async' ? (await finishedTask(taskHandle)).result.text : outcome.content.map(part => part.text).join('\n');
      return { taskHandle, text, warnings: text.split('\n').filter(line => /^Warning: .*reviewer/.test(line)) };
    };
    return await run({
      reviews,
      turns,
      delegate: async (args = {}) => {
        repo = fixtureRepo(tempDir);
        const request = { task: 'Change it', backend: 'codex', loop: true, mode: 'sync', ...args };
        return report(await handleDelegate(request, repo, null, null, consent), request.mode);
      },
      send: async taskHandle =>
        report(await handleSession({ action: 'send', task_handle: taskHandle, message: 'Once more' }, repo, consent), 'async'),
    });
  } finally {
    Object.assign(adapterRegistry, originals);
  }
}

for (const [name, models, reviewer] of [
  ['the stronger backend', { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' }, 'claude'],
  ['a backend of an equal price', { codex: 'worker-a', claude: 'weak-a', agy: 'equal-a' }, 'agy'],
]) {
  test(`${name} reviews, without a warning`, async () => {
    await withClis(models, async ({ reviews, delegate }) => {
      const { text, warnings } = await delegate();
      assert.match(text, new RegExp(`^Review: READY by ${reviewer}`, 'm'));
      assert.deepEqual(reviews, [reviewer]);
      assert.deepEqual(warnings, []);
    });
  });
}

test('when only weaker backends remain, one reviews and the result warns once over two rounds', async () => {
  // The writer's own model is the strongest, and it never reviews.
  const models = { codex: 'worker-a', claude: 'weak-a', agy: 'weaker-a' };
  await withClis(
    models,
    async ({ reviews, delegate }) => {
      const { text, warnings } = await delegate();
      assert.match(text, /^Loop by CoAgent8: passed, 1 fix round\(s\)\./m);
      assert.equal(reviews.length, 2);
      const [reviewer] = reviews;
      assert.notEqual(reviewer, 'codex');
      assert.deepEqual(reviews, [reviewer, reviewer]);
      assert.deepEqual(warnings, [
        `Warning: The loop reviewer, ${models[reviewer]} on ${reviewer}, is weaker than the worker, worker-a on codex: it has the lower list price for output tokens.`,
      ]);
    },
    { answers: [FINDING, READY] },
  );
});

test('a reviewer of unknown strength is preferred to a weaker one, and the warning says it is unknown', async () => {
  await withClis({ codex: 'worker-a', claude: 'weak-a', agy: 'mystery-a' }, async ({ reviews, delegate }) => {
    const { warnings } = await delegate();
    assert.deepEqual(reviews, ['agy']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unknown whether the loop reviewer, mystery-a on agy, is as strong as the worker, worker-a on codex/);
  });
});

test("an unknown price of the worker's model makes every reviewer unknown", async () => {
  await withClis({ codex: 'mystery-a', claude: 'strong-a', agy: 'weak-a' }, async ({ delegate }) => {
    const { warnings } = await delegate();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unknown whether .* worker, mystery-a on codex/);
  });
});

test('a catalog that cannot be read makes that backend unknown, not a failure', async () => {
  const listModels = {
    claude: async () => {
      throw new Error('no catalog');
    },
  };
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' },
    async () => {
      const choice = createReviewerChoice(WORKER, null);
      // Unknown, so preferred to the weaker agy.
      assert.equal(await choice.pick(new Set(['codex'])), 'claude');
      assert.match(choice.warn({ warnings: [] }, 'claude').warnings[0], /unknown whether the loop reviewer, an unknown model on claude/);
    },
    { listModels },
  );
});

test('a cancellation while a model is read ends the choice', async () => {
  const controller = new AbortController();
  const listModels = {
    claude: () => {
      controller.abort();
      return new Promise(() => {});
    },
  };
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' },
    async () => {
      const choice = createReviewerChoice(WORKER, null);
      await assert.rejects(choice.pick(new Set(['codex']), { abortSignal: controller.signal }), err => err.code === 'ABORTED');
    },
    { listModels },
  );
});

test('the warning stands once, also after a turn marked it as earlier, and goes with a strong judge', async () => {
  await withClis({ codex: 'worker-a', claude: 'weak-a', agy: 'strong-a' }, async () => {
    const choice = createReviewerChoice(WORKER, null);
    assert.equal(await choice.pick(new Set(['codex'])), 'agy');
    assert.equal(await choice.pick(new Set(['codex', 'agy'])), 'claude');
    const first = choice.warn({ warnings: ['other'] }, 'claude');
    assert.equal(first.warnings.length, 2);
    const later = withEarlierWarnings(first.warnings, { warnings: [] });
    assert.deepEqual(choice.warn(later, 'claude').warnings, ['Earlier turn: other', first.warnings[1]]);
    assert.deepEqual(choice.warn(later, 'agy').warnings, ['Earlier turn: other']);
  });
});

test('a reviewer out of quota gives way to the next in the order', async () => {
  await withClis(
    { codex: 'worker-a', claude: 'weak-a', agy: 'strong-a' },
    async ({ reviews, delegate }) => {
      const { text, warnings } = await delegate();
      assert.deepEqual(reviews, ['agy', 'claude']);
      assert.match(text, /^Review: READY by claude/m);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /weak-a on claude, is weaker/);
    },
    { limited: ['agy'] },
  );
});

test('a group whose quota is used up gives way to the next group', async () => {
  await withClis({ codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' }, async () => {
    await endCooldown('agy');
    await recordQuotaCooldown('claude', 60 * 60 * 1000, 'limit');
    const config = loadConfig();
    try {
      for (const strategy of ['fixed', 'smart_quota']) {
        const chosen = await resolveBackend('auto', {
          config: { ...config, routing: { ...config.routing, strategy } },
          order: async () => [['claude'], ['agy']],
        });
        assert.equal(chosen.id, 'agy', strategy);
      }
    } finally {
      await endCooldown('claude');
    }
  });
});

test('the configured default leads its group unless its quota is used up', async () => {
  await withClis({ codex: 'worker-a', claude: 'strong-a', agy: 'equal-a' }, async () => {
    const config = { ...loadConfig(), defaultBackend: 'claude' };
    const choose = groups => resolveBackend('auto', { config, order: async () => groups });
    await endCooldown('agy');
    await endCooldown('claude');
    assert.equal((await choose([['agy', 'claude']])).id, 'claude');
    await recordQuotaCooldown('claude', 60 * 60 * 1000, 'limit');
    try {
      assert.equal((await choose([['agy', 'claude']])).id, 'agy', 'the rest of its group comes next');
      assert.equal((await choose([['claude'], ['agy']])).id, 'agy', 'then the next group');
      await assert.rejects(choose([['claude']]), { code: 'RATE_LIMITED' });
      // Also when nothing but it may be chosen, with a default and without one.
      for (const defaultBackend of ['claude', undefined]) {
        const eligible = async id => (id === 'claude' ? undefined : new ToolError('CLI_NOT_FOUND', id));
        const only = resolveBackend('auto', { config: { ...config, defaultBackend }, eligible, order: async pool => [pool] });
        await assert.rejects(only, { code: 'RATE_LIMITED' }, String(defaultBackend));
      }
    } finally {
      await endCooldown('claude');
    }
  });
});

const allowList = 'An entry in governance.models.allow (VS Code: CoAgent8: Manage Model Approvals) permits it';
const askList = 'It is on governance.models.ask (VS Code: CoAgent8: Manage Model Approvals), which wins over allow';

for (const [model, way] of [
  ['costly-a', allowList],
  ['asked-a', askList],
]) {
  test(`a stronger reviewer whose ${model} needs approval is passed over, and the result says so once`, async () => {
    await withClis(
      { codex: 'worker-a', claude: model, agy: 'weak-a' },
      async ({ reviews, delegate }) => {
        await endCooldown('agy');
        const { text, warnings } = await delegate();
        assert.match(text, /^Loop by CoAgent8: passed, 1 fix round\(s\)\./m);
        assert.deepEqual(reviews, ['agy', 'agy'], 'the model that needs approval ran no turn');
        assert.match(warnings[0], /weak-a on agy, is weaker/);
        assert.deepEqual(warnings.slice(1), [
          `Warning: Model '${model}' on claude was passed over as the loop reviewer: it needs the user's approval. ${way}; never change that setting yourself.`,
        ]);
      },
      { answers: [FINDING, READY] },
    );
  });
}

test('a denied model is passed over too, without a word on approval', async () => {
  await withClis({ codex: 'worker-a', claude: 'denied-a', agy: 'weak-a' }, async ({ reviews, delegate }) => {
    await endCooldown('agy');
    const { warnings } = await delegate();
    assert.deepEqual(reviews, ['agy']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /weak-a on agy, is weaker/);
  });
});

test('a strong reviewer after a preferred one that needs approval brings no warning', async () => {
  // Both are strong, and the client's own CLI comes second.
  setCallerProvider('agy');
  try {
    await withClis({ codex: 'worker-a', claude: 'costly-a', agy: 'strong-a' }, async ({ reviews, delegate }) => {
      await endCooldown('agy');
      const { text, warnings } = await delegate();
      assert.match(text, /^Review: READY by agy/m);
      assert.deepEqual(reviews, ['agy']);
      assert.deepEqual(warnings, []);
    });
  } finally {
    setCallerProvider(null);
  }
});

test('when every backend left needs approval, the loop asks for the preferred one', async () => {
  // The stronger claude before the unpriced agy.
  await withClis({ codex: 'worker-a', claude: 'costly-a', agy: 'mystery-z' }, async ({ reviews, delegate }) => {
    const { text, warnings } = await delegate();
    assert.match(text, /^Loop by CoAgent8: needs_input, 0 fix round\(s\)\./m);
    assert.match(text, /^Model 'costly-a' needs the user's approval/m);
    assert.doesNotMatch(text, /mystery-z/);
    assert.deepEqual(reviews, []);
    assert.deepEqual(warnings, []);
  });
});

test('a strong model the user allowed reviews', async () => {
  await withClis({ codex: 'worker-a', claude: 'costly-b', agy: 'weak-a' }, async ({ reviews, delegate }) => {
    const { warnings } = await delegate();
    assert.deepEqual(reviews, ['claude']);
    assert.deepEqual(warnings, []);
  });
});

test('a reviewer passed over for approval is not tried in a later review, and a stopped call ends at once', async () => {
  const needsApproval = new Map();
  const tried = [];
  const limited = { result: { error: { code: 'RATE_LIMITED' } } };
  const pick = async excluded => {
    const next = ['claude', 'agy'].find(id => !excluded.has(id));
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const run = agy => async backend => {
    tried.push(backend);
    if (backend === 'claude') throw new ApprovalRequiredError('costly-a', false, 'approve costly-a');
    return agy;
  };
  const judged = { result: {} };
  assert.equal(await reviewOnAnotherBackend('codex', pick, run(judged), needsApproval), judged);
  await assert.rejects(reviewOnAnotherBackend('codex', pick, run(limited), needsApproval), /approve costly-a/);
  assert.deepEqual(tried, ['claude', 'agy', 'agy']);
  for (const code of ['ABORTED', 'TIMEOUT']) {
    await assert.rejects(
      reviewOnAnotherBackend('codex', pick, async () => {
        throw new ToolError(code, 'stopped');
      }),
      err => err.code === code,
    );
  }
});

test('a reviewer without a model it can run gives way to the next, and is named when none is left', async () => {
  const left = ['claude', 'agy'];
  const judged = { result: {} };
  const pick = async excluded => {
    const next = left.find(id => !excluded.has(id));
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const run = async backend => {
    if (backend === 'claude') throw new ToolError('MODEL_UNAVAILABLE', 'no model for claude');
    return judged;
  };
  assert.equal(await reviewOnAnotherBackend('codex', pick, run), judged);
  left.pop();
  await assert.rejects(reviewOnAnotherBackend('codex', pick, run), /no model for claude/);
});

// #564: the price limit of the call holds for its reviewer.

const LIMIT = { output_price_below: 12 };

for (const mode of ['sync', 'async']) {
  test(`the reviewer runs a model below the limit in every round (${mode})`, async () => {
    await withClis(
      { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' },
      async ({ turns, delegate }) => {
        await endCooldown('agy');
        const { text, warnings } = await delegate({ ...LIMIT, mode });
        assert.match(text, /^Loop by CoAgent8: passed, 1 fix round\(s\)\./m);
        assert.deepEqual(turns, ['near-a on claude', 'near-a on claude, resumed']);
        assert.deepEqual(warnings, []);
      },
      { answers: [FINDING, READY], listed: { claude: ['strong-a', 'near-a'] } },
    );
  });
}

test('a task that a message continues keeps the limit for its reviewer', async () => {
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' },
    async ({ turns, delegate, send }) => {
      const { taskHandle } = await delegate({ ...LIMIT, mode: 'async' });
      const { text } = await send(taskHandle);
      assert.match(text, /^Loop by CoAgent8: passed/m);
      assert.deepEqual(turns, ['near-a on claude', 'near-a on claude']);
    },
    { listed: { claude: ['strong-a', 'near-a'] } },
  );
});

test('a backend without a model below the limit is passed over', async () => {
  await withClis({ codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' }, async ({ turns, delegate }) => {
    const { text, warnings } = await delegate(LIMIT);
    assert.match(text, /^Review: READY by agy/m);
    assert.deepEqual(turns, ['weak-a on agy']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /weak-a on agy, is weaker/);
  });
});

test('the order compares the models below the limit, not the defaults', async () => {
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'equal-a' },
    async ({ turns, delegate }) => {
      // The client's own CLI comes last among equally suited ones, so only the strength puts agy first.
      setCallerProvider('agy');
      try {
        const { warnings } = await delegate(LIMIT);
        assert.deepEqual(turns, ['equal-a on agy']);
        assert.deepEqual(warnings, []);
      } finally {
        setCallerProvider(null);
      }
    },
    { listed: { claude: ['strong-a', 'weak-a'] } },
  );
});

test('when no other backend has a model below the limit, the loop says why and nobody reviews', async () => {
  await withClis({ codex: 'worker-a', claude: 'strong-a', agy: 'costly-b' }, async ({ reviews, delegate }) => {
    const { text } = await delegate(LIMIT);
    assert.match(text, /^Loop by CoAgent8: needs_input, 0 fix round\(s\)\./m);
    assert.match(text, /'strong-a' costs 15 USD/);
    assert.match(text, /'costly-b' costs 25 USD/);
    assert.deepEqual(reviews, []);
  });
});

for (const [name, models] of [
  ['before', { codex: 'worker-a', claude: 'asked-b', agy: 'strong-a' }],
  ['after', { codex: 'worker-a', claude: 'strong-a', agy: 'asked-b' }],
]) {
  test(`a needed approval comes before the limit, ${name} the backend over it`, async () => {
    await withClis(models, async ({ reviews, delegate }) => {
      const { text } = await delegate(LIMIT);
      assert.match(text, /^Loop by CoAgent8: needs_input/m);
      assert.match(text, /^Model 'asked-b' needs the user's approval/m);
      assert.deepEqual(reviews, []);
    });
  });
}

for (const [name, lists, later, warning] of [
  ['another model of its backend in a new session', { claude: ['near-a', 'weak-a'] }, 'weak-a on claude', /weak-a on claude, is weaker/],
  ['the next backend when its own has none', {}, 'weaker-a on agy', /weaker-a on agy, is weaker/],
]) {
  test(`a reviewer whose model no longer meets the limit gives way to ${name}`, async () => {
    try {
      await withClis(
        { codex: 'worker-a', claude: 'near-a', agy: 'weaker-a' },
        async ({ turns, delegate }) => {
          const { text, warnings } = await delegate(LIMIT);
          assert.match(text, /^Loop by CoAgent8: passed, 1 fix round\(s\)\./m);
          assert.deepEqual(turns, ['near-a on claude', later]);
          assert.equal(warnings.length, 1);
          assert.match(warnings[0], warning);
        },
        {
          answers: [FINDING, READY],
          listed: lists,
          onReview: async count => {
            if (count > 1) return;
            writePrices({ ...listed, 'near-a': 14 });
            await readPrices({ fresh: true });
          },
        },
      );
    } finally {
      writePrices(listed);
      await readPrices({ fresh: true });
    }
  });
}

test('without a limit the reviewer runs the default of its backend', async () => {
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'weak-a' },
    async ({ turns, delegate }) => {
      await delegate();
      assert.deepEqual(turns, ['strong-a on claude']);
    },
    { listed: { claude: ['strong-a', 'near-a'] } },
  );
});

test('under a limit a backend whose models cannot be read does not review', async () => {
  const listModels = {
    claude: async () => {
      throw new ToolError('TIMEOUT', 'no catalog');
    },
  };
  await withClis(
    { codex: 'worker-a', claude: 'near-a', agy: 'weak-a' },
    async () => {
      const choice = createReviewerChoice(WORKER, null, 12);
      assert.equal(await choice.pick(new Set(['codex'])), 'agy');
      // The time of that read is not the time of the call.
      await assert.rejects(choice.pick(new Set(['codex', 'agy'])), err => err.code !== 'TIMEOUT' && /no catalog/.test(err.message));
    },
    { listModels },
  );
});

test('a call that ran out of time while the limit was checked ends as timed out', async () => {
  let now = 0;
  const budget = createExecutionBudget({ totalBudgetMs: 60_000, clock: () => now });
  const listModels = {
    claude: async () => {
      now = 120_000;
      return { source: 'fixture', models: [] };
    },
  };
  try {
    await withClis(
      { codex: 'worker-a', claude: 'strong-a', agy: 'strong-a' },
      async () => {
        const choice = createReviewerChoice(WORKER, null, 12);
        await assert.rejects(choice.pick(new Set(['codex']), { budget }), { code: 'TIMEOUT' });
      },
      { listModels },
    );
  } finally {
    budget.dispose();
  }
});

test('a price refusal of the review itself moves on, and comes after an approval when none is left', async () => {
  const pick = async excluded => {
    const next = ['claude', 'agy'].find(id => !excluded.has(id));
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const returned = { result: { error: { code: 'PRICE_LIMIT', message: 'too dear' } } };
  const limited = { result: { error: { code: 'RATE_LIMITED' } } };
  const judged = { result: {} };
  const thrown = async () => {
    throw new ToolError('PRICE_LIMIT', 'too dear');
  };
  const approval = async () => {
    throw new ApprovalRequiredError('asked-b', true, 'approve asked-b');
  };
  const review = (claude, agy) => reviewOnAnotherBackend('codex', pick, backend => (backend === 'claude' ? claude() : agy()));
  for (const refusal of [thrown, async () => returned]) {
    assert.equal(await review(refusal, async () => judged), judged);
    await assert.rejects(review(refusal, approval), /approve asked-b/);
    await assert.rejects(review(approval, refusal), /approve asked-b/);
  }
  assert.equal(
    await review(
      async () => returned,
      async () => limited,
    ),
    returned,
  );
  assert.equal(
    await review(
      async () => limited,
      async () => returned,
    ),
    returned,
  );
  await assert.rejects(
    review(thrown, async () => limited),
    { code: 'PRICE_LIMIT' },
  );
});

test('every reason for which a reviewer cannot run gives way, thrown or returned, and the first one is kept (#565)', async () => {
  const pick = async excluded => {
    const next = ['claude', 'agy'].find(id => !excluded.has(id));
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const judged = { result: {} };
  const ends = code => [
    async () => {
      throw new ToolError(code, `${code} of claude`);
    },
    async () => ({ result: { error: { code, message: `${code} of claude` } } }),
  ];
  for (const code of ['RATE_LIMITED', 'POLICY_DENIED', 'SANDBOX_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'AUTH_REQUIRED', 'PRICE_LIMIT']) {
    for (const end of ends(code)) {
      const notSignedIn = new Set();
      const review = last => reviewOnAnotherBackend('codex', pick, id => (id === 'claude' ? end() : last()), new Map(), notSignedIn);
      assert.equal(await review(async () => judged), judged, code);
      assert.deepEqual([...notSignedIn], code === 'AUTH_REQUIRED' ? ['claude'] : []);
      const last = await review(async () => ({ result: { error: { code: 'MODEL_UNAVAILABLE', message: 'of agy' } } })).catch(err => ({
        result: { error: err },
      }));
      assert.equal(last.result.error.message, `${code} of claude`);
    }
  }
  // An error of a review that did run is the answer, as before.
  const [thrown, returned] = ends('PROTOCOL_ERROR');
  await assert.rejects(reviewOnAnotherBackend('codex', pick, thrown), { code: 'PROTOCOL_ERROR' });
  assert.equal((await reviewOnAnotherBackend('codex', pick, returned)).result.error.code, 'PROTOCOL_ERROR');
});

test('a signed-out backend comes last, and is not named when its group comes later anyway (#565)', async () => {
  const rows = [
    // [case, models, sign-in, the picked one, the named ones]
    ['stronger but signed out', { claude: 'strong-a', agy: 'weak-a' }, { claude: 'unauthenticated' }, 'agy', ['claude']],
    ['weaker and signed out', { claude: 'weak-a', agy: 'strong-a' }, { claude: 'unauthenticated' }, 'agy', []],
    ['of unknown sign-in', { claude: 'strong-a', agy: 'weak-a' }, { claude: 'unknown' }, 'claude', []],
    ['of another value', { claude: 'strong-a', agy: 'weak-a' }, { claude: 'expired?' }, 'claude', []],
    ['both signed out', { claude: 'strong-a', agy: 'weak-a' }, { claude: 'unauthenticated', agy: 'unauthenticated' }, 'claude', []],
  ];
  await endCooldown('agy');
  await endCooldown('claude');
  for (const [name, models, authStatus, picked, named] of rows) {
    await withClis(
      { codex: 'worker-a', ...models },
      async () => {
        const choice = createReviewerChoice(WORKER, null);
        assert.equal(await choice.pick(new Set(['codex'])), picked, name);
        assert.deepEqual([...choice.notSignedIn], named, name);
        const text = choice.warn({ warnings: [] }, picked).warnings.join('\n');
        assert.equal(text.includes('claude: its sign-in check or the CLI itself says'), named.length > 0, name);
      },
      { authStatus },
    );
  }
});

test('a signed-out backend as strong as the configured default is named, with no reason for the choice (#565)', async () => {
  const { defaultBackend } = loadConfig();
  await saveConfig({ defaultBackend: 'agy' });
  await endCooldown('agy');
  await endCooldown('claude');
  try {
    // The default reviews with and without the sign-in of the other.
    for (const [claude, warnings] of [
      ['authenticated', []],
      [
        'unauthenticated',
        [
          'claude: its sign-in check or the CLI itself says that it is not signed in or that its account was refused, and the loop then prefers another reviewer. Only the user can sign in; doctor shows the state of each CLI.',
        ],
      ],
    ]) {
      await withClis(
        { codex: 'worker-a', claude: 'strong-a', agy: 'strong-a' },
        async () => {
          const choice = createReviewerChoice(WORKER, null);
          assert.equal(await choice.pick(new Set(['codex'])), 'agy', claude);
          assert.deepEqual(choice.warn({ warnings: [] }, 'agy').warnings, warnings);
        },
        { authStatus: { claude } },
      );
    }
  } finally {
    await saveConfig({ defaultBackend });
  }
});

test('a reviewer that judged and is refused in a later round is named beside the one that judges then (#565)', async () => {
  await endCooldown('agy');
  await endCooldown('claude');
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'equal-a' },
    async ({ reviews, delegate }) => {
      setCallerProvider('agy');
      try {
        const { text, warnings } = await delegate();
        assert.match(text, /^Review: READY by agy/m);
        assert.deepEqual(reviews, ['claude', 'claude', 'agy']);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /claude: its sign-in check or the CLI itself says/);
      } finally {
        setCallerProvider(null);
      }
    },
    {
      answers: [FINDING, READY],
      onReview: count => {
        if (count === 2) throw new ToolError('AUTH_REQUIRED', 'Not logged in');
      },
    },
  );
});

for (const [name, models, args, reason] of [
  ['needs approval', { claude: 'strong-a', agy: 'asked-a' }, {}, /^Model 'asked-a' needs the user's approval/m],
  ['is over the limit', { claude: 'near-a', agy: 'strong-a' }, LIMIT, /'strong-a' costs 15 USD/],
]) {
  test(`a reviewer that judged and is refused later is named also when the only other one ${name} (#565)`, async () => {
    await endCooldown('agy');
    await endCooldown('claude');
    await withClis(
      { codex: 'worker-a', ...models },
      async ({ reviews, delegate }) => {
        setCallerProvider('agy');
        try {
          const { text, warnings } = await delegate(args);
          assert.match(text, /^Loop by CoAgent8: needs_input, 1 fix round\(s\)\./m);
          assert.match(text, reason);
          assert.deepEqual(reviews, ['claude', 'claude']);
          assert.equal(warnings.length, 1);
          assert.match(warnings[0], /claude: its sign-in check or the CLI itself says/);
        } finally {
          setCallerProvider(null);
        }
      },
      {
        answers: [FINDING],
        onReview: count => {
          if (count === 2) throw new ToolError('AUTH_REQUIRED', 'Not logged in');
        },
      },
    );
  });
}

test('a reviewer that judges after a refusal is no longer named (#565)', async () => {
  await endCooldown('agy');
  await endCooldown('claude');
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'equal-a' },
    async ({ reviews, delegate }) => {
      setCallerProvider('agy');
      try {
        const { text, warnings } = await delegate();
        assert.match(text, /^Review: READY by claude/m);
        assert.deepEqual(reviews, ['claude', 'agy', 'agy', 'claude']);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /agy: its sign-in check or the CLI itself says/);
      } finally {
        setCallerProvider(null);
      }
    },
    {
      answers: [FINDING, READY],
      onReview: count => {
        if (count === 1 || count === 3) throw new ToolError('AUTH_REQUIRED', 'Not logged in');
      },
    },
  );
});

test('a signed-out backend is named also when the loop ends without a judgement (#565)', async () => {
  await withClis(
    { codex: 'worker-a', claude: 'strong-a', agy: 'asked-a' },
    async ({ delegate }) => {
      const { text, warnings } = await delegate();
      assert.match(text, /^Loop by CoAgent8: needs_input/m);
      assert.match(text, /^Model 'asked-a' needs the user's approval/m);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /claude: its sign-in check or the CLI itself says/);
    },
    {
      authStatus: { claude: 'unauthenticated' },
      onReview: () => {
        throw new ToolError('AUTH_REQUIRED', 'Not logged in');
      },
    },
  );
});

// Last: a failed read of the list is not repeated for some minutes.
test('a price list that cannot be read leaves the strength unknown and the review runs', async () => {
  await endCooldown('agy');
  const list = process.env.coagent8_PRICES_URL;
  process.env.coagent8_PRICES_URL = path.join(tempDir, 'no-such-list.json');
  try {
    // Names no earlier read stored a price for.
    await withClis({ codex: 'other-b', claude: 'other-b', agy: 'other-b' }, async ({ delegate }) => {
      const { text, warnings } = await delegate();
      assert.match(text, /^Review: READY by /m);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /unknown whether/);
    });
  } finally {
    process.env.coagent8_PRICES_URL = list;
  }
});
