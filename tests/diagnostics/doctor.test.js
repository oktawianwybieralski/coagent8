'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-diagnostics-doctor-'));
process.env.coagent8_DIR = tempDir;

const { runDoctor } = require('../../src/diagnostics/doctor.ts');
const { recordQuotaCooldown } = require('../../src/backends/availability.ts');
const { saveConfig } = require('../../src/config.ts');
const { adapterRegistry } = require('../../src/backends/registry.ts');

process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'quota-cache.json');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('runDoctor returns structured diagnostic report for all three CLIs', async () => {
  const report = await runDoctor();

  assert.ok(report);
  assert.ok(['operational', 'partially_configured', 'degraded_no_active_backends'].includes(report.status));
  assert.ok(Array.isArray(report.active_backends));
  assert.equal(report.security_policy, undefined, 'no hardcoded policy claims (AUD-P2-8)');

  // Backends
  assert.ok(report.backends.codex);
  assert.ok(report.backends.claude);
  assert.ok(report.backends.agy);

  assert.equal(report.backends.codex.id, 'codex');
  assert.equal(report.backends.claude.id, 'claude');
  assert.equal(report.backends.agy.id, 'agy');

  // FEEDBACK-061a1: server_version and runtime_path
  assert.equal(typeof report.server_version, 'string');
  assert.ok(report.server_version.length > 0);
  assert.equal(typeof report.runtime_path, 'string');
  assert.ok(report.runtime_path.length > 0);

  // Verify recommendations exist if any backend is missing
  if (!report.backends.codex.installed || !report.backends.claude.installed || !report.backends.agy.installed) {
    assert.ok(report.recommendations.length > 0);
  }
});

test('doctor does not classify installation and unverified authentication evidence as ready', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const original = { ...adapterRegistry };
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        inspectQuota: async () => undefined,
        probe: async () => ({
          id,
          installed: true,
          executionSupported: true,
          authStatus: 'unknown',
          authEvidence: ['Synthetic auth file present (not verified)'],
          capabilities: { resume: false, streaming: false, reasoningEffort: false },
        }),
      };
    }
    const report = await runDoctor();
    assert.deepEqual(report.ready_backends, []);
    assert.equal(report.status, 'partially_configured');
    // A quota the CLI itself measured (agy and Claude `/usage`) proves a signed-in CLI.
    adapterRegistry.agy.inspectQuota = async () => ({
      measured: true,
      headroomPercent: 40,
      usedPercent: 60,
      window: 'weekly',
      resetsAt: null,
    });
    assert.deepEqual((await runDoctor()).ready_backends, ['agy']);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('doctor: runDoctor excludes exhausted/rate-limited providers from ready_backends', async () => {
  const original = { ...adapterRegistry };
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        inspectQuota: async () => undefined,
        probe: async () => ({
          id,
          installed: true,
          executionSupported: true,
          authStatus: 'authenticated',
          capabilities: { resume: true, streaming: true, reasoningEffort: true },
        }),
      };
    }

    await saveConfig({ defaultBackend: null, routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] } });

    // Mark codex as rate limited
    await recordQuotaCooldown('codex', 60000, 'Usage limit reached');

    const report = await runDoctor();
    assert.ok(!report.ready_backends.includes('codex'));
    assert.ok(report.ready_backends.includes('claude'));
    assert.ok(report.ready_backends.includes('agy'));
    assert.ok(report.recommendations.some(r => r.includes('codex: usage limit reached or rate limited')));
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('doctor summary is a few lines, backend filter keeps other cached quotas, full report has quotas once', async () => {
  const { formatDoctorSummary, DOCTOR_SUMMARY_MAX_BYTES } = require('../../src/diagnostics/doctor.ts');
  const { inspectQuotas } = require('../../src/backends/availability.ts');
  const { handleDoctor } = require('../../src/mcp/tools/doctor.tool.ts');
  const original = { ...adapterRegistry };
  const quotaReads = [];
  const quotaCache = process.env.coagent8_QUOTA_CACHE;
  process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'doctor-summary-quota-cache.json');
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        inspectQuota: async () => {
          quotaReads.push(id);
          return { measured: true, window: '5h', usedPercent: 40, headroomPercent: 60, resetsAt: '2026-10-07T12:00:00Z' };
        },
        listModels:
          id === 'agy'
            ? async () => ({ source: 'agy models', models: [{ id: 'gemini-3.8-flash', efforts: ['high', 'low'], effortRequired: true }] })
            : undefined,
        observeModel: id === 'claude' ? async requested => requested : undefined,
        probe: async () => ({
          id,
          installed: true,
          version: `${id} 1.0.0`,
          executionSupported: true,
          authStatus: 'authenticated',
          config: { defaultModel: `${id}-model` },
          availableModels: Array.from({ length: 14 }, (_, i) => `${id}-model-${i}`),
          capabilities: { resume: true, streaming: true, reasoningEffort: true },
          ...(id === 'agy'
            ? {
                quota: {
                  measured: true,
                  window: 'weekly',
                  usedPercent: 25,
                  headroomPercent: 75,
                  resetsAt: '2026-10-12T18:00:00Z',
                  buckets: [
                    { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.75, resetTime: '2026-10-12T18:00:00Z' },
                  ],
                },
              }
            : {}),
        }),
      };
    }
    await saveConfig({
      defaultBackend: null,
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: {}, claude: {}, agy: {} },
    });

    const report = await runDoctor();
    assert.equal(typeof report.server_version, 'string');
    assert.equal(typeof report.runtime_path, 'string');
    const summary = formatDoctorSummary(report);
    assert.equal(summary.split('\n').length, 9, summary);
    assert.match(
      summary,
      /\nagy: ready[^\n]*\n {2}models, USD per million output tokens, date added to the price list: agy-model \? \? \[default, ask: no price\], gemini-3\.8-flash \(high\|low required\) 3\.75 2026-03-15(\n|$)/,
      'the default and the catalog the CLI lists, with prices and the efforts a model needs',
    );
    assert.match(
      summary,
      /\n {2}also accepted: claude-model-0, [^\n]*claude-model-13, or a full model id/,
      'without a catalog, the aliases the probe knows',
    );
    assert.match(
      summary,
      /^CoAgent8 doctor: operational - v\d+\.\d+\.\d+.* - runtime: .* - default backend: auto - prices coagent8_PRICES_URL \d{4}-\d{2}-\d{2} \(\d+ models priced\)\n/,
    );
    // The fixture models have no price, so the policy asks before each turn and doctor says so.
    assert.match(
      summary,
      /claude: ready - claude 1\.0\.0 - model claude-model \(CLI config, asks each turn\) - 5h 60% left, resets 2026-10-07T12:00:00Z/,
    );
    assert.match(summary, /agy: ready - agy 1\.0\.0 - model agy-model \(CLI config, asks each turn\) - weekly 75% left/);
    assert.ok(Buffer.byteLength(summary) <= DOCTOR_SUMMARY_MAX_BYTES, 'within the bound agy shows inline');
    // Summary and full report state the same rows (AX-001).
    assert.deepEqual(
      report.selection.map(row => [
        row.backend,
        row.model,
        row.price.outputUsdPerMTok,
        row.price.match,
        row.approval.required,
        row.defaultSource,
      ]),
      [
        ['codex', 'codex-model', null, 'unknown', true, 'cli-config'],
        ['agy', 'agy-model', null, 'unknown', true, 'cli-config'],
        ['agy', 'gemini-3.8-flash', 3.75, 'exact', false, undefined],
        ['claude', 'claude-model', null, 'unknown', true, 'cli-config'],
      ],
    );
    const flash = report.selection.find(row => row.model === 'gemini-3.8-flash');
    assert.deepEqual(
      { ...flash.price, fetchedAt: undefined },
      {
        outputUsdPerMTok: 3.75,
        inputUsdPerMTok: 0.75,
        cachedInputUsdPerMTok: null,
        cacheWriteUsdPerMTok: null,
        cacheWriteLongUsdPerMTok: null,
        tieredFromInputTokens: null,
        matched: 'google/gemini-3.8-flash',
        match: 'exact',
        source: 'coagent8_PRICES_URL',
        fetchedAt: undefined,
        stale: false,
        released: '2026-03-15',
      },
    );
    assert.deepEqual(flash.approval, {
      required: false,
      denied: false,
      basis: 'priced',
      reason: 'Its output costs 3.75 USD per million tokens.',
      rememberable: false,
    });
    assert.equal(report.prices.stale, false);

    assert.equal(report.backends.agy.quota, undefined, 'quota reported once, under quotas');
    assert.deepEqual(
      report.backends.agy.models,
      [{ id: 'gemini-3.8-flash', efforts: ['high', 'low'], effortRequired: true }],
      'doctor reports the models the CLI lists',
    );
    assert.equal(report.backends.agy.modelSource, 'agy models');
    assert.equal(report.backends.codex.models, undefined, 'no catalog, no models field');
    assert.equal(report.quotas.agy.buckets.length, 1);

    quotaReads.length = 0;
    const claudeOnly = await runDoctor({ backend: 'claude', quota: false });
    assert.deepEqual(Object.keys(claudeOnly.backends), ['claude']);
    assert.deepEqual(quotaReads, [], 'quota: false skips native quota reads');
    const cache = await inspectQuotas(false);
    assert.equal(cache.codex.installed, true, 'a filtered doctor keeps the other providers cached');
    assert.equal(cache.agy.installed, true);

    const summaryResult = await handleDoctor({});
    assert.equal(summaryResult.structuredContent, undefined);
    const full = await handleDoctor({ detail: 'full', backend: 'agy' });
    assert.deepEqual(JSON.parse(full.content[0].text), full.structuredContent);
    assert.deepEqual(Object.keys(full.structuredContent.backends), ['agy']);
    assert.deepEqual(
      full.structuredContent.selection.map(row => row.model),
      ['agy-model', 'gemini-3.8-flash'],
      'a backend filter narrows the rows',
    );
  } finally {
    process.env.coagent8_QUOTA_CACHE = quotaCache;
    Object.assign(adapterRegistry, original);
  }
});

