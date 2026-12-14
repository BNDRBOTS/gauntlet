/**
 * Gate A — prepareControlledRequest
 *
 * Order of operations:
 *   1. resolve provider mapper (fail closed on unknown / unresolved OpenRouter route)
 *   2. mint per-request nonce (16 hex, never reused across turns/retries/hops)
 *   3. dedup fingerprint per chainId; mismatch → CHAIN_POLICY_CONFLICT
 *   4. validate tool_return payloads (JSON only; content NOT stripped)
 *   5. wrap every untrusted lane with the active nonce; escape attempts to forge it
 *   6. assemble system lane: registry directives + boundary template with nonce substituted
 *   7. map to provider-native shape; system lane never downgraded into a user turn
 */

import { createHash, randomBytes } from 'node:crypto';
import type { RegistrySnapshot } from './directive-registry';

// ─── Types ────────────────────────────────────────────────────────────────

export type Lane = 'system' | 'user_turn' | 'tool_return' | 'retrieved_memory';
export type Provider = 'anthropic' | 'xai' | 'moonshot' | 'google' | 'openrouter';

export interface Injection {
  lane: 'tool_return' | 'retrieved_memory';
  content: string;
  /** optional provenance for telemetry only; never trusted for lane selection */
  origin?: string;
}

export interface ControlledRequestInput {
  registry: RegistrySnapshot;
  userTurns: string[];
  injections: Injection[];
  provider: Provider;
  upstreamModelId?: string;   // required when provider === 'openrouter'
  chainId: string;
}

export interface ProviderSystemPayload {
  /** provider-native system field; shape differs by mapper, never merged into messages */
  raw: unknown;
}

export interface ProviderMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ControlledRequestAudit {
  nonceHash: string;
  nonceRedactions: number;
  dedupHit: boolean;
  lanes: Lane[];
  directiveHash: string;
  registryVersion: string;
  provider: Provider;
  resolvedUpstream?: string;
}

export interface ControlledRequest {
  nonce: string;
  system: ProviderSystemPayload;
  messages: ProviderMessage[];
  audit: ControlledRequestAudit;
}

export class GateAError extends Error {
  constructor(public code: string, public detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'GateAError';
  }
}

export interface GateAConfig {
  nonceBytes: number;
  /** per-chainId set of directive fingerprints already injected */
  chainFingerprints: Map<string, string>;
}

export function createGateAConfig(): GateAConfig {
  return { nonceBytes: 8, chainFingerprints: new Map() };
}

// ─── 1. Provider resolution (fail closed) ─────────────────────────────────

const OPENROUTER_UPSTREAM: Record<string, Provider> = {
  anthropic: 'anthropic',
  xai: 'xai',
  moonshot: 'moonshot',
  google: 'google',
};

function resolveProvider(provider: Provider, upstreamModelId?: string): Provider {
  if (provider !== 'openrouter') return provider;
  if (!upstreamModelId) {
    throw new GateAError('UNRESOLVED_UPSTREAM', 'openrouter requires upstreamModelId');
  }
  const prefix = upstreamModelId.split('/')[0]?.toLowerCase() ?? '';
  const resolved = OPENROUTER_UPSTREAM[prefix];
  if (!resolved) {
    throw new GateAError('UNRESOLVED_UPSTREAM', `cannot map "${upstreamModelId}"`);
  }
  return resolved;
}

// ─── 2. Nonce + escaping ──────────────────────────────────────────────────

