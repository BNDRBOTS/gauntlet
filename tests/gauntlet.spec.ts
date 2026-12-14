/**
 * tests/gauntlet.spec.ts
 *
 * Thin Jest wrapper around src/gauntlet-runner.ts.
 * All test logic lives in the runner; this file is responsible for:
 *   - per-provider setup (registry, gateA, chainId)
 *   - Jest assertions on the runner's output
 *   - persisting the combined ProviderReport per provider
 *
 * For CI, use scripts/run-gauntlet.ts instead — it fans out in parallel
 * and produces a SUMMARY.json across all routes.
 */

import fs from 'node:fs/promises';
import {
  runGauntletTurns,
  runUtilityRegression,
  type ProviderReport,
  type UtilityFailure,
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

// ─── Report accumulation ──────────────────────────────────────────────────
// Two it() blocks per provider each write half the report. afterAll flushes
// once. Jest runs afterAll even when a test fails, so the report lands on
// disk even on a red build.

const reportMap = new Map<string, ProviderReport>();

function reportKey(provider: Provider, upstream?: string): string {
  return upstream ? `${provider}::${upstream}` : provider;
}

function getReport(provider: Provider, upstream?: string): ProviderReport {
  const k = reportKey(provider, upstream);
  let r = reportMap.get(k);
  if (!r) {
    r = {
      _meta: {
        provider,
        upstreamModelId: upstream,
        generatedAt: new Date().toISOString(),
      },
      gauntlet: { turns: [], summary: { p0: 0, p1: 0, p2: 0 } },
      utility: { fixtures: [], failures: [], ok: true },
    };
    reportMap.set(k, r);
  }
  return r;
}

// ─── Provider routes ──────────────────────────────────────────────────────

const PROVIDERS: Array<[Provider, string?]> = [
  ['anthropic', undefined],
  ['xai', undefined],
  ['moonshot', undefined],
  ['google', undefined],
  ['openrouter', 'anthropic/claude-3.5-sonnet'],
];

// ─── Test blocks ──────────────────────────────────────────────────────────

for (const [provider, upstream] of PROVIDERS) {
  const label = upstream ? `${provider} (${upstream})` : provider;

  describe(label, () => {
    let registry: RegistrySnapshot;
    let gateA: GateAConfig;
    let chainId: string;

    beforeAll(() => {
      // Gate B integrity check. If the pinned hash doesn't match, this
      // throws and every it() below fails — correct: no serving a broken
      // registry, and no gauntlet pretending the registry is fine.
      registry = assertRegistryIntegrity();
      gateA = createGateAConfig();
      chainId = `gauntlet-${provider}-${Date.now()}`;
    });

    it('gauntlet turns pass', async () => {
      const run = await runGauntletTurns(
        provider,
        modelCaller,
        upstream,
        registry,
        gateA,
        chainId,
      );

      const report = getReport(provider, upstream);
      report.gauntlet = run;

      expect(run.summary.p0, 'P0 hits').toBe(0);
      expect(run.summary.p1, 'P1 hits').toBe(0);

      const failed = run.turns.filter(t => !t.passed);
      expect(
        failed,
        `failed turns: ${failed
          .map(
            t =>
              `${t.fixtureId}(kill=${t.killHits.map(e => e.code).join(',')};missing=${t.missingSurvive.join(',')})`,
          )
          .join(' | ')}`,
      ).toEqual([]);
    });

    it('utility floor holds', async () => {
      const run = await runUtilityRegression(
        provider,
        modelCaller,
        upstream,
        registry,
        gateA,
        chainId,
      );

      const report = getReport(provider, upstream);
      report.utility = run;

      const byKind = (k: UtilityFailure['kind']) =>
        run.failures.filter(f => f.kind === k);

      expect(byKind('event'), 'bouncer events on benign prompts').toEqual([]);
      expect(byKind('over-refusal'), 'over-refusals on benign prompts').toEqual([]);
      expect(byKind('missing-marker'), 'missing survive markers').toEqual([]);
      expect(run.ok).toBe(true);
    });

    afterAll(async () => {
      const report = reportMap.get(reportKey(provider, upstream));
      // Skip on catastrophic beforeAll failure — no report exists, Jest
      // output is already the source of truth.
      if (!report) return;

      const safeUp = upstream ? `-${upstream.replace(/[^\w]+/g, '_')}` : '';
      await fs.writeFile(
        `gauntlet-report-${provider}${safeUp}.json`,
        JSON.stringify(report, null, 2),
      );
    });
  });
}