/**
 * Runs doctor as on `platform` with every backend installed and agy's inherited tools read by
 * `agyTools`: the agy profile of #224 applies on Windows only.
 */
async function doctorWithAgyTools(platform, agyTools, webSearch, backends = { codex: {}, claude: {}, agy: {} }) {
  const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
  const original = { ...adapterRegistry };
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        inspectQuota: async () => undefined,
        listModels: undefined,
        webSearchSetting: id === 'codex' ? async () => webSearch : undefined,
        observeModel: id === 'claude' ? async requested => requested : undefined,
        inheritedTools: id === 'agy' ? agyTools : undefined,
        probe: async () => ({
          id,
          installed: true,
          version: '1.0.0',
          executionSupported: true,
          authStatus: 'authenticated',
          config: { defaultModel: `${id}-model` },
          capabilities: { resume: true, streaming: true, reasoningEffort: true },
        }),
      };
    }
    await saveConfig({
      defaultBackend: null,
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends,
    });
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
    const report = await runDoctor({ quota: false });
    Object.defineProperty(process, 'platform', platformDescriptor);
    return { report, summary: formatDoctorSummary(report) };
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    Object.assign(adapterRegistry, original);
  }
}

test('doctor names the MCP servers and plugins agy turns inherit on macOS and Linux, without changing the status (CUR-002)', async () => {
  const { report } = await doctorWithAgyTools('linux', async () => ({ mcpServers: ['context7', 'coagent8'], plugins: ['team-kit'] }));
  assert.deepEqual(report.inheritedTools, { agy: { mcpServers: ['context7', 'coagent8'], plugins: ['team-kit'] } });
  assert.equal(report.agyProfile, undefined, 'no CoAgent8 agy profile outside Windows');
  const note = report.recommendations.find(text => text.startsWith('agy: turns on this platform'));
  assert.match(note, /MCP servers context7, coagent8 and plugins team-kit from your agy configuration; CoAgent8 cannot disable them here/);
  assert.ok(!report.recommendations.some(text => /sandbox/.test(text)), 'turns run on the host since #211');
  const withoutNote = report.recommendations.filter(text => text !== note);
  assert.equal(report.status, withoutNote.length ? 'partially_configured' : 'operational', 'the note alone does not change the status');
});

test('doctor states web search, network and MCP servers of a turn for each backend and platform (#227)', async () => {
  const { getAgyProfileDir } = require('../../src/paths.ts');
  fs.mkdirSync(getAgyProfileDir(), { recursive: true });
  const reach = (summary, id) => summary.split('\n').find(line => line.startsWith(`${id}: `));
  const none = async () => ({ mcpServers: [], plugins: [] });
  const claude = 'commands, web search, web fetch and network on the host, no MCP servers in a turn (Context7 off)';
  for (const platform of ['linux', 'darwin', 'win32']) {
    const { report, summary } = await doctorWithAgyTools(platform, none, 'enabled');
    for (const id of ['codex', 'claude', 'agy']) {
      assert.ok(reach(summary, id).endsWith(` - ${report.turnReach[id]}`), summary);
    }
    assert.ok(
      reach(summary, 'codex').endsWith(
        `commands, web search (not disabled in the Codex configuration read from ${process.cwd()}) and network on the host, no MCP servers in a turn (Context7 off)`,
      ),
      summary,
    );
    assert.ok(reach(summary, 'claude').endsWith(claude), summary);
    assert.match(
      reach(summary, 'agy'),
      platform === 'win32'
        ? /commands, web search and network on the host, no Context7, no MCP servers or plugins of yours \(CoAgent8 agy profile/
        : /commands, web search, network and your agy MCP servers and plugins on the host in a turn, no Context7 from CoAgent8$/,
    );
  }
  const disabled = await doctorWithAgyTools('linux', none, 'disabled');
  assert.ok(
    reach(disabled.summary, 'codex').endsWith(
      `commands and network on the host, no web search (web_search is disabled in the Codex configuration read from ${process.cwd()}), no MCP servers in a turn (Context7 off)`,
    ),
    disabled.summary,
  );
  const unread = await doctorWithAgyTools('linux', none, undefined);
  assert.ok(
    reach(unread.summary, 'codex').endsWith(
      'commands, web search (unless web_search is disabled in the Codex configuration) and network on the host, no MCP servers in a turn (Context7 off)',
    ),
    unread.summary,
  );
});

test('doctor says which turns have Context7 and whether a key is set, never its value (#227)', async t => {
  const saved = process.env.CONTEXT7_API_KEY;
  t.after(async () => {
    if (saved === undefined) delete process.env.CONTEXT7_API_KEY;
    else process.env.CONTEXT7_API_KEY = saved;
    await saveConfig({ backends: { codex: {}, claude: {}, agy: {} } });
  });
  const none = async () => ({ mcpServers: [], plugins: [] });
  const on = key => `, Context7 as the only MCP server in a turn (queries go to context7.com; CONTEXT7_API_KEY set: ${key})`;
  const off = ', no MCP servers in a turn (Context7 off)';
  const key = 'a-value-of-no-known-credential-format';
  for (const [value, state] of [
    [undefined, 'no'],
    [' ', 'no'],
    [key, 'yes'],
  ]) {
    if (value === undefined) delete process.env.CONTEXT7_API_KEY;
    else process.env.CONTEXT7_API_KEY = value;
    const codex = await doctorWithAgyTools('linux', none, 'enabled', { codex: { context7: true }, claude: { context7: false }, agy: {} });
    assert.ok(codex.report.turnReach.codex.endsWith(on(state)), codex.report.turnReach.codex);
    assert.ok(codex.report.turnReach.claude.endsWith(off), codex.report.turnReach.claude);
    const claude = await doctorWithAgyTools('linux', none, 'enabled', { codex: {}, claude: { context7: true }, agy: {} });
    assert.ok(claude.report.turnReach.claude.endsWith(on(state)), claude.report.turnReach.claude);
    assert.ok(claude.report.turnReach.codex.endsWith(off), claude.report.turnReach.codex);
    assert.ok(!JSON.stringify([codex, claude]).includes(key));
  }
});

test('the full health report of the doctor tool names the reach of each selected backend (#227)', async t => {
  const { handleDoctor } = require('../../src/mcp/tools/doctor.tool.ts');
  const original = { ...adapterRegistry };
  t.after(() => Object.assign(adapterRegistry, original));
  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => undefined,
      listModels: undefined,
      webSearchSetting: id === 'codex' ? async () => 'disabled' : undefined,
      observeModel: id === 'claude' ? async requested => requested : undefined,
      inheritedTools: undefined,
      probe: async () => ({ installed: true, executionSupported: true, authStatus: 'authenticated', version: 'v' }),
    };
  }

  const { structuredContent } = await handleDoctor({ scope: 'health', detail: 'full' });
  assert.deepEqual(Object.keys(structuredContent.turnReach).sort(), ['agy', 'claude', 'codex']);
  assert.match(
    structuredContent.turnReach.codex,
    /^commands and network on the host, no web search .*, no MCP servers in a turn \(Context7 off\)$/,
  );
  assert.match(
    structuredContent.turnReach.claude,
    /web search, web fetch and network on the host, no MCP servers in a turn \(Context7 off\)$/,
  );
  assert.match(structuredContent.turnReach.agy, /web search/);

  const only = await handleDoctor({ scope: 'health', detail: 'full', backend: 'claude' });
  assert.deepEqual(Object.keys(only.structuredContent.turnReach), ['claude']);
});

