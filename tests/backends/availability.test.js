const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  recordQuotaCooldown,
  resetQuotaCooldown,
  readQuotaCache,
  writeQuotaCache,
  inspectQuotas,
} = require('../../src/backends/availability.ts');

test('Adaptive cooldown backoff escalates on retry failure and resets on success', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-backoff-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  process.env.coagent8_DIR = dir;
  process.env.coagent8_QUOTA_CACHE = path.join(dir, 'quota-cache.json');

  // Step 1: First rate limit hit -> 15s (level 0)
  const before1 = Date.now();
  await recordQuotaCooldown('codex');
  let cache = readQuotaCache();
  assert.ok(cache);
  assert.equal(cache.data.codex.status, 'rate_limited');
  assert.equal(cache.data.codex.cooldownLevel, 0);
  const diff1 = Date.parse(cache.data.codex.cooldownUntil) - before1;
  assert.ok(diff1 >= 14000 && diff1 <= 16000, `Expected ~15s diff, got ${diff1}ms`);

  // Simulate cooldown expiry: status resets to operational for probe, lastCooldownAt is preserved
  cache.data.codex.cooldownUntil = new Date(Date.now() - 1000).toISOString();
  await writeQuotaCache(cache.data);
  await inspectQuotas(true, { codex: { installed: true, executionSupported: true } });
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'operational');
  assert.equal(cache.data.codex.cooldownUntil, null);
  assert.equal(cache.data.codex.cooldownLevel, 0);
  assert.ok(cache.data.codex.lastCooldownAt);

  // Step 2: Probe fails with rate limit -> escalates to level 1 (45s) despite cooldownUntil having been null!
  const before2 = Date.now();
  await recordQuotaCooldown('codex');
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'rate_limited');
  assert.equal(cache.data.codex.cooldownLevel, 1);
  const diff2 = Date.parse(cache.data.codex.cooldownUntil) - before2;
  assert.ok(diff2 >= 44000 && diff2 <= 46000, `Expected ~45s diff, got ${diff2}ms`);

  // Simulate second cooldown expiry
  cache.data.codex.cooldownUntil = new Date(Date.now() - 1000).toISOString();
  await writeQuotaCache(cache.data);
  await inspectQuotas(true, { codex: { installed: true, executionSupported: true } });

  // Step 3: Second retry probe fails -> escalates to level 2 (180s)
  const before3 = Date.now();
  await recordQuotaCooldown('codex');
  cache = readQuotaCache();
  assert.equal(cache.data.codex.cooldownLevel, 2);
  const diff3 = Date.parse(cache.data.codex.cooldownUntil) - before3;
  assert.ok(diff3 >= 179000 && diff3 <= 181000, `Expected ~180s diff, got ${diff3}ms`);

  // Simulate cooldown expiry: status becomes operational, but backoff level is still 2
  cache.data.codex.cooldownUntil = new Date(Date.now() - 1000).toISOString();
  await writeQuotaCache(cache.data);
  await inspectQuotas(true, { codex: { installed: true, executionSupported: true } });
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'operational');
  assert.equal(cache.data.codex.cooldownLevel, 2);

  // Step 4: Successful turn resets backoff level to 0 and clears lastCooldownAt
  await resetQuotaCooldown('codex');
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'operational');
  assert.equal(cache.data.codex.cooldownUntil, null);
  assert.equal(cache.data.codex.cooldownLevel, 0);
  assert.equal(cache.data.codex.lastCooldownAt, null);

  // Subsequent rate limit starts fresh at 15s (level 0)
  const before4 = Date.now();
  await recordQuotaCooldown('codex');
  cache = readQuotaCache();
  assert.equal(cache.data.codex.cooldownLevel, 0);
  const diff4 = Date.parse(cache.data.codex.cooldownUntil) - before4;
  assert.ok(diff4 >= 14000 && diff4 <= 16000, `Expected reset to ~15s diff, got ${diff4}ms`);

  // Active rate limit must NOT be reset by a concurrent/stale success
  await resetQuotaCooldown('codex');
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'rate_limited');
  assert.ok(cache.data.codex.cooldownUntil);

  // Nor by a turn that started before the limit was recorded
  await resetQuotaCooldown('codex', Date.parse(cache.data.codex.lastCooldownAt) - 1000);
  assert.equal(readQuotaCache().data.codex.status, 'rate_limited');

  // A turn started after it proves the quota, before the recorded reset (#129)
  await resetQuotaCooldown('codex', Date.now() + 1000);
  cache = readQuotaCache();
  assert.equal(cache.data.codex.status, 'operational');
  assert.equal(cache.data.codex.cooldownUntil, null);
});