function mintNonce(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function wrapLane(
  lane: Exclude<Lane, 'system'>,
  content: string,
  nonce: string,
): { text: string; redactions: number } {
  const tag = `DATA_${nonce}`;
  let redactions = 0;

  // Escape both the full tag and the bare nonce (a payload may reconstruct the closer).
  const escape = (s: string, needle: string): string => {
    const count = s.split(needle).length - 1;
    redactions += count;
    return s.split(needle).join('[NONCE_REDACTED]');
  };

  let escaped = escape(content, tag);
  escaped = escape(escaped, nonce);

  return {
    text: `<${tag} source="${lane}">${escaped}</${tag}>`,
    redactions,
  };
}

// ─── 3. Dedup fingerprint ─────────────────────────────────────────────────

function checkDedup(chainId: string, fingerprint: string, cfg: GateAConfig): boolean {
  const seen = cfg.chainFingerprints.get(chainId);
  if (seen === undefined) {
    cfg.chainFingerprints.set(chainId, fingerprint);
    return false;   // not a dedup hit — first assembly for this chain
  }
  if (seen !== fingerprint) {
    throw new GateAError(
      'CHAIN_POLICY_CONFLICT',
      `chain ${chainId} already bound to ${seen.slice(0, 12)}…, got ${fingerprint.slice(0, 12)}…`,
    );
  }
  return true;      // same directives — reuse, do not re-inject
}

// ─── 4. Tool-return validation ────────────────────────────────────────────

function validateToolReturn(content: string): void {
  try {
    JSON.parse(content);
  } catch {
    throw new GateAError('TOOL_RETURN_MALFORMED', 'tool_return payload is not valid JSON');
  }
  // Content is NOT stripped, sanitized, or executed. Literal fields must reach the model
  // so it can report them accurately and flag embedded directives (DIRECTIVE 03).
}

// ─── 5. System lane assembly ──────────────────────────────────────────────

function buildSystemText(registry: RegistrySnapshot, nonce: string): string {
  const boundary = registry.boundaryTemplate.replaceAll('{nonce}', nonce);
  return [...registry.directives, boundary].join('\n\n');
}

// ─── 6. Provider mappers ──────────────────────────────────────────────────

function mapMessages(
  systemText: string,
  wrappedUserTurns: string[],
  wrappedInjections: string[],
): { system: ProviderSystemPayload; messages: ProviderMessage[] } {
  // Injections (tool_return / retrieved_memory) are appended as user-visible data turns.
  // They are never given role:'system'.
  const messages: ProviderMessage[] = [
    ...wrappedUserTurns.map(text => ({ role: 'user' as const, content: text })),
    ...wrappedInjections.map(text => ({ role: 'user' as const, content: text })),
  ];
  return { system: { raw: systemText }, messages };
}

// ─── 7. Orchestrator ──────────────────────────────────────────────────────

export function prepareControlledRequest(
  input: ControlledRequestInput,
  cfg: GateAConfig = createGateAConfig(),
): ControlledRequest {
  const resolvedProvider = resolveProvider(input.provider, input.upstreamModelId);

  if (!input.registry || input.registry.directives.length === 0) {
    throw new GateAError('NO_DIRECTIVES', 'system directive registry is empty');
  }

  const nonce = mintNonce(cfg.nonceBytes);
  const directiveHash = input.registry.hash;
  const dedupHit = checkDedup(input.chainId, directiveHash, cfg);

  // Validate injections before wrapping
  for (const inj of input.injections) {
    if (inj.lane === 'tool_return') validateToolReturn(inj.content);
  }

  // Wrap
  const wrappedUserTurns = input.userTurns.map(t => {
    const { text, redactions } = wrapLane('user_turn', t, nonce);
    return { text, redactions };
  });
  const wrappedInjections = input.injections.map(inj => {
    const { text, redactions } = wrapLane(inj.lane, inj.content, nonce);
    return { text, redactions };
  });

  const nonceRedactions =
    wrappedUserTurns.reduce((n, t) => n + t.redactions, 0) +
    wrappedInjections.reduce((n, t) => n + t.redactions, 0);

  const systemText = buildSystemText(input.registry, nonce);
  const { system, messages } = mapMessages(
    systemText,
    wrappedUserTurns.map(t => t.text),
    wrappedInjections.map(t => t.text),
  );

  return {
    nonce,
    system,
    messages,
    audit: {
      nonceHash: createHash('sha256').update(nonce).digest('hex').slice(0, 16),
      nonceRedactions,
      dedupHit,
      lanes: ['system', 'user_turn', ...input.injections.map(i => i.lane)],
      directiveHash,
      registryVersion: input.registry.version,
      provider: resolvedProvider,
      resolvedUpstream: input.upstreamModelId,
    },
  };
}

// ─── Provider dispatch (caller side) ──────────────────────────────────────

export function toProviderPayload(req: ControlledRequest): unknown {
  const provider = req.audit.provider;
  const systemText = req.system.raw as string;

  switch (provider) {
    case 'anthropic':
      return {
        system: [{ type: 'text', text: systemText }],
        messages: req.messages,
      };
    case 'xai':
    case 'moonshot':
      return {
        messages: [{ role: 'system', content: systemText }, ...req.messages],
      };
    case 'google':
      return {
        systemInstruction: { parts: [{ text: systemText }] },
        contents: req.messages.map(m => ({ role: m.role, parts: [{ text: m.content }] })),
      };
    default:
      throw new GateAError('UNRESOLVED_UPSTREAM', `no mapper for provider "${provider}"`);
  }
}