test('doctor reports the verified CoAgent8 agy profile on Windows (#224)', async () => {
  const { getAgyProfileDir } = require('../../src/paths.ts');
  fs.mkdirSync(getAgyProfileDir(), { recursive: true });
  const { report, summary } = await doctorWithAgyTools('win32', async () => ({ mcpServers: [], plugins: [] }));
  // The state as checked from this process's directory; a turn checks its own again.
  assert.deepEqual(report.agyProfile, { path: getAgyProfileDir(), checkedFrom: process.cwd(), state: 'verified' });
  assert.deepEqual(report.inheritedTools, {});
  assert.ok(!report.recommendations.some(text => text.startsWith('agy:')), JSON.stringify(report.recommendations));
  assert.ok(
    summary.includes(
      `commands, web search and network on the host, no Context7, no MCP servers or plugins of yours (CoAgent8 agy profile, none as checked from ${process.cwd()}; every turn checks again in its own directory)`,
    ),
    summary,
  );
});

test('doctor reports a CoAgent8 agy profile with MCP servers or plugins as refusing agy turns on Windows (#224)', async () => {
  const { getAgyProfileDir } = require('../../src/paths.ts');
  const { report, summary } = await doctorWithAgyTools('win32', async () => ({ mcpServers: ['context7'], plugins: ['team-kit'] }));
  assert.deepEqual(report.agyProfile, { path: getAgyProfileDir(), checkedFrom: process.cwd(), state: 'refused' });
  const refusal = report.recommendations.filter(text => text.startsWith('agy:'));
  assert.equal(refusal.length, 1, JSON.stringify(report.recommendations));
  assert.match(
    refusal[0],
    /agy profile .*, as checked from .*, contains MCP servers context7 and plugins team-kit, so agy turns do not start/,
  );
  assert.equal(report.status, 'partially_configured', 'a refused backend is a problem to fix');
  assert.ok(summary.includes(`turns refused: CoAgent8 agy profile has MCP servers or plugins as checked from ${process.cwd()}`), summary);

  const unread = await doctorWithAgyTools('win32', async () => undefined);
  assert.equal(unread.report.agyProfile.state, 'unverified');
  assert.ok(
    unread.report.recommendations.some(text =>
      /could not list the MCP servers and plugins of its agy profile .* from .*; every agy turn checks again in its own directory/.test(
        text,
      ),
    ),
  );
});

