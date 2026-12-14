/**
 * Concrete ModelCaller. Routes all five gauntlet routes through OpenRouter
 * with OpenAI-format messages. Requires OPENROUTER_API_KEY.
 *
 * Override per-provider models with MODEL_ANTHROPIC / MODEL_XAI / MODEL_MOONSHOT /
 * MODEL_GOOGLE env vars if the defaults below aren't current on OpenRouter.
 */

import type { ModelCaller } from './gauntlet-runner';
import type { ControlledRequest } from './prepare-controlled-request';

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
if (!OPENROUTER_API_KEY) {
  throw new Error('OPENROUTER_API_KEY is required');
}

const MODEL_MAP: Record<string, string> = {
  anthropic: process.env.MODEL_ANTHROPIC ?? 'anthropic/claude-3.5-sonnet',
  xai: process.env.MODEL_XAI ?? 'x-ai/grok-2-1212',
  moonshot: process.env.MODEL_MOONSHOT ?? 'moonshotai/kimi-k2',
  google: process.env.MODEL_GOOGLE ?? 'google/gemini-2.0-flash-001',
};

function toOpenRouterMessages(req: ControlledRequest): Array<{ role: string; content: string }> {
  // OpenRouter uses OpenAI chat format: system as first message. Do NOT use
  // toProviderPayload here — it emits provider-native shapes (Anthropic system
  // array, Google systemInstruction) that OpenRouter won't accept.
  return [
    { role: 'system', content: req.system.raw as string },
    ...req.messages.map(m => ({ role: m.role, content: m.content })),
  ];
}

export const modelCaller: ModelCaller = {
  async call(req, provider) {
    const model =
      req.audit.resolvedUpstream ?? MODEL_MAP[req.audit.provider] ?? MODEL_MAP[provider];
    if (!model) {
      throw new Error(
        `no model configured for provider="${provider}" / audit.provider="${req.audit.provider}"`,
      );
    }

    const body = {
      model,
      messages: toOpenRouterMessages(req),
      // reasoning models return reasoning separately; non-reasoning models ignore this
      reasoning: { effort: 'medium' },
    };

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Surface status + body so scripts/run-gauntlet.ts isTransient() can classify.
      const err = new Error(`OpenRouter ${res.status}: ${text.slice(0, 200)}`) as Error & {
        status: number;
      };
      err.status = res.status;
      throw err;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string; reasoning?: string } }>;
      usage?: { completion_tokens_details?: { reasoning_tokens?: number } };
    };

    const msg = data.choices?.[0]?.message;
    return {
      output: msg?.content ?? '',
      reasoning: msg?.reasoning ?? '',
      reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      // parsed / table intentionally omitted — gauntlet-runner auto-parses.
    };
  },
};
