/**
 * The one place that lists which Claude models a brand may use and what they cost.
 * Prices are USD per million tokens, cached 2026-11-03 from Anthropic's model table; verify
 * before launch. Every cost this platform shows is an ESTIMATE from these numbers and the
 * token counts the API returned, not an invoice.
 *
 * USD per million tokens == micro-USD per token, so cost_micro_usd = tokens x price.
 */
export type AiEffort = "low" | "medium" | "high";
export const AI_EFFORTS: AiEffort[] = ["low", "medium", "high"];

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes: 1.25x input. */
  cacheWrite: number;
}

export interface AiModel {
  id: string;
  label: string;
  price: ModelPrice;
  /** Price for prompts above `longPromptTokens` (Haiku 5.5 only). */
  longPrompt?: { tokens: number; price: ModelPrice };
  /** Premium models are offered only when the platform owner enables them. */
  premium: boolean;
}

const p = (input: number, output: number, cacheRead = input * 0.1): ModelPrice => ({ input, output, cacheRead, cacheWrite: input * 1.25 });

export const AI_MODELS: AiModel[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5", price: p(4, 20, 0.2), premium: false },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", price: p(2, 10, 0.1), premium: false },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", price: p(0.1, 0.5), longPrompt: { tokens: 100_000, price: p(0.5, 2.5) }, premium: false },
  { id: "claude-fable-5-2", label: "Fable 5.2", price: p(8, 40, 0.2), premium: true },
];

export const PRICES_SOURCE = "Anthropic model table, cached 2026-11-03; verify before launch";

export function findModel(id: string): AiModel | undefined {
  return AI_MODELS.find((m) => m.id === id);
}

/** Models a brand may pick: the standard list, plus premium ones when the owner allows them. */
export function allowedModels(allowPremium: boolean): AiModel[] {
  return AI_MODELS.filter((m) => allowPremium || !m.premium);
}

/** Relative cost used to decide whether a settings change raises spend (needs approval). */
export function modelCostRank(id: string): number {
  const m = findModel(id);
  return m ? m.price.input + m.price.output : Number.POSITIVE_INFINITY;
}

export const EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

export interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

/**
 * Estimated cost in micro-USD. Unknown models (e.g. a server-side fallback model outside the
 * list) are priced at the requested model's rate; `priced_as` says which rate was used.
 */
export function estimateCostMicroUsd(served: string | null, requested: string, t: TokenCounts): { micro_usd: number; priced_as: string | null } {
  const m = (served && findModel(served)) || findModel(requested);
  if (!m) return { micro_usd: 0, priced_as: null };
  const prompt = t.input_tokens + t.cache_read_tokens + t.cache_write_tokens;
  const price = m.longPrompt && prompt > m.longPrompt.tokens ? m.longPrompt.price : m.price;
  const micro =
    t.input_tokens * price.input + t.output_tokens * price.output + t.cache_read_tokens * price.cacheRead + t.cache_write_tokens * price.cacheWrite;
  return { micro_usd: Math.round(micro), priced_as: m.id };
}

export function usdToMicro(usd: number): number {
  return Math.round(usd * 1_000_000);
}

export function microToUsd(micro: number): number {
  return Math.round(micro) / 1_000_000;
}