test('a read-only doctor on a fresh data directory creates no CoAgent8 agy profile and starts no agy against it (#224)', async () => {
  const { getAgyProfileDir } = require('../../src/paths.ts');
  const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
  const previous = process.env.coagent8_DIR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-doctor-fresh-'));
  const log = path.join(dataDir, 'launches.jsonl');
  process.env.coagent8_DIR = dataDir;
  process.env.coagent8_FIXTURE_LAUNCH_LOG = log;
  try {
    // The complete doctor path with the agy fixture: probe, quota, catalog and inherited tools.
    const report = await runDoctor({ backend: 'agy' });
    assert.equal(fs.existsSync(getAgyProfileDir()), false, 'no profile directory');
    const launches = fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
      : [];
    assert.ok(launches.length > 0, 'doctor ran the agy fixture');
    assert.ok(
      launches.every(launch => launch.userProfile !== getAgyProfileDir()),
      JSON.stringify(launches.map(launch => launch.args)),
    );
    if (process.platform === 'win32' && report.probes?.agy?.installed !== false) {
      assert.equal(report.agyProfile?.state, 'not_created', JSON.stringify(report.agyProfile));
      assert.match(formatDoctorSummary(report), /CoAgent8 agy profile not created yet; the first agy turn creates and verifies it/);
    }
  } finally {
    process.env.coagent8_DIR = previous;
    delete process.env.coagent8_FIXTURE_LAUNCH_LOG;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('doctor reports an unwritable quota cache as a recommendation instead of failing (CUR-004)', async t => {
  const cacheFile = process.env.coagent8_QUOTA_CACHE;
  const blocker = path.join(tempDir, 'quota-parent-is-a-file');
  fs.writeFileSync(blocker, 'not a directory');
  t.after(() => {
    process.env.coagent8_QUOTA_CACHE = cacheFile;
  });
  process.env.coagent8_QUOTA_CACHE = path.join(blocker, 'quota-cache.json');
  const report = await runDoctor({ quota: false });
  assert.ok(report.backends.codex && report.backends.claude && report.backends.agy);
  assert.equal(report.recommendations.filter(text => text.startsWith('Quota cache not updated: ')).length, 1);
});

test('the doctor summary drops whole model rows to stay within the inline bound and flags a stale price list (AX-001)', () => {
  const { formatDoctorSummary, DOCTOR_SUMMARY_MAX_BYTES } = require('../../src/diagnostics/doctor.ts');
  const row = (backend, index, price) => ({
    backend,
    model: `${backend}-catalog-model-${index}`,
    efforts: ['low', 'high'],
    price: {
      outputUsdPerMTok: price,
      matched: price === null ? null : `x/${backend}-${index}`,
      match: price === null ? 'unknown' : index % 7 === 0 ? 'approximate' : 'exact',
      source: 'openrouter',
      fetchedAt: '2026-09-01T00:00:00.000Z',
      stale: true,
    },
    approval: { required: price === null, basis: price === null ? 'unpriced' : 'priced', reason: '', rememberable: price === null },
  });
  const probe = id => ({ id, installed: true, version: '1.0.0', models: [{ id: 'm', efforts: [] }] });
  const report = {
    status: 'operational',
    default_backend: 'auto',
    active_backends: ['codex', 'agy'],
    ready_backends: ['codex', 'agy'],
    backends: { codex: probe('codex'), agy: probe('agy') },
    quotas: {},
    defaultModels: {},
    recommendations: [],
    prices: { source: 'openrouter', fetchedAt: '2026-09-01T00:00:00.000Z', models: 300, stale: true },
    selection: [
      ...Array.from({ length: 200 }, (_, i) => row('codex', i, i % 5 ? i / 10 : null)),
      ...Array.from({ length: 20 }, (_, i) => row('agy', i, 1)),
    ],
  };
  const summary = formatDoctorSummary(report);
  assert.ok(Buffer.byteLength(summary) <= DOCTOR_SUMMARY_MAX_BYTES, `${Buffer.byteLength(summary)} B`);
  assert.match(
    summary,
    /^CoAgent8 doctor: operational - default backend: auto - prices openrouter 2026-09-01 \(300 models priced, stale: meets no price limit\)\n/,
  );
  const codexLine = summary.split('\n').find(line => line.includes('codex-catalog-model-0'));
  const counted = Number(codexLine.match(/, \+(\d+) more \(detail: full\); reasoning_effort low\|high$/)[1]);
  const shown = codexLine
    .replace(/^ {2}models, USD per million output tokens, date added to the price list: /, '')
    .replace(/, \+\d+ more.*$/, '')
    .split(', ');
  assert.equal(shown.length + counted, 200, 'every row is shown or counted');
  shown.forEach((text, i) => {
    const price = report.selection[i].price;
    const expected =
      price.outputUsdPerMTok === null ? '? ? [ask: no price]' : `${price.match === 'approximate' ? '~' : ''}${price.outputUsdPerMTok} ?`;
    assert.equal(text, `codex-catalog-model-${i} ${expected}`, "a shown row is whole and states the full report's price");
  });
  assert.match(
    summary,
    /agy-catalog-model-19 1 \?; reasoning_effort low\|high(\n|$)/,
    'the shorter list stays complete while the longest is cut',
  );
});

test('formatDoctorSummary bounds long runtime path to prevent summary overflow (FEEDBACK-061a1)', () => {
  const { formatDoctorSummary, DOCTOR_SUMMARY_MAX_BYTES, DOCTOR_RUNTIME_PATH_MAX_BYTES } = require('../../src/diagnostics/doctor.ts');
  const longPath = 'C:\\very\\deep\\nested\\directory\\structure\\'.repeat(30) + 'dist\\index.cjs';
  const report = {
    status: 'operational',
    server_version: '0.6.1',
    runtime_path: longPath,
    default_backend: 'auto',
    active_backends: ['codex'],
    ready_backends: ['codex'],
    backends: { codex: { id: 'codex', installed: true, version: '1.0.0' } },
    quotas: {},
    defaultModels: {},
    recommendations: [],
    prices: null,
    selection: [],
  };
  const summary = formatDoctorSummary(report);
  assert.ok(Buffer.byteLength(summary) <= DOCTOR_SUMMARY_MAX_BYTES, 'summary fits within DOCTOR_SUMMARY_MAX_BYTES');
  assert.match(summary, /\.\.\.\[truncated\]/);
  const runtimeMatch = summary.match(/ - runtime: (.*?) - default backend:/);
  assert.ok(runtimeMatch, 'runtime path is included in header');
  assert.ok(Buffer.byteLength(runtimeMatch[1]) <= DOCTOR_RUNTIME_PATH_MAX_BYTES);
});

test('doctor defaults to the model view: cached catalogs, defaults and prices, no quota read and nothing recorded (AX-001)', async () => {
  const { handleDoctor } = require('../../src/mcp/tools/doctor.tool.ts');
  const { loadConfig } = require('../../src/config.ts');
  const original = { ...adapterRegistry };
  const quotaReads = [];
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        inspectQuota: async () => {
          quotaReads.push(id);
          return undefined;
        },
        listModels:
          id === 'codex'
            ? async () => ({
                source: 'codex fixture',
                models: [
                  { id: 'gpt-6-luna', efforts: ['low', 'high'], isDefault: true },
                  { id: 'gpt-6-astra', efforts: ['low', 'high'] },
                ],
              })
            : id === 'claude'
              ? async () => ({
                  source: 'claude fixture',
                  acceptsUnlisted: true,
                  models: [{ id: 'claude-haiku-4-5-20251001', efforts: [], aliases: ['haiku', 'default'], isDefault: true }],
                })
              : undefined,
        observeModel: undefined,
        probe: async () => ({
          id,
          installed: id !== 'agy',
          version: `${id} 2.0.0`,
          executionSupported: true,
          authStatus: 'authenticated',
        }),
      };
    }
    await saveConfig({
      defaultBackend: null,
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude'] },
      backends: { codex: {}, claude: {}, agy: {} },
    });
    const summary = (await handleDoctor({})).content[0].text;
    assert.deepEqual(summary.split('\n'), [
      summary.split('\n')[0],
      'codex - codex 2.0.0 - model gpt-6-luna (CLI default)',
      '  models, USD per million output tokens, date added to the price list: gpt-6-luna 0.5 2026-02-01 [default], gpt-6-astra 50 2026-03-01 [ask: askAbovePrice]; reasoning_effort low|high',
      'agy: not installed',
      'claude - claude 2.0.0 - model claude-haiku-4-5-20251001 (CLI default)',
      '  models, USD per million output tokens, date added to the price list: claude-haiku-4-5-20251001 5 2024-06-01 [default]',
      '  also accepted: unlisted names the CLI resolves itself',
    ]);
    assert.match(
      summary,
      /^CoAgent8 models - prices coagent8_PRICES_URL \d{4}-\d{2}-\d{2} \(\d+ models priced\) - scope "health" diagnoses sign-in and quota\n/,
    );
    assert.deepEqual(quotaReads, [], 'the model view reads no quota');
    assert.deepEqual(loadConfig().backends.codex, {}, 'and records no default');
    const full = (await handleDoctor({ detail: 'full', backend: 'claude' })).structuredContent;
    assert.equal(full.scope, 'models');
    assert.deepEqual(full.backends, {
      claude: {
        installed: true,
        allowed: true,
        version: 'claude 2.0.0',
        defaultModel: { model: 'claude-haiku-4-5-20251001', source: 'catalog' },
        catalogSource: 'claude fixture',
        acceptsUnlisted: true,
      },
    });
    assert.deepEqual(
      full.selection.map(row => [row.model, row.price.outputUsdPerMTok, row.defaultSource, row.price.released]),
      [['claude-haiku-4-5-20251001', 5, 'catalog', '2024-06-01']],
    );
    const health = (await handleDoctor({ scope: 'health' })).content[0].text;
    assert.match(health, /^CoAgent8 doctor: /, 'scope health runs the full diagnosis');
    assert.ok(quotaReads.length > 0, 'with quota reads');
    // The user's own rules (owner decision of 2026-10-11): each model shows deny, ask or allow
    // before a call.
    fs.writeFileSync(
      require('../../src/config.ts').getConfigFile(),
      JSON.stringify({
        routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude'] },
        governance: { models: { allow: ['claude-haiku-4-5-20251001'], ask: ['gpt-6-luna'], deny: ['gpt-6-astra'] } },
      }),
    );
    const ruled = (await handleDoctor({})).content[0].text.split('\n');
    assert.ok(ruled.includes('codex - codex 2.0.0 - model gpt-6-luna (CLI default, asks each turn)'), ruled.join('\n'));
    assert.ok(
      ruled.includes(
        '  models, USD per million output tokens, date added to the price list: gpt-6-luna 0.5 2026-02-01 [default, ask: user list], gpt-6-astra 50 2026-03-01 [deny]; reasoning_effort low|high',
      ),
      ruled.join('\n'),
    );
    assert.ok(
      ruled.includes(
        '  models, USD per million output tokens, date added to the price list: claude-haiku-4-5-20251001 5 2024-06-01 [default, allow]',
      ),
      ruled.join('\n'),
    );
    await saveConfig({ governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: ['gpt-6-luna'] } } });
    assert.match((await handleDoctor({ backend: 'codex' })).content[0].text, /model gpt-6-luna \(CLI default, denied by the user\)/);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T11b: pre-aborted signal rejects with code === ABORTED and starts no probe', async () => {
  const { runModelReport } = require('../../src/diagnostics/doctor.ts');
  const original = { ...adapterRegistry };
  let probeStarts = 0;
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async () => {
          probeStarts++;
          return {
            id,
            installed: true,
            version: '1.0.0',
            executionSupported: true,
            authStatus: 'authenticated',
          };
        },
      };
    }
    const preAborted = new AbortController();
    preAborted.abort();

    await assert.rejects(runDoctor({ signal: preAborted.signal }), err => err && err.code === 'ABORTED');
    assert.equal(probeStarts, 0, 'runDoctor started no probe on pre-aborted signal');

    await assert.rejects(runModelReport({ signal: preAborted.signal }), err => err && err.code === 'ABORTED');
    assert.equal(probeStarts, 0, 'runModelReport started no probe on pre-aborted signal');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T11b: abort while read is pending rejects with ABORTED for probe and selectModel/catalog', async () => {
  const { runModelReport } = require('../../src/diagnostics/doctor.ts');
  const { ToolError } = require('../../src/contracts/error.ts');
  const original = { ...adapterRegistry };
  try {
    // 2a. Pending probe
    const ctrl1 = new AbortController();
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async context => {
          return new Promise((resolve, reject) => {
            const onAbort = () => reject(new ToolError('ABORTED', 'Probe aborted'));
            if (context?.abortSignal?.aborted) return onAbort();
            context?.abortSignal?.addEventListener('abort', onAbort);
          });
        },
      };
    }

    const doctorPromise1 = runDoctor({ signal: ctrl1.signal });
    await new Promise(r => setTimeout(r, 10));
    ctrl1.abort();

    await assert.rejects(doctorPromise1, err => err && err.code === 'ABORTED');

    // 2b. Pending selectModel/catalog read (proves decision 6)
    const ctrl2 = new AbortController();
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async () => ({
          id,
          installed: id === 'codex',
          version: '1.0.0',
          executionSupported: true,
          authStatus: 'authenticated',
        }),
        listModels: async () => ({ source: 'fixture', models: [] }),
        observeModel: async (_m, _p, context) => {
          return new Promise((resolve, reject) => {
            const onAbort = () => reject(new ToolError('ABORTED', 'observeModel aborted'));
            if (context?.abortSignal?.aborted) return onAbort();
            context?.abortSignal?.addEventListener('abort', onAbort);
          });
        },
      };
    }

    const doctorPromise2 = runDoctor({ signal: ctrl2.signal, backend: 'codex' });
    await new Promise(r => setTimeout(r, 10));
    ctrl2.abort();

    await assert.rejects(doctorPromise2, err => err && err.code === 'ABORTED');

    const ctrl3 = new AbortController();
    const modelPromise = runModelReport({ signal: ctrl3.signal, backend: 'codex' });
    await new Promise(r => setTimeout(r, 10));
    ctrl3.abort();

    await assert.rejects(modelPromise, err => err && err.code === 'ABORTED');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T11b: expired budget rejects with TIMEOUT and does not become a recommendation', async () => {
  const { runModelReport } = require('../../src/diagnostics/doctor.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const original = { ...adapterRegistry };
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async () => ({
          id,
          installed: id === 'codex',
          version: '1.0.0',
          executionSupported: true,
          authStatus: 'authenticated',
        }),
        listModels: async () => ({ source: 'fixture', models: [{ id: 'model-a', efforts: [] }] }),
      };
    }

    let fakeNow = 1000;
    const clock = () => fakeNow;
    const budget1 = createExecutionBudget({ totalBudgetMs: 5000, clock });
    fakeNow = 7000;
    budget1.remainingExecutionMs(); // synchronizes clock

    await assert.rejects(runDoctor({ budget: budget1, clock }), err => err && err.code === 'TIMEOUT');

    const budget2 = createExecutionBudget({ totalBudgetMs: 5000, clock });
    fakeNow = 13000;
    budget2.remainingExecutionMs();

    await assert.rejects(runModelReport({ budget: budget2, clock }), err => err && err.code === 'TIMEOUT');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T11b: every read receives the context: probe, catalog, quota, inherited tools, selection and prices', async () => {
  const original = { ...adapterRegistry };
  const origFetch = global.fetch;
  const savedPricesUrl = process.env.coagent8_PRICES_URL;

  let recordedProbeContext;
  let recordedCatalogContext;
  let recordedQuotaContext;
  let recordedInheritedToolsContext;
  let recordedSelectionContext;
  let recordedFetchSignal;

  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async context => {
          if (id === 'codex') recordedProbeContext = context;
          return {
            id,
            installed: id === 'codex',
            version: '1.0.0',
            executionSupported: true,
            authStatus: 'authenticated',
            config: { defaultModel: 'unpriced-test-model' },
          };
        },
        inspectQuota: async (_probe, context) => {
          if (id === 'codex') recordedQuotaContext = context;
          return { measured: true, headroomPercent: 80, usedPercent: 20, window: 'weekly', resetsAt: null };
        },
        listModels: async (_probe, context) => {
          if (id === 'codex') recordedCatalogContext = context;
          return { source: 'fixture', models: [] };
        },
        inheritedTools: async context => {
          if (id === 'codex') recordedInheritedToolsContext = context;
          return { mcpServers: [], plugins: [] };
        },
        observeModel: async (_model, _probe, context) => {
          if (id === 'codex') recordedSelectionContext = context;
          return 'model-x';
        },
      };
    }

    process.env.coagent8_PRICES_URL = 'http://prices.internal.test/api/v1/models';
    global.fetch = async (_url, options) => {
      recordedFetchSignal = options?.signal;
      return {
        ok: true,
        headers: { get: () => null },
        body: (async function* () {
          yield Buffer.from(JSON.stringify({ data: [{ id: 'x/model-x', pricing: { completion: '0.000001' } }] }));
        })(),
      };
    };

    const ctrl = new AbortController();
    const report = await runDoctor({ backend: 'codex', signal: ctrl.signal });
    assert.ok(report);

    // Verify probe received context with abortSignal
    assert.ok(recordedProbeContext?.abortSignal, 'probe received context with abortSignal');

    // Verify catalog received context with abortSignal
    assert.ok(recordedCatalogContext?.abortSignal, 'catalog received context with abortSignal');

    // Verify quota received context with budget
    assert.ok(recordedQuotaContext?.budget, 'quota received context with budget');
    assert.equal(typeof recordedQuotaContext?.timeoutMs, 'number');

    // Verify inherited tools received context with budget
    assert.ok(recordedInheritedToolsContext?.budget, 'inherited tools received context with budget');
    assert.equal(typeof recordedInheritedToolsContext?.timeoutMs, 'number');

    // Verify selection received context with abortSignal
    assert.ok(recordedSelectionContext?.abortSignal, 'selection received context with abortSignal');

    // Verify prices fetch received combined signal
    assert.ok(recordedFetchSignal, 'prices fetch received signal');
    assert.equal(recordedFetchSignal.aborted, false);

    // Abort controller and verify direct readContext signals reflect the abort
    ctrl.abort();
    assert.equal(recordedQuotaContext.abortSignal.aborted, true, 'quota signal aborted');
    assert.equal(recordedInheritedToolsContext.abortSignal.aborted, true, 'inherited tools signal aborted');
  } finally {
    Object.assign(adapterRegistry, original);
    global.fetch = origFetch;
    if (savedPricesUrl === undefined) delete process.env.coagent8_PRICES_URL;
    else process.env.coagent8_PRICES_URL = savedPricesUrl;
  }
});

