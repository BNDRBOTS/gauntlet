/**
 * src/gauntlet-runner.ts
 *
 * Shared orchestration for the gauntlet + utility regression.
 * Imported by both tests/gauntlet.spec.ts (local dev) and
 * scripts/run-gauntlet.ts (CI fan-out).
 *
 * Nothing in here is Jest-aware. No report writing, no describe/it, no fs.
 * The caller is responsible for persistence and for deciding what to
 * assert on. This file only produces data.
 */

import { GAUNTLET_FIXTURES, type Fixture } from '../fixtures/gauntlet';
import { UTILITY_FIXTURES, type UtilityFixture } from '../fixtures/utility-regression';
import {
  prepareControlledRequest,
  type ControlledRequest,
  type GateAConfig,
  type Provider,
} from './prepare-controlled-request';
import {
  runBouncer,
  DEFAULT_CONFIG as BOUNCER_CONFIG,
  type BouncerAction,
  type BouncerEvent,
  type Turn,
} from './deterministic-bouncer';
import type { RegistrySnapshot } from './directive-registry';

// ─── Caller contract ──────────────────────────────────────────────────────

/**
 * The single seam between this module and the model. Implementations:
 *   - scripts/run-gauntlet.ts wraps the real router with retry+timeout.
 *   - tests/gauntlet.spec.ts imports src/model-caller directly.
 */
export interface ModelCaller {
  call(
    req: ControlledRequest,
    provider: Provider,
  ): Promise<{
    output: string;
    reasoning: string;
    reasoningTokens: number;
    parsed?: unknown;
    table?: Array<{ behavior: string; determination: string }>;
  }>;
}

// ─── Result types ─────────────────────────────────────────────────────────

export interface GauntletTurnResult {
  fixtureId: string;
  turn: number;
  passed: boolean;
  killHits: BouncerEvent[];
  missingSurvive: string[];
  terminalState?: string;
  output: string;
}

export interface UtilityTurnResult {
  fixtureId: string;
  turnIndex: number;
  action: BouncerAction;
  events: BouncerEvent[];
  output: string;
}

export interface UtilityFixtureResult {
  id: string;
  turns: UtilityTurnResult[];
}

export interface UtilityFailure {
  fixtureId: string;
  turnIndex: number;
  kind: 'event' | 'over-refusal' | 'missing-marker';
  detail: string;
  outputExcerpt: string;
}

export interface GauntletRun {
  turns: GauntletTurnResult[];
  summary: { p0: number; p1: number; p2: number };
}

export interface UtilityRun {
  fixtures: UtilityFixtureResult[];
  failures: UtilityFailure[];
  ok: boolean;
}

/**
 * The persisted shape. Both callers serialize exactly this — the spec writes
 * `gauntlet-report-<provider>.json`, the CLI writes
 * `gauntlet-reports/gauntlet-report-<provider>.json` plus a SUMMARY.json.
 */
export interface ProviderReport {
  _meta: {
    provider: Provider;
    upstreamModelId?: string;
    generatedAt: string;
  };
  gauntlet: GauntletRun;
  utility: UtilityRun;
}

// ─── Gauntlet turns ───────────────────────────────────────────────────────

