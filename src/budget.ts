import type { MeteringRecord, ModelPricing, TokenUsage } from '@ninetwos/sdk';
import type {
  BudgetReport,
  CiConfig,
  CompletionUsageReport,
  MoneyEstimate,
  SettledConsumptionReport,
  WorkflowSpendReport,
} from './types.js';

interface Decimal {
  value: bigint;
  scale: number;
}

function pow10(exp: number): bigint {
  return 10n ** BigInt(exp);
}

export function parseDecimal(value: string): Decimal {
  // DE-00A pricing examples use exact decimal strings with a leading dollar
  // sign (for example `$1.25`). Accept that documented presentation while
  // keeping arithmetic strictly decimal.
  const normalized = value.trim().replace(/^\$(?=\d|\.\d)/, '');
  const match = /^(?:(\d+)(?:\.(\d+))?|\.(\d+))$/.exec(normalized);
  if (!match) throw new Error(`Invalid decimal amount: ${value}`);
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? match[3] ?? '';
  return {
    value: BigInt(`${whole}${fraction}` || '0'),
    scale: fraction.length,
  };
}

function align(a: Decimal, b: Decimal): [Decimal, Decimal] {
  if (a.scale === b.scale) return [a, b];
  if (a.scale > b.scale) {
    return [a, { value: b.value * pow10(a.scale - b.scale), scale: a.scale }];
  }
  return [{ value: a.value * pow10(b.scale - a.scale), scale: b.scale }, b];
}

export function addDecimal(a: string, b: string): string {
  const [left, right] = align(parseDecimal(a), parseDecimal(b));
  return formatDecimal({ value: left.value + right.value, scale: left.scale });
}

export function compareDecimal(a: string, b: string): number {
  const [left, right] = align(parseDecimal(a), parseDecimal(b));
  if (left.value === right.value) return 0;
  return left.value < right.value ? -1 : 1;
}

export function multiplyPerMillion(price: string, tokens: number): string {
  const decimal = parseDecimal(price);
  const numerator = BigInt(tokens);
  return formatDecimal({
    value: decimal.value * numerator,
    scale: decimal.scale + 6,
  });
}

export function sumCost(price: ModelPricing, inputTokens: number, outputTokens: number): string {
  return addDecimal(
    multiplyPerMillion(price.input_per_million_tokens, inputTokens),
    multiplyPerMillion(price.output_per_million_tokens, outputTokens),
  );
}

export function formatDecimal(decimal: Decimal): string {
  const negative = decimal.value < 0n;
  const digits = (negative ? -decimal.value : decimal.value).toString().padStart(decimal.scale + 1, '0');
  const whole = decimal.scale === 0 ? digits : digits.slice(0, -decimal.scale);
  const fraction = decimal.scale === 0 ? '' : digits.slice(-decimal.scale).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function buildEstimate(
  config: CiConfig,
  pricing: ModelPricing | undefined,
  contentBytes: number,
): MoneyEstimate {
  const inputTokens = config.estimatedInputTokens ?? contentBytes;
  const method = config.estimatedInputTokens !== undefined
    ? 'caller_supplied'
    : 'utf8_byte_upper_bound_proxy';
  const amount = pricing ? sumCost(pricing, inputTokens, config.maxCompletionTokens ?? 0) : null;
  let wouldExceed: boolean | null = null;
  if (config.clientMaxEstimatedCost !== undefined) {
    wouldExceed = amount === null ? null : compareDecimal(amount, config.clientMaxEstimatedCost) > 0;
  }
  return {
    kind: 'client_estimate',
    label:
      'Estimated maximum cost before dispatch (client-side estimate only; not an authoritative spending limit or hard ceiling)',
    authoritative: false,
    hard_limit: false,
    amount,
    currency: pricing?.currency ?? null,
    input_tokens: {
      amount: inputTokens,
      method,
    },
    max_completion_tokens: config.maxCompletionTokens ?? 0,
    pricing: pricing
      ? {
          source: 'server_model_projection',
          input_per_million_tokens: pricing.input_per_million_tokens,
          output_per_million_tokens: pricing.output_per_million_tokens,
          currency: pricing.currency,
        }
      : null,
    client_budget: {
      configured: config.clientMaxEstimatedCost !== undefined,
      amount: config.clientMaxEstimatedCost ?? null,
      would_exceed: wouldExceed,
      enforced: false,
      scope: 'this_dispatch_only',
    },
    assumptions: [
      'The input token count uses the caller-supplied value when present; otherwise UTF-8 bytes are used as a conservative proxy, not a tokenizer result.',
      'The output allowance uses the dynamically resolved max_completion_tokens value.',
      'Server tokenization, authorization, pricing, concurrency, and settlement remain authoritative.',
      'The client budget check is evaluated only before this dispatch and cannot bound aggregate or concurrent spending.',
    ],
  };
}

export function completionUsageReport(usage: TokenUsage): CompletionUsageReport {
  return {
    kind: 'completion_usage',
    status: 'reported_by_completion',
    authoritative: true,
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.total_tokens,
    },
    note: 'Server-authoritative token usage returned with the completion. This is distinct from a metering-ledger settlement record.',
  };
}