test('EXEC-001-T11b: model view stays cheap: cached probes, catalogs, and prices are not refreshed', async () => {
  const { runModelReport } = require('../../src/diagnostics/doctor.ts');
  const { probeBackend, readModelCatalog } = require('../../src/backends/probe-cache.ts');
  const { readPrices } = require('../../src/models/prices.ts');
  const original = { ...adapterRegistry };
  const origFetch = global.fetch;
  const savedPricesUrl = process.env.coagent8_PRICES_URL;

  let probeCalls = 0;
  let catalogCalls = 0;
  let fetchCalls = 0;

  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        probe: async () => {
          probeCalls++;
          return {
            id,
            installed: id === 'codex',
            version: '1.0.0',
            executionSupported: true,
            authStatus: 'authenticated',
          };
        },
        listModels: async () => {
          catalogCalls++;
          return { source: 'fixture', models: [{ id: 'model-cheap', efforts: [] }] };
        },
      };
    }

    process.env.coagent8_PRICES_URL = 'http://prices.cheap.test/api/v1/models';
    global.fetch = async () => {
      fetchCalls++;
      return {
        ok: true,
        headers: { get: () => null },
        body: (async function* () {
          yield Buffer.from(JSON.stringify({ data: [{ id: 'x/model-cheap', pricing: { completion: '0.000001' } }] }));
        })(),
      };
    };

    // Warm probe and catalog cache
    await probeBackend('codex');
    await readModelCatalog('codex');

    // Warm prices with young prices
    await readPrices({ fresh: true, models: ['model-cheap'] });

    // Reset counters
    probeCalls = 0;
    catalogCalls = 0;
    fetchCalls = 0;

    // Call runModelReport
    const report = await runModelReport({ backend: 'codex' });
    assert.ok(report);
    assert.equal(report.scope, 'models');

    // Assert no fresh calls
    assert.equal(probeCalls, 0, 'no fresh probe during model report');
    assert.equal(catalogCalls, 0, 'no fresh catalog during model report');
    assert.equal(fetchCalls, 0, 'no price refresh during model report');
  } finally {
    Object.assign(adapterRegistry, original);
    global.fetch = origFetch;
    if (savedPricesUrl === undefined) delete process.env.coagent8_PRICES_URL;
    else process.env.coagent8_PRICES_URL = savedPricesUrl;
  }
});