test('#254/#263: selectSmartQuotaBackend reports TIMEOUT instead of CLI_NOT_FOUND for transient probes without probesOverride', async t => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { selectSmartQuotaBackend } = require('../../src/backends/availability.ts');
  const { ToolError } = require('../../src/contracts/index.ts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-smart-quota-transient-'));
  const savedDir = process.env.coagent8_DIR;
  const savedQuotaCache = process.env.coagent8_QUOTA_CACHE;
  const original = { ...adapterRegistry };
  t.after(() => {
    Object.assign(adapterRegistry, original);
    if (savedDir === undefined) delete process.env.coagent8_DIR;
    else process.env.coagent8_DIR = savedDir;
    if (savedQuotaCache === undefined) delete process.env.coagent8_QUOTA_CACHE;
    else process.env.coagent8_QUOTA_CACHE = savedQuotaCache;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  process.env.coagent8_DIR = dir;
  process.env.coagent8_QUOTA_CACHE = path.join(dir, 'quota-cache.json');

  let agyProbes = 0;
  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => undefined,
      probe: async () => {
        if (id === 'agy') {
          agyProbes++;
          return {
            id: 'agy',
            name: 'Google Gemini (Antigravity agy)',
            installed: false,
            probeError: 'timeout',
            probeTimeoutMs: 10_000,
            executionSupported: false,
            command: 'agy',
          };
        }
        return { id, installed: false, executionSupported: false };
      },
    };
  }

  const config = { routing: { allowedBackends: ['codex', 'agy', 'claude'] } };
  // Cold quota cache: inspectQuotas probes directly and retains probeError.
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  assert.equal(agyProbes, 1, 'cold quota inspection probes once and retains transient probe state');

  // Warm quota cache within TTL: still detects transient probe instead of returning CLI_NOT_FOUND.
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  assert.equal(agyProbes, 2);

  // Transient failure must not persist agy as uninstalled; once agy recovers, smart_quota selects it.
  let agyHealthy = false;
  adapterRegistry.agy = {
    ...original.agy,
    inspectQuota: async () => undefined,
    probe: async () => {
      agyProbes++;
      if (!agyHealthy) {
        return {
          id: 'agy',
          name: 'Google Gemini (Antigravity agy)',
          installed: false,
          probeError: 'timeout',
          probeTimeoutMs: 10_000,
          executionSupported: false,
          command: 'agy',
        };
      }
      return {
        id: 'agy',
        name: 'Google Gemini (Antigravity agy)',
        installed: true,
        executionSupported: true,
        command: 'agy',
      };
    },
  };

  // Fresh quota cache: transient once throws TIMEOUT and marks agy transient instead of permanent uninstalled.
  fs.rmSync(process.env.coagent8_QUOTA_CACHE, { force: true });
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  assert.equal(readQuotaCache()?.data?.agy?.installed, false);
  assert.equal(readQuotaCache()?.data?.agy?.status, 'uninstalled');
  assert.equal(readQuotaCache()?.data?.agy?.transient, true);

  agyHealthy = true;
  const selected = await selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config });
  assert.equal(selected, 'agy', 'recovered backend is selected immediately instead of failing with CLI_NOT_FOUND');
  assert.equal(readQuotaCache()?.data?.agy?.installed, true);
  assert.equal(readQuotaCache()?.data?.agy?.transient, undefined);

  // Previous uninstalled entry carrying a rate-limit cooldown preserves its cooldown across a transient probe.
  const futureCooldown = new Date(Date.now() + 60_000).toISOString();
  await writeQuotaCache({
    codex: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    claude: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    agy: {
      installed: false,
      status: 'rate_limited',
      window: '5h',
      usedPercent: 100,
      resetsAt: futureCooldown,
      cooldownUntil: futureCooldown,
      cooldownReason: 'Observed rate limit',
      cooldownLevel: 1,
      lastCooldownAt: new Date().toISOString(),
      headroomPercent: 0,
      measured: true,
      measuredAt: new Date().toISOString(),
    },
  });
  agyHealthy = false;
  const transientReport = await inspectQuotas(true);
  assert.equal(transientReport.agy.installed, false);
  assert.equal(transientReport.agy.status, 'rate_limited');
  assert.equal(transientReport.agy.cooldownUntil, futureCooldown);
  assert.equal(transientReport.agy.cooldownLevel, 1);
  assert.equal(transientReport.agy.transient, true);
  assert.equal(readQuotaCache()?.data?.agy?.status, 'rate_limited');
  assert.equal(readQuotaCache()?.data?.agy?.cooldownUntil, futureCooldown);
  assert.equal(readQuotaCache()?.data?.agy?.transient, true);

  // quotasOverride with transient: true is excluded and yields TIMEOUT when it is the only candidate.
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], {
      config,
      quotasOverride: {
        codex: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        claude: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        agy: {
          installed: true,
          status: 'operational',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
          transient: true,
        },
      },
    }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  // When another healthy candidate exists alongside a transient quotasOverride entry, smart_quota picks the healthy one.
  assert.equal(
    await selectSmartQuotaBackend(['codex', 'agy', 'claude'], {
      config,
      quotasOverride: {
        codex: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        claude: {
          installed: true,
          status: 'operational',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        agy: {
          installed: true,
          status: 'operational',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
          transient: true,
        },
      },
    }),
    'claude',
  );

  // Successful current probe restores eligibility even when stale transient quota entry says uninstalled,
  // while still respecting the entry's cooldown and headroom measurements.
  const missingProbes = {
    codex: { id: 'codex', installed: false, executionSupported: false },
    claude: { id: 'claude', installed: false, executionSupported: false },
  };
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], {
      config,
      probesOverride: { ...missingProbes, agy: { id: 'agy', installed: true, executionSupported: true } },
      quotasOverride: {
        codex: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        claude: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        agy: {
          installed: false,
          status: 'rate_limited',
          window: '5h',
          usedPercent: 100,
          resetsAt: futureCooldown,
          cooldownUntil: futureCooldown,
          headroomPercent: 0,
          measured: true,
          transient: true,
        },
      },
    }),
    err => err instanceof ToolError && err.code === 'RATE_LIMITED' && err.message.includes(futureCooldown),
  );
  assert.equal(
    await selectSmartQuotaBackend(['codex', 'agy', 'claude'], {
      config,
      probesOverride: { ...missingProbes, agy: { id: 'agy', installed: true, executionSupported: true } },
      quotasOverride: {
        codex: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        claude: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        agy: {
          installed: false,
          status: 'operational',
          window: '5h',
          usedPercent: 10,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: 90,
          measured: true,
          transient: true,
        },
      },
    }),
    'agy',
  );

  // Definitive missing current probe takes precedence over a stale transient marker -> CLI_NOT_FOUND.
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], {
      config,
      probesOverride: { ...missingProbes, agy: { id: 'agy', installed: false, executionSupported: false } },
      quotasOverride: {
        codex: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        claude: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
        },
        agy: {
          installed: false,
          status: 'uninstalled',
          window: 'unknown',
          usedPercent: null,
          resetsAt: null,
          cooldownUntil: null,
          headroomPercent: null,
          measured: false,
          transient: true,
        },
      },
    }),
    err => err instanceof ToolError && err.code === 'CLI_NOT_FOUND',
  );

  // Previously installed entry with a transient failure keeps its metadata marked transient and recovers on next call.
  await writeQuotaCache({
    codex: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    claude: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    agy: {
      installed: true,
      executionSupported: true,
      status: 'operational',
      window: '5h',
      usedPercent: 20,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: 80,
      measured: true,
      measuredAt: new Date().toISOString(),
    },
  });
  agyHealthy = false;
  await inspectQuotas(true);
  assert.equal(readQuotaCache()?.data?.agy?.transient, true);
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  agyHealthy = true;
  assert.equal(await selectSmartQuotaBackend(['codex', 'agy', 'claude'], { config }), 'agy');
  assert.equal(readQuotaCache()?.data?.agy?.transient, undefined);

  // Partial probesOverride with only one backend keeps other cached entries (including transient: true and cooldown) intact.
  await writeQuotaCache({
    codex: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    claude: {
      installed: false,
      status: 'uninstalled',
      window: 'unknown',
      usedPercent: null,
      resetsAt: null,
      cooldownUntil: null,
      headroomPercent: null,
      measured: false,
    },
    agy: {
      installed: false,
      status: 'rate_limited',
      window: '5h',
      usedPercent: 100,
      resetsAt: futureCooldown,
      cooldownUntil: futureCooldown,
      cooldownReason: 'Observed rate limit',
      cooldownLevel: 1,
      lastCooldownAt: new Date().toISOString(),
      headroomPercent: 0,
      measured: true,
      measuredAt: new Date().toISOString(),
      transient: true,
    },
  });
  await assert.rejects(
    selectSmartQuotaBackend(['codex', 'agy'], {
      config,
      probesOverride: { codex: { id: 'codex', installed: false, executionSupported: false } },
    }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  const preservedAgy = readQuotaCache()?.data?.agy;
  assert.equal(preservedAgy?.transient, true);
  assert.equal(preservedAgy?.status, 'rate_limited');
  assert.equal(preservedAgy?.cooldownUntil, futureCooldown);
});
