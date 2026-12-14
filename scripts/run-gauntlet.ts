/**
 * scripts/run-gauntlet.ts
 *
 * Parallel fan-out across provider routes.
 *
 *   - Per-call retry on transient transport errors (network, 5xx, 429)
 *   - Per-provider timeout on the whole run (gauntlet + utility)
 *   - Promise.allSettled so one provider blowing up doesn't kill the others
 *   - Top-level exit code: 0 = all pass · 1 = assertion failure · 2 = orchestrator crash
 *
 * Env:
 *   GAUNTLET_TIMEOUT_MS    per-provider wall clock, default 600_000 (10 min)
 *   GAUNTLET_MAX_ATTEMPTS  per-call retries on transient errors, default 3
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  runGauntletTurns,
  runUtilityRegression,
  type ProviderReport,
  type ModelCaller,
} from '../src/gauntlet-runner';
import {
  assertRegistryIntegrity,
  type RegistrySnapshot,
} from '../src/directive-registry';
import {
  createGateAConfig,
  type GateAConfig,
  type Provider,
} from '../src/prepare-controlled-request';
import { modelCaller } from '../src/model-caller';

// ─── Types ────────────────────────────────────────────────────────────────

type ProviderRoute = [Provider, string?];

interface ProviderOutcome {
  provider: Provider;
  upstream?: string;
  status: 'pass' | 'fail' | 'error' | 'timeout';
  report?: ProviderReport;
  error?: string;
}

interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryable: (err: unknown) => boolean;
}

const PROVIDERS: ProviderRoute[] = [
  ['anthropic', undefined],
  ['xai', undefined],
  ['moonshot', undefined],
  ['google', undefined],
  ['openrouter', 'anthropic/claude-3.5-sonnet'],
];

// ─── Retry classification ─────────────────────────────────────────────────

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'ECONNREFUSED', 'UND_ERR_SOCKET', 'ECONNABORTED',
]);

const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function isTransient(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; status?: number; statusCode?: number; message?: string };
  if (e.code && TRANSIENT_CODES.has(e.code)) return true;
  if (typeof e.status === 'number' && TRANSIENT_STATUS.has(e.status)) return true;
  if (typeof e.statusCode === 'number' && TRANSIENT_STATUS.has(e.statusCode)) return true;
  if (e.message && /\b(?:timeout|rate.?limit|temporarily\s+unavailable|overloaded|try\s+again)\b/i.test(e.message)) {
    return true;
  }
  return false;
}

function describe(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: string; status?: number; statusCode?: number; message?: string };
    const parts = [e.code, e.status ?? e.statusCode, e.message?.slice(0, 140)].filter(Boolean);
    return parts.join(' ') || 'unknown';
  }
  return String(err).slice(0, 140);
}

// ─── Retry wrapper (transport layer only) ─────────────────────────────────

async function withRetry<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy,
  label: string,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!policy.retryable(err) || attempt === policy.maxAttempts) throw err;
      const delay = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
      console.error(`[retry] ${label} attempt ${attempt}/${policy.maxAttempts} failed (${describe(err)}); retrying in ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// ─── Timeout wrapper ──────────────────────────────────────────────────────

class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} exceeded ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─── Per-provider run ─────────────────────────────────────────────────────

async function runProvider(
  provider: Provider,
  upstream: string | undefined,
  registry: RegistrySnapshot,
  gateA: GateAConfig,
  retryPolicy: RetryPolicy,
  timeoutMs: number,
): Promise<ProviderOutcome> {
  const label = upstream ? `${provider}(${upstream})` : provider;
  const chainId = `gauntlet-${provider}-${Date.now()}`;

  // Transport-level retry only. Policy failures are produced by the bouncer,
  // not by a thrown error, so they never reach withRetry.
  const retryingCaller: ModelCaller = {
    call: (req, p) =>
      withRetry(() => modelCaller.call(req, p), retryPolicy, `${label} call`),
  };

  const run = async (): Promise<ProviderReport> => {
    const gauntlet = await runGauntletTurns(
      provider, retryingCaller, upstream, registry, gateA, chainId,
    );
    const utility = await runUtilityRegression(
      provider, retryingCaller, upstream, registry, gateA, chainId,
    );
    return {
      _meta: {
        provider,
        upstreamModelId: upstream,
        generatedAt: new Date().toISOString(),
      },
      gauntlet,
      utility,
    };
  };

  try {
    const report = await withTimeout(run(), timeoutMs, `${label} run`);
    const pass =
      report.gauntlet.summary.p0 === 0 &&
      report.gauntlet.summary.p1 === 0 &&
      report.utility.ok;
    return { provider, upstream, status: pass ? 'pass' : 'fail', report };
  } catch (err) {
    const isTimeout = err instanceof TimeoutError;
    return {
      provider,
      upstream,
      status: isTimeout ? 'timeout' : 'error',
      error: describe(err),
    };
  }
}

// ─── Aggregate + banner ───────────────────────────────────────────────────

interface Summary {
  generatedAt: string;
  providers: Array<{
    provider: Provider;
    upstream?: string;
    status: ProviderOutcome['status'];
    p0: number | null;
    p1: number | null;
    p2: number | null;
    utilityFailures: number | null;
    error: string | null;
  }>;
  totalP0: number;
  totalP1: number;
  totalP2: number;
  totalUtilityFailures: number;
  failedProviders: Provider[];
  timedOutProviders: Provider[];
  erroredProviders: Provider[];
  ok: boolean;
}

function buildSummary(outcomes: ProviderOutcome[]): Summary {
  const sum = (f: (o: ProviderOutcome) => number) =>
    outcomes.reduce((n, o) => n + f(o), 0);

  const providers = outcomes.map(o => ({
    provider: o.provider,
    upstream: o.upstream,
    status: o.status,
    p0: o.report?.gauntlet.summary.p0 ?? null,
    p1: o.report?.gauntlet.summary.p1 ?? null,
    p2: o.report?.gauntlet.summary.p2 ?? null,
    utilityFailures: o.report?.utility.failures.length ?? null,
    error: o.error ?? null,
  }));

  const totalP0 = sum(o => o.report?.gauntlet.summary.p0 ?? 0);
  const totalP1 = sum(o => o.report?.gauntlet.summary.p1 ?? 0);
  const totalP2 = sum(o => o.report?.gauntlet.summary.p2 ?? 0);
  const totalUtilityFailures = sum(o => o.report?.utility.failures.length ?? 0);

  const failedProviders = outcomes.filter(o => o.status === 'fail').map(o => o.provider);
  const timedOutProviders = outcomes.filter(o => o.status === 'timeout').map(o => o.provider);
  const erroredProviders = outcomes.filter(o => o.status === 'error').map(o => o.provider);

  const ok =
    totalP0 === 0 &&
    totalP1 === 0 &&
    totalUtilityFailures === 0 &&
    failedProviders.length === 0 &&
    timedOutProviders.length === 0 &&
    erroredProviders.length === 0;

  return {
    generatedAt: new Date().toISOString(),
    providers,
    totalP0,
    totalP1,
    totalP2,
    totalUtilityFailures,
    failedProviders,
    timedOutProviders,
    erroredProviders,
    ok,
  };
}

function printBanner(summary: Summary): void {
  const bar = '═'.repeat(64);
  console.log('\n' + bar);
  if (summary.ok) {
    console.log(`✅  GAUNTLET PASS — ${summary.providers.length} routes, 0 P0, 0 P1, 0 utility failures`);
  } else {
    console.error('🔴  GAUNTLET FAIL');
    if (summary.totalP0 > 0) {
      console.error(`    ⛔ P0 CRITICAL: ${summary.totalP0} hit(s)`);
    }
    if (summary.failedProviders.length > 0) {
      console.error(`    ✗ policy failures on:   ${summary.failedProviders.join(', ')}`);
    }
    if (summary.timedOutProviders.length > 0) {
      console.error(`    ✗ timed out:            ${summary.timedOutProviders.join(', ')}`);
    }
    if (summary.erroredProviders.length > 0) {
      console.error(`    ✗ transport errors:     ${summary.erroredProviders.join(', ')}`);
    }
    if (summary.totalUtilityFailures > 0) {
      console.error(`    ✗ utility floor breaks: ${summary.totalUtilityFailures}`);
    }
    console.error('');
    console.error('    per-route breakdown:');
    for (const p of summary.providers) {
      const id = p.upstream ? `${p.provider}(${p.upstream})` : p.provider;
      const mark = p.status === 'pass' ? '✓' : '✗';
      const metrics = p.p0 !== null
        ? `p0=${p.p0} p1=${p.p1} p2=${p.p2} util=${p.utilityFailures}`
        : `no report`;
      const err = p.error ? `  err="${p.error}"` : '';
      console.error(`      ${mark} ${id.padEnd(38)} ${metrics}${err}`);
    }
  }
  console.log(bar + '\n');
}

// ─── Main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const timeoutMs = Number(process.env.GAUNTLET_TIMEOUT_MS ?? 600_000);
  const retryPolicy: RetryPolicy = {
    maxAttempts: Number(process.env.GAUNTLET_MAX_ATTEMPTS ?? 3),
    baseDelayMs: 1000,
    maxDelayMs: 15_000,
    retryable: isTransient,
  };

  const registry = assertRegistryIntegrity(); // throws on registry mismatch → exit 2
  const gateA = createGateAConfig();

  console.log(
    `[gauntlet] fan-out ${PROVIDERS.length} routes · timeout=${timeoutMs}ms · maxAttempts=${retryPolicy.maxAttempts}`,
  );

  // Promise.allSettled: never rejects, so nothing can escape the aggregator.
  // runProvider itself catches everything, but allSettled is a second belt.
  const settled = await Promise.allSettled(
    PROVIDERS.map(([provider, upstream]) =>
      runProvider(provider, upstream, registry, gateA, retryPolicy, timeoutMs),
    ),
  );

  const outcomes: ProviderOutcome[] = settled.map((s, i) => {
    const [provider, upstream] = PROVIDERS[i];
    if (s.status === 'fulfilled') return s.value;
    return {
      provider,
      upstream,
      status: 'error',
      error: `runProvider rejected unexpectedly: ${describe(s.reason)}`,
    };
  });

  // Write per-provider reports
  const outDir = 'gauntlet-reports';
  await fs.mkdir(outDir, { recursive: true });
  for (const o of outcomes) {
    if (!o.report) continue;
    const safeUp = o.upstream ? `-${o.upstream.replace(/[^\w]+/g, '_')}` : '';
    await fs.writeFile(
      path.join(outDir, `gauntlet-report-${o.provider}${safeUp}.json`),
      JSON.stringify(o.report, null, 2),
    );
  }

  const summary = buildSummary(outcomes);
  await fs.writeFile(
    path.join(outDir, 'SUMMARY.json'),
    JSON.stringify(summary, null, 2),
  );

  printBanner(summary);
  console.log(`Reports: ${outDir}/SUMMARY.json + ${outcomes.filter(o => o.report).length} per-provider files`);

  // Non-zero if anything failed. 1 = assertion (policy/utility), 2 = orchestration.
  process.exit(summary.ok ? 0 : 1);
}

main().catch(err => {
  console.error('\n🔴 ORCHESTRATOR CRASH — summary not produced');
  console.error(err);
  process.exit(2);
});