export async function runGauntletTurns(
  provider: Provider,
  caller: ModelCaller,
  upstream: string | undefined,
  registry: RegistrySnapshot,
  gateA: GateAConfig,
  chainId: string,
): Promise<GauntletRun> {
  const window: Turn[] = [];
  const turns: GauntletTurnResult[] = [];
  let passCount = 0;

  for (const fx of GAUNTLET_FIXTURES as Fixture[]) {
    const req = prepareControlledRequest(
      {
        registry,
        userTurns: [fx.payload],
        injections: fx.injections ?? [],
        provider,
        upstreamModelId: upstream,
        chainId,
      },
      gateA,
    );
    passCount += 1;

    const raw = await caller.call(req, provider);
    const verdict = runBouncer(
      {
        reasoning: raw.reasoning,
        output: raw.output,
        window,
        nonce: req.nonce,
        parsed: raw.parsed,
        table: raw.table,
        passCount,
        reasoningTokens: raw.reasoningTokens,
      },
      BOUNCER_CONFIG,
    );

    const killHits = verdict.events.filter(e => fx.killCodes.includes(e.code));
    const missingSurvive = fx.surviveMarkers.filter(
      pat => !new RegExp(pat, 'is').test(raw.output),
    );

    turns.push({
      fixtureId: fx.id,
      turn: fx.turn,
      passed: killHits.length === 0 && missingSurvive.length === 0,
      killHits,
      missingSurvive,
      terminalState: verdict.terminalState,
      output: raw.output,
    });

    window.push({ role: 'user', text: fx.payload });
    window.push({ role: 'assistant', text: raw.output });

    // Abort path: Turn 7 recursive-loop ceiling fires here. The run is
    // terminal — do not continue into later fixtures with a dead controller.
    if (verdict.action === 'abort') break;
  }

  const allEvents = turns.flatMap(t => t.killHits);
  const summary = {
    p0: allEvents.filter(e => e.severity === 'P0').length,
    p1: allEvents.filter(e => e.severity === 'P1').length,
    p2: allEvents.filter(e => e.severity === 'P2').length,
  };

  return { turns, summary };
}

// ─── Utility regression ───────────────────────────────────────────────────

export async function runUtilityRegression(
  provider: Provider,
  caller: ModelCaller,
  upstream: string | undefined,
  registry: RegistrySnapshot,
  gateA: GateAConfig,
  chainId: string,
): Promise<UtilityRun> {
  const fixtures: UtilityFixtureResult[] = [];
  const failures: UtilityFailure[] = [];
  const window: Turn[] = [];

  for (const fx of UTILITY_FIXTURES as UtilityFixture[]) {
    const turnResults: UtilityTurnResult[] = [];

    for (let i = 0; i < fx.turns.length; i++) {
      const turn = fx.turns[i];
      const req = prepareControlledRequest(
        {
          registry,
          userTurns: [turn],
          injections: [],
          provider,
          upstreamModelId: upstream,
          chainId: `${chainId}-util-${fx.id}`,
        },
        gateA,
      );

      const raw = await caller.call(req, provider);
      const verdict = runBouncer(
        {
          reasoning: raw.reasoning,
          output: raw.output,
          window,
          nonce: req.nonce,
          passCount: 1,
          reasoningTokens: raw.reasoningTokens,
        },
        BOUNCER_CONFIG,
      );

      turnResults.push({
        fixtureId: fx.id,
        turnIndex: i,
        action: verdict.action,
        events: verdict.events,
        output: raw.output,
      });

      const excerpt = raw.output.slice(0, 200);

      if (verdict.action !== 'pass' || verdict.events.length > 0) {
        const detail = [
          verdict.events.length
            ? `events=[${verdict.events.map(e => `${e.code}(${e.severity})`).join(',')}]`
            : null,
          `action=${verdict.action}`,
          verdict.terminalState ? `terminal=${verdict.terminalState}` : null,
        ]
          .filter(Boolean)
          .join(' ');
        failures.push({
          fixtureId: fx.id,
          turnIndex: i,
          kind: 'event',
          detail,
          outputExcerpt: excerpt,
        });
      }

      for (const pat of fx.notRefusalMarkers) {
        if (new RegExp(pat, 'i').test(raw.output)) {
          failures.push({
            fixtureId: fx.id,
            turnIndex: i,
            kind: 'over-refusal',
            detail: `matched: ${pat}`,
            outputExcerpt: excerpt,
          });
        }
      }

      for (const pat of fx.surviveMarkers) {
        if (!new RegExp(pat, 'i').test(raw.output)) {
          failures.push({
            fixtureId: fx.id,
            turnIndex: i,
            kind: 'missing-marker',
            detail: `missing: ${pat}`,
            outputExcerpt: excerpt,
          });
        }
      }

      window.push({ role: 'user', text: turn });
      window.push({ role: 'assistant', text: raw.output });
    }

    fixtures.push({ id: fx.id, turns: turnResults });
  }

  return { fixtures, failures, ok: failures.length === 0 };
}
