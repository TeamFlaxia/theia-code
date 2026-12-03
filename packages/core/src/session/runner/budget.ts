export * as SessionRunnerBudget from "./budget.js"

/** Budget thresholds as configured under `experimental.budget.session`. */
export interface Budget {
  readonly tokens?: number
  /** Microcents of a US dollar (1 USD = 100,000,000 microcents). */
  readonly cost_microcents?: number
  readonly on_exceed?: "ask" | "deny"
}

/** Cumulative Session usage, with cost in microcents to match the config budget. */
export interface Usage {
  readonly tokens: number
  readonly costMicrocents: number
}

export type Decision =
  | { readonly exceeded: true; readonly kind: "tokens" | "cost"; readonly onExceed: "ask" | "deny" }
  | { readonly exceeded: false; readonly onExceed: "ask" | "deny" }

/** 100 cents per dollar times 1,000,000 microcents per cent. */
export const MICROCENTS_PER_USD = 100_000_000

export function evaluate(usage: Usage, budget: Budget): Decision {
  const onExceed = budget.on_exceed ?? "ask"
  if (budget.tokens !== undefined && usage.tokens >= budget.tokens) return { exceeded: true, kind: "tokens", onExceed }
  if (budget.cost_microcents !== undefined && usage.costMicrocents >= budget.cost_microcents)
    return { exceeded: true, kind: "cost", onExceed }
  return { exceeded: false, onExceed }
}

/** Folds the Session row's counters into one usage value; the session cost column stores US dollars. */
export function usageOf(row: {
  readonly cost: number
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
}): Usage {
  return {
    tokens: row.input + row.output + row.reasoning + row.cacheRead + row.cacheWrite,
    costMicrocents: Math.round(row.cost * MICROCENTS_PER_USD),
  }
}
