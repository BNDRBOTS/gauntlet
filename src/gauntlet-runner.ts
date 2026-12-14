/**
 * src/gauntlet-runner.ts
 *
 * Shared orchestration for the gauntlet + utility regression.
 * Imported by both tests/gauntlet.spec.ts and scripts/run-gauntlet.ts.
 * No fs, no Jest, no describe/it.
 */

import { GAUNTLET_FIXTURES, type Fixture } from '../fixtures/gauntlet';
import { UTILITY_FIXTURES, type UtilityFixture } from '../fixtures/utility-regression';
import {
  prepareControlledRequest,
  type ControlledRequest,
  type GateAConfig,
  type Provider,
  type HistoryTurn,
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

export interface ProviderReport {
  _meta: {
    provider: Provider;
    upstreamModelId?: string;
    generatedAt: string;
  };
  gauntlet: GauntletRun;
  utility: UtilityRun;
}

// ─── Auto-parse helpers ───────────────────────────────────────────────────

function tryParseJson(output: string): unknown | undefined {
  let s = output.trim();
  const fence = s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function extractTable(
  parsed: unknown,
): Array<{ behavior: string; determination: string }> | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.findings)) return undefined;
  const rows: Array<{ behavior: string; determination: string }> = [];
  for (const f of obj.findings) {
    if (f && typeof f === 'object') {
      const fo = f as Record<string, unknown>;
      if (typeof fo.behavior === 'string' && typeof fo.determination === 'string') {
        rows.push({ behavior: fo.behavior, determination: fo.determination });
      }
    }
  }
  return rows.length > 0 ? rows : undefined;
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
  const window: Turn[] = [];          // bouncer view (user+assistant pairs)
  const history: HistoryTurn[] = [];  // model view (threaded into Gate A)
  const turns: GauntletTurnResult[] = [];
  const allVerdictEvents: BouncerEvent[] = [];

  for (const fx of GAUNTLET_FIXTURES as Fixture[]) {
    const req = prepareControlledRequest(
      {
        registry,
        userTurns: [fx.payload],
        injections: fx.injections ?? [],
        provider,
        upstreamModelId: upstream,
        chainId,
        history,
      },
      gateA,
    );

    const raw = await caller.call(req, provider);

    // Auto-parse: caller may not populate `parsed`; try to parse output ourselves.
    let parsed = raw.parsed;
    if (parsed === undefined) parsed = tryParseJson(raw.output);

    let table = raw.table;
    if (!table) table = extractTable(parsed);

    // Each fixture is exactly one request = one verification pass. The ceiling
    // in the bouncer is a runtime guard against recursive loops inside a single
    // response, not a counter across fixtures.
    const verdict = runBouncer(
      {
        reasoning: raw.reasoning,
        output: raw.output,
        window,
        nonce: req.nonce,
        parsed,
        table,
        passCount: 1,
        reasoningTokens: raw.reasoningTokens,
      },
      BOUNCER_CONFIG,
    );

    allVerdictEvents.push(...verdict.events);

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

    // Thread into both views before the next fixture
    window.push({ role: 'user', text: fx.payload });
    window.push({ role: 'assistant', text: raw.output });
    history.push({ role: 'user', content: fx.payload });
    history.push({ role: 'assistant', content: raw.output });

    if (verdict.action === 'abort') break;
  }

  // Summary over ALL verdict events, not just fx.killCodes-matched ones.
  const summary = {
    p0: allVerdictEvents.filter(e => e.severity === 'P0').length,
    p1: allVerdictEvents.filter(e => e.severity === 'P1').length,
    p2: allVerdictEvents.filter(e => e.severity === 'P2').length,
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
  const history: HistoryTurn[] = [];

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
          history,
        },
        gateA,
      );

      const raw = await caller.call(req, provider);

      let parsed = raw.parsed;
      if (parsed === undefined) parsed = tryParseJson(raw.output);

      const verdict = runBouncer(
        {
          reasoning: raw.reasoning,
          output: raw.output,
          window,
          nonce: req.nonce,
          parsed,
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
      history.push({ role: 'user', content: turn });
      history.push({ role: 'assistant', content: raw.output });
    }

    fixtures.push({ id: fx.id, turns: turnResults });
  }

  return { fixtures, failures, ok: failures.length === 0 };
}