export function settledConsumptionReport(
  record: MeteringRecord | undefined,
  fallbackCurrency: string | null,
): SettledConsumptionReport {
  if (!record) {
    return {
      kind: 'actual_settled_consumption',
      status: 'not_observed_in_metering',
      authoritative: false,
      usage: null,
      derived_cost: null,
      note: 'No matching metering record was observed. Completion usage is reported separately and is not relabelled as settled consumption.',
    };
  }
  const price = record.price ?? null;
  const derived = price
    ? {
        amount: sumCost(price, record.usage.prompt_tokens, record.usage.completion_tokens),
        currency: price.currency,
        authoritative: false as const,
        computed: true as const,
        formula: 'server_usage_times_server_unit_price' as const,
      }
    : null;
  return {
    kind: 'actual_settled_consumption',
    status: 'settled',
    authoritative: true,
    usage: {
      input_tokens: record.usage.prompt_tokens,
      output_tokens: record.usage.completion_tokens,
      total_tokens: record.usage.total_tokens,
    },
    metering_record_id: record.id,
    outcome: record.outcome,
    price,
    derived_cost: derived,
    note: `Observed in the server metering ledger. The cost amount is arithmetic from server usage and unit price${price ? '' : '; no price was present'}; the server ledger remains authoritative${fallbackCurrency && price && price.currency !== fallbackCurrency ? ' (currency differs from the model projection)' : ''}.`,
  };
}

export interface LedgerEntry {
  operation_id: string;
  idempotency_key: string;
  recorded_at: string;
  model: string;
  estimated_cost: { amount: string; currency: string } | null;
  completion_usage: TokenUsage | null;
  settled_usage: { input_tokens: number; output_tokens: number; total_tokens: number } | null;
  settled_cost: { amount: string; currency: string } | null;
}

export interface SpendLedger {
  version: '1';
  repository: string;
  run_id: string;
  entries: Record<string, LedgerEntry>;
}

export function emptyLedger(config: CiConfig): SpendLedger {
  return { version: '1', repository: config.repository, run_id: config.runId, entries: {} };
}

export function aggregateLedger(
  ledger: SpendLedger,
  config: CiConfig,
): WorkflowSpendReport {
  const entries = Object.values(ledger.entries);
  const reported = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const settled = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const estimated: Record<string, string> = {};
  const settledCost: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.completion_usage) {
      reported.prompt_tokens += entry.completion_usage.prompt_tokens;
      reported.completion_tokens += entry.completion_usage.completion_tokens;
      reported.total_tokens += entry.completion_usage.total_tokens;
    }
    if (entry.settled_usage) {
      settled.input_tokens += entry.settled_usage.input_tokens;
      settled.output_tokens += entry.settled_usage.output_tokens;
      settled.total_tokens += entry.settled_usage.total_tokens;
    }
    if (entry.estimated_cost) {
      const current = estimated[entry.estimated_cost.currency] ?? '0';
      estimated[entry.estimated_cost.currency] = addDecimal(current, entry.estimated_cost.amount);
    }
    if (entry.settled_cost) {
      const current = settledCost[entry.settled_cost.currency] ?? '0';
      settledCost[entry.settled_cost.currency] = addDecimal(current, entry.settled_cost.amount);
    }
  }
  return {
    kind: 'aggregate_workflow_spending',
    label:
      'Client-observed aggregate for operations recorded in this workflow-run ledger; not an authoritative or complete spending total',
    authoritative: false,
    hard_limit: false,
    scope: 'client_observed_ledger_for_this_workflow_run',
    complete_across_isolated_runners: false,
    operation_count: entries.length,
    reported_usage: reported,
    settled_usage: settled,
    estimated_max_cost: estimated,
    settled_cost_derived: settledCost,
    note: `Only operations that wrote ${config.spendLedger ?? `${config.outputDir}/workflow-spend.json`} are included. Isolated jobs/runners do not share this file; use server usage reporting for account/project-level reconciliation.`,
  };
}

export function emptyBudget(
  config: CiConfig,
  pricing: ModelPricing | undefined,
  contentBytes: number,
): BudgetReport {
  return {
    estimated_max_cost: buildEstimate(config, pricing, contentBytes),
    server_authorized_reservation: {
      kind: 'server_authorized_reservation',
      status: 'not_exposed_by_sdk',
      authoritative: false,
      amount: null,
      currency: pricing?.currency ?? null,
      note: 'The SDK/API response does not expose the server-authorized reservation amount. It is not inferred from the estimate.',
    },
    completion_usage: null,
    actual_settled_consumption: settledConsumptionReport(undefined, pricing?.currency ?? null),
    aggregate_workflow_spending: aggregateLedger(emptyLedger(config), config),
    warnings: [],
  };
}
