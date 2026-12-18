// USD per million tokens, 2026-12-18. ChatGPT sign-in removes this table from OpenCode's
// model catalog. Keep the comparison local; no prompts or usage go to a pricing service.
// https://developers.openai.com/api/docs/pricing/ and https://models.dev/api.json (older models).
type Rate = { input: number; read: number; write: number; output: number };
const rates = new Map<string, Rate>([
  ['gpt-6.3-astra', { input: 8, read: 0.4, write: 10, output: 40 }],
  ['gpt-6.2-astra', { input: 8, read: 0.4, write: 10, output: 40 }],
  ['gpt-6.2-sol', { input: 2, read: 0.1, write: 2.5, output: 10 }],
  ['gpt-6.1-sol', { input: 2, read: 0.1, write: 2.5, output: 10 }],
  ['gpt-6.1-terra', { input: 1, read: 0.05, write: 1.25, output: 5 }],
  ['gpt-6-astra', { input: 10, read: 1, write: 12.5, output: 50 }],
  ['gpt-6-sol', { input: 2, read: 0.2, write: 2.5, output: 10 }],
  ['gpt-6-luna', { input: 0.1, read: 0.01, write: 0.125, output: 0.5 }],
  ['gpt-5.6-luna', { input: 0.2, read: 0.02, write: 0.25, output: 1.2 }],
]);
type Model = { providerID: string; id: string };
export type SessionTokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
export const promptTokens = (t: SessionTokens) => (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
export const totalTokens = (t: SessionTokens) => promptTokens(t) + (t.output ?? 0) + (t.reasoning ?? 0);
export const LONG_PROMPT = 272_000;

// OpenCode reports disjoint counts: output excludes reasoning, input excludes cache.
// A long request reprices the entire step, never the session's cumulative prompt.
export function apiCost(model: Model | null, t: SessionTokens, long = promptTokens(t) > LONG_PROMPT) {
  if (model?.providerID !== 'openai') return 0;
  const id = model.id.replace(/-(ultra)?fast$/, '');
  const rate = rates.get(id);
  if (!rate) return 0;
  let speed = 1;
  if (model.id.endsWith('-fast')) speed = 2;
  if (model.id.endsWith('-ultrafast')) {
    const promo = (id === 'gpt-6.2-astra' || id === 'gpt-6.2-sol') && Date.now() < Date.parse('2027-03-01T00:00:00-08:00');
    speed = promo ? 3 : 6;
  }
  const input = (t.input ?? 0) * rate.input + (t.cache?.read ?? 0) * rate.read + (t.cache?.write ?? 0) * rate.write;
  const output = ((t.output ?? 0) + (t.reasoning ?? 0)) * rate.output;
  return speed * (long ? 2 * input + 1.5 * output : input + output) / 1_000_000;
}

export function stepTokens(next: SessionTokens, prev: SessionTokens = {}): SessionTokens {
  return {
    input: (next.input ?? 0) - (prev.input ?? 0),
    output: (next.output ?? 0) - (prev.output ?? 0),
    reasoning: (next.reasoning ?? 0) - (prev.reasoning ?? 0),
    cache: {
      read: (next.cache?.read ?? 0) - (prev.cache?.read ?? 0),
      write: (next.cache?.write ?? 0) - (prev.cache?.write ?? 0),
    },
  };
}