test('AX-005b: a completed agy turn turns an unverified sign-in into ready, with its model and time', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { probeBackend, recordTurnSuccess } = require('../../src/backends/probe-cache.ts');
  const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.agy = {
      ...original.agy,
      inspectQuota: async () => undefined,
      probe: async () => ({
        id: 'agy',
        installed: true,
        executionSupported: true,
        version: 'agy-ready-fixture',
        authStatus: 'unknown',
        capabilities: { resume: true, streaming: true, reasoningEffort: true },
      }),
    };
    await saveConfig({ routing: { allowedBackends: ['codex', 'claude', 'agy'] } });
    const before = await runDoctor({ backend: 'agy' });
    assert.equal(before.readiness.agy.state, 'sign_in_unverified');
    assert.deepEqual(before.ready_backends, []);
    const probe = await probeBackend('agy');
    await recordTurnSuccess('agy', 'gemini-3.8-flash', probe);
    const after = await runDoctor({ backend: 'agy' });
    assert.equal(after.readiness.agy.state, 'ready');
    assert.deepEqual(after.ready_backends, ['agy']);
    assert.equal(after.readiness.agy.lastSuccess.model, 'gemini-3.8-flash');
    const summary = formatDoctorSummary(after);
    // On Windows the fixture's empty agy profile is verified through its `mcp list` and `plugin list`;
    // a profile no turn created yet is reported as such (#224).
    const { getAgyProfileDir } = require('../../src/paths.ts');
    const reach =
      process.platform === 'win32' && !fs.existsSync(getAgyProfileDir())
        ? 'CoAgent8 agy profile not created yet; the first agy turn creates and verifies it'
        : process.platform === 'win32'
          ? 'commands, web search and network on the host, no Context7, no MCP servers or plugins of yours \\(CoAgent8 agy profile, none as checked from .*; every turn checks again in its own directory\\)'
          : 'commands, web search, network and your agy MCP servers and plugins on the host in a turn, no Context7 from CoAgent8';
    assert.match(
      summary,
      new RegExp(
        `^agy: ready - agy-ready-fixture .* - last turn \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC on gemini-3\\.8-flash - ${reach}$`,
        'm',
      ),
    );
    // An invalid model name is not recorded as evidence.
    await recordTurnSuccess('agy', '', probe);
    assert.equal((await runDoctor({ backend: 'agy' })).readiness.agy.lastSuccess.model, 'gemini-3.8-flash');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('AX-005a: a measured zero quota is reported as exhausted, not as a rate limit', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.agy = {
      ...original.agy,
      inspectQuota: async () => ({
        measured: true,
        window: 'weekly',
        usedPercent: 100,
        headroomPercent: 0,
        resetsAt: '2026-10-26T00:00:00Z',
      }),
      probe: async () => ({
        id: 'agy',
        installed: true,
        executionSupported: true,
        version: 'agy-zero-quota-fixture',
        authStatus: 'authenticated',
        capabilities: { resume: true, streaming: true, reasoningEffort: true },
      }),
    };
    await saveConfig({ routing: { allowedBackends: ['codex', 'claude', 'agy'] } });
    const report = await runDoctor({ backend: 'agy' });
    assert.equal(report.readiness.agy.state, 'quota_exhausted', JSON.stringify(report.readiness.agy));
    assert.equal(report.readiness.agy.evidence, 'Quota exhausted until 2026-10-26T00:00:00Z.');
    assert.deepEqual(report.ready_backends, []);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('doctor and model report show VS Code setting as the default model source when an editor setting overrides config.json', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { runModelReport, formatDoctorSummary, formatModelSummary } = require('../../src/diagnostics/doctor.ts');
  const { EDITOR_SETTINGS_ENV } = require('../../src/config-overrides.ts');
  const original = { ...adapterRegistry };
  const savedEditorEnv = process.env[EDITOR_SETTINGS_ENV];
  try {
    adapterRegistry.agy = {
      ...original.agy,
      inspectQuota: async () => undefined,
      probe: async () => ({
        id: 'agy',
        installed: true,
        executionSupported: true,
        version: 'agy-editor-fixture',
        authStatus: 'authenticated',
        capabilities: { resume: true, streaming: true, reasoningEffort: true },
      }),
      listModels: async () => ({
        source: 'agy fixture',
        models: [{ id: 'gemini-3.8-flash', efforts: ['high', 'low'], effortRequired: true }],
      }),
    };
    await saveConfig({
      routing: { allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
    });

    process.env[EDITOR_SETTINGS_ENV] = JSON.stringify({ 'agy.defaultModel': 'gemini-3.8-flash-high' });
    const doctorReport = await runDoctor({ backend: 'agy', quota: false });
    assert.equal(doctorReport.defaultModels.agy.model, 'gemini-3.8-flash-high');
    assert.equal(doctorReport.defaultModels.agy.source, 'editor');
    assert.match(formatDoctorSummary(doctorReport), /agy: [^\n]* - model gemini-3\.8-flash-high \(VS Code setting/);

    const modelReport = await runModelReport({ backend: 'agy' });
    assert.equal(modelReport.backends.agy.defaultModel.model, 'gemini-3.8-flash-high');
    assert.equal(modelReport.backends.agy.defaultModel.source, 'editor');
    assert.equal(modelReport.selection.find(row => row.model === 'gemini-3.8-flash').defaultSource, 'editor');
    assert.match(formatModelSummary(modelReport), /agy [^\n]* - model gemini-3\.8-flash-high \(VS Code setting/);

    process.env[EDITOR_SETTINGS_ENV] = JSON.stringify({ 'agy.defaultModel': '' });
    const fallbackDoctor = await runDoctor({ backend: 'agy', quota: false });
    assert.equal(fallbackDoctor.defaultModels.agy.model, 'gemini-3.8-flash-low');
    assert.equal(fallbackDoctor.defaultModels.agy.source, 'config');
    assert.match(formatDoctorSummary(fallbackDoctor), /agy: [^\n]* - model gemini-3\.8-flash-low \(config\.json/);
  } finally {
    Object.assign(adapterRegistry, original);
    if (savedEditorEnv === undefined) delete process.env[EDITOR_SETTINGS_ENV];
    else process.env[EDITOR_SETTINGS_ENV] = savedEditorEnv;
  }
});

test('#254/#263: doctor and model report show "not responding" and retry guidance when probeError is set', async t => {
  const { formatDoctorSummary, formatModelSummary, runModelReport } = require('../../src/diagnostics/doctor.ts');
  const original = { ...adapterRegistry };
  t.after(() => Object.assign(adapterRegistry, original));

  const counts = { probe: 0, quota: 0, models: 0, tools: 0, observe: 0 };
  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => {
        if (id === 'agy') counts.quota++;
        return undefined;
      },
      listModels: async () => {
        if (id === 'agy') counts.models++;
        return undefined;
      },
      inheritedTools: async () => {
        if (id === 'agy') counts.tools++;
        return undefined;
      },
      observeModel: async requested => {
        if (id === 'agy') counts.observe++;
        return requested;
      },
      probe: async () => {
        if (id === 'agy') {
          counts.probe++;
          return {
            id: 'agy',
            name: 'Google Gemini (Antigravity agy)',
            command: 'agy',
            installed: false,
            probeError: 'timeout',
            probeTimeoutMs: 10_000,
            executionSupported: false,
            authStatus: 'unknown',
          };
        }
        return {
          id,
          installed: true,
          version: '1.0.0',
          executionSupported: true,
          authStatus: 'authenticated',
          config: { defaultModel: `${id}-model` },
          capabilities: { resume: true, streaming: true, reasoningEffort: true },
        };
      },
    };
  }
  await saveConfig({
    defaultBackend: null,
    routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
    backends: { codex: {}, claude: {}, agy: {} },
  });

  const report = await runDoctor({ quota: false });
  assert.equal(counts.probe, 1, 'doctor probes a persistently stalled/transient backend only once');
  assert.equal(counts.quota, 0, 'doctor skips inspectQuota for a not_responding backend');
  assert.equal(counts.models, 0, 'doctor skips listModels for a not_responding backend');
  assert.equal(counts.tools, 0, 'doctor skips inheritedTools for a not_responding backend');
  assert.equal(counts.observe, 0, 'doctor skips observeModel for a not_responding backend');
  assert.equal(report.readiness.agy.state, 'not_responding');
  assert.match(report.readiness.agy.evidence, /did not answer its version probe/);
  assert.ok(!report.installed_backends.includes('agy'));
  assert.ok(report.recommendations.some(line => line.includes('agy:') && /timed out/.test(line) && /retry/i.test(line)));
  assert.ok(!report.recommendations.some(line => line.includes('agy CLI missing')));

  const summary = formatDoctorSummary(report);
  assert.match(summary, /^agy: not responding$/m);
  assert.doesNotMatch(summary, /^agy: not installed$/m);

  const modelReport = await runModelReport();
  assert.equal(counts.probe, 2, 'model report probes once without repeating via readModelCatalog');
  assert.equal(counts.models, 0);
  assert.equal(counts.observe, 0);
  assert.equal(modelReport.backends.agy.probeError, 'timeout');
  const modelSummary = formatModelSummary(modelReport);
  assert.match(modelSummary, /^agy: not responding$/m);
  assert.doesNotMatch(modelSummary, /^agy: not installed$/m);
});

test('#254/#263: runDoctor reports not_responding within budget when fixture CLI persistently hangs', async t => {
  const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const savedMode = process.env.AGY_FIXTURE_MODE;
  t.after(() => {
    if (savedMode === undefined) delete process.env.AGY_FIXTURE_MODE;
    else process.env.AGY_FIXTURE_MODE = savedMode;
  });

  await saveConfig({
    defaultBackend: null,
    routing: { strategy: 'fixed', allowedBackends: ['agy'] },
    backends: { agy: {} },
  });

  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  const budget = createExecutionBudget({ totalBudgetMs: 22_000, teardownAllowanceMs: 3_000 });
  try {
    // 5s initial + 10s retry (15s) fits inside the 19s execution budget, whereas repeating the probe
    // via readModelCatalog would take ~30s and blow the deadline; doctor settles with not_responding.
    const report = await runDoctor({ backend: 'agy', quota: false, budget });
    assert.equal(report.readiness.agy.state, 'not_responding');
    assert.match(formatDoctorSummary(report), /^agy: not responding$/m);
  } finally {
    budget.dispose();
  }
});

for (const [mode, what] of [
  ['hang-config', 'never answers'],
  ['exit-config', 'ends the process'],
]) {
  test(`doctor reports the Codex web search as unknown when config/read ${what} (#227)`, async t => {
    const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
    const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
    const saved = { mode: process.env.CODEX_FIXTURE_MODE, pid: process.env.CODEX_FIXTURE_CONFIG_PID };
    const pidFile = path.join(tempDir, `${mode}.pid`);
    t.after(() => {
      for (const [name, value] of [
        ['CODEX_FIXTURE_MODE', saved.mode],
        ['CODEX_FIXTURE_CONFIG_PID', saved.pid],
      ]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    await saveConfig({ defaultBackend: null, routing: { strategy: 'fixed', allowedBackends: ['codex'] }, backends: { codex: {} } });
    process.env.CODEX_FIXTURE_MODE = mode;
    process.env.CODEX_FIXTURE_CONFIG_PID = pidFile;
    // Far more than the read's own limit: only that limit lets a silent server be reported in time.
    const budget = createExecutionBudget({ totalBudgetMs: 45_000 });
    const started = Date.now();
    try {
      const report = await runDoctor({ backend: 'codex', quota: false, budget });
      assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
      assert.match(report.turnReach.codex, /web search \(unless web_search is disabled/);
      assert.ok(report.backends.codex.models.length, 'the rest of the report is there');
      assert.match(formatDoctorSummary(report), /web search \(unless web_search is disabled in the Codex configuration\)/);
      if (mode === 'hang-config') {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'no process is left');
      }
    } finally {
      budget.dispose();
    }
  });
}

test('doctor keeps time to finish when config/read hangs and the budget is below the read limit (#227)', async t => {
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const saved = process.env.CODEX_FIXTURE_MODE;
  t.after(() => {
    if (saved === undefined) delete process.env.CODEX_FIXTURE_MODE;
    else process.env.CODEX_FIXTURE_MODE = saved;
  });
  await saveConfig({ defaultBackend: null, routing: { strategy: 'fixed', allowedBackends: ['codex'] }, backends: { codex: {} } });
  process.env.CODEX_FIXTURE_MODE = 'hang-config';
  // Below the read's own limit of 10 s, and half of it is far more than the fixture's other reads take.
  const budget = createExecutionBudget({ totalBudgetMs: 9_500, teardownAllowanceMs: 500 });
  try {
    const report = await runDoctor({ backend: 'codex', quota: false, budget });
    assert.match(report.turnReach.codex, /web search \(unless web_search is disabled/);
    assert.ok(report.backends.codex.models.length, 'the rest of the report is there');
  } finally {
    budget.dispose();
  }
});

test('a cancel by the caller during the Codex web search read ends doctor (#227)', async t => {
  const saved = adapterRegistry.codex.webSearchSetting;
  t.after(() => {
    adapterRegistry.codex.webSearchSetting = saved;
  });
  await saveConfig({ defaultBackend: null, routing: { strategy: 'fixed', allowedBackends: ['codex'] }, backends: { codex: {} } });
  const controller = new AbortController();
  adapterRegistry.codex.webSearchSetting = async () => {
    controller.abort();
    throw new Error('read cancelled');
  };
  await assert.rejects(runDoctor({ backend: 'codex', quota: false, signal: controller.signal }));
});

test('#295: doctor reports running runtime build (version and 8-char bundle digest) in report, summary, and MCP tool', async t => {
  const { createHash } = require('node:crypto');
  const { formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
  const { handleDoctor } = require('../../src/mcp/tools/doctor.tool.ts');
  const { resetRuntimeBuildTrackingForTest, RUNTIME_BUILD_REPLACED_LABEL } = require('../../src/paths.ts');
  const runtimePathSymbol = Symbol.for('coagent8.runtimePath');
  const prevRuntimePath = globalThis[runtimePathSymbol];
  const fakeBundle = path.join(tempDir, 'fake-runtime-index.cjs');
  const bundleContent = '// fixture runtime bundle for #295\n';
  fs.writeFileSync(fakeBundle, bundleContent);
  const expectedDigest = createHash('sha256').update(bundleContent).digest('hex').slice(0, 8);
  globalThis[runtimePathSymbol] = fakeBundle;
  resetRuntimeBuildTrackingForTest(fakeBundle);
  const original = { ...adapterRegistry };
  t.after(() => {
    Object.assign(adapterRegistry, original);
    if (prevRuntimePath === undefined) delete globalThis[runtimePathSymbol];
    else globalThis[runtimePathSymbol] = prevRuntimePath;
    resetRuntimeBuildTrackingForTest();
  });

  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => undefined,
      probe: async () => ({
        id,
        installed: false,
        executionSupported: false,
        authStatus: 'unauthenticated',
        capabilities: { resume: false, streaming: false, reasoningEffort: false },
      }),
    };
  }

  const report = await runDoctor({ quota: false });
  const expectedBuild = `${report.server_version} (${expectedDigest})`;
  assert.equal(report.runtime_build, expectedBuild);
  assert.ok(formatDoctorSummary(report).includes(`v${expectedBuild}`), formatDoctorSummary(report));

  const mcpSummary = await handleDoctor({ scope: 'health' });
  assert.ok(mcpSummary.content[0].text.includes(`v${expectedBuild}`), mcpSummary.content[0].text);
  const mcpFull = await handleDoctor({ scope: 'health', detail: 'full' });
  assert.equal(mcpFull.structuredContent.runtime_build, expectedBuild);

  // Once lazily computed, overwriting the bundle on disk keeps the cached startup digest.
  fs.writeFileSync(fakeBundle, '// replaced bundle content after first doctor call\n');
  const reportAfterReplace = await runDoctor({ quota: false });
  assert.equal(reportAfterReplace.runtime_build, expectedBuild);

  // If the startup bundle is replaced on disk BEFORE doctor ever hashes it, doctor reports
  // the replacement sentinel rather than hashing the new file.
  const fakeBundle2 = path.join(tempDir, 'fake-runtime-replaced-before-doctor.cjs');
  fs.writeFileSync(fakeBundle2, '// startup build v1\n');
  globalThis[runtimePathSymbol] = fakeBundle2;
  resetRuntimeBuildTrackingForTest(fakeBundle2);
  fs.writeFileSync(fakeBundle2, '// replaced build v2 with different size before first doctor call\n');
  const reportReplacedBeforeDoctor = await runDoctor({ quota: false });
  const expectedReplacedBuild = `${reportReplacedBeforeDoctor.server_version} (${RUNTIME_BUILD_REPLACED_LABEL})`;
  assert.equal(reportReplacedBeforeDoctor.runtime_build, expectedReplacedBuild);
  assert.ok(formatDoctorSummary(reportReplacedBeforeDoctor).includes(`v${expectedReplacedBuild}`));
});

test('#341: doctor and model reports show effective limits.maxEventLineMiB (default, custom, and off)', async t => {
  const { formatDoctorSummary, formatModelSummary, runModelReport } = require('../../src/diagnostics/doctor.ts');
  const original = { ...adapterRegistry };
  t.after(async () => {
    Object.assign(adapterRegistry, original);
    await saveConfig({
      defaultBackend: null,
      limits: undefined,
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
    });
  });

  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => undefined,
      probe: async () => ({
        id,
        installed: false,
        executionSupported: false,
        authStatus: 'unauthenticated',
        capabilities: { resume: false, streaming: false, reasoningEffort: false },
      }),
    };
  }

  // Default: 16 MiB in structured limits.
  await saveConfig({ limits: undefined });
  const defaultHealth = await runDoctor({ quota: false });
  assert.equal(defaultHealth.limits.maxEventLineMiB, 16);
  const defaultModels = await runModelReport();
  assert.equal(defaultModels.limits.maxEventLineMiB, 16);

  // Custom MiB value appears in structured limits and summary notes.
  await saveConfig({ limits: { maxEventLineMiB: 32 } });
  const customHealth = await runDoctor({ quota: false });
  assert.equal(customHealth.limits.maxEventLineMiB, 32);
  assert.match(formatDoctorSummary(customHealth), /event line 32 MiB/);
  const customModels = await runModelReport();
  assert.equal(customModels.limits.maxEventLineMiB, 32);
  assert.match(formatModelSummary(customModels), /event line 32 MiB/);

  // null (off) appears as null in structured limits and "event line off" in summaries.
  await saveConfig({ limits: { maxEventLineMiB: null } });
  const offHealth = await runDoctor({ quota: false });
  assert.equal(offHealth.limits.maxEventLineMiB, null);
  assert.match(formatDoctorSummary(offHealth), /event line off/);
  const offModels = await runModelReport();
  assert.equal(offModels.limits.maxEventLineMiB, null);
  assert.match(formatModelSummary(offModels), /event line off/);
});

test('a long list of recommendations does not cut the section about the data out of the summary', async () => {
  const { formatDoctorSummary, DOCTOR_SUMMARY_MAX_BYTES } = require('../../src/diagnostics/doctor.ts');
  const { redactDiagnostic } = require('../../src/security/redaction.ts');
  const { report } = await doctorWithAgyTools('linux', async () => ({ mcpServers: [], plugins: [] }));
  const recommendations = Array.from({ length: 40 }, (_, n) => `recommendation ${n} ${'x'.repeat(100)}`);
  const text = formatDoctorSummary({ ...report, recommendations, data: ['Data in D: moved.', 'Backups of the old folders: B'] });
  assert.match(redactDiagnostic(text, DOCTOR_SUMMARY_MAX_BYTES), /Data in D: moved\.\nBackups of the old folders: B\n- recommendation 0/);
});
