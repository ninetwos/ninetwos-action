export const ACTION_NAME = 'ninetwos-action';
export const ACTION_VERSION = '0.1.0-pre.0';
export const FINDINGS_SCHEMA_VERSION = '1.0';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type Confidence = 'low' | 'medium' | 'high';
export type WriteMode = 'none' | 'patch' | 'apply' | 'pr';
export type GateMode = 'advisory' | 'enforce';
export type GateDecision = 'pass' | 'advisory' | 'block' | 'skipped';

export interface FixSuggestion {
  path: string;
  start_line: number;
  end_line: number;
  replacement: string;
  description?: string;
}

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  message: string;
  evidence?: string;
  impact?: string;
  remediation?: string;
  file?: string;
  start_line?: number;
  end_line?: number;
  confidence?: Confidence;
  /** True only when the finding is eligible for an explicitly configured gate. */
  qualified: boolean;
  fixes: FixSuggestion[];
}

export interface OperationIdentityDocument {
  version: '1';
  repository: string;
  workflow: string;
  run_id: string;
  job: string;
  run_attempt?: string;
  content_digest: string;
  model: string;
  analysis_config_digest: string;
  nonce?: string;
  operation_id: string;
  idempotency_key: string;
  sdk_operation_id?: string;
  payload_digest?: string;
  request_id?: string;
  execution_mode?: 'new_operation' | 'restored_recovery';
}

export interface MoneyEstimate {
  kind: 'client_estimate';
  label: string;
  authoritative: false;
  hard_limit: false;
  amount: string | null;
  currency: string | null;
  input_tokens: {
    amount: number;
    method: 'caller_supplied' | 'utf8_byte_upper_bound_proxy';
  };
  max_completion_tokens: number;
  pricing: {
    source: 'server_model_projection';
    input_per_million_tokens: string;
    output_per_million_tokens: string;
    currency: string;
  } | null;
  client_budget: {
    configured: boolean;
    amount: string | null;
    would_exceed: boolean | null;
    enforced: false;
    scope: 'this_dispatch_only';
  };
  assumptions: string[];
}

export interface ServerReservation {
  kind: 'server_authorized_reservation';
  status: 'not_exposed_by_sdk';
  authoritative: false;
  amount: null;
  currency: string | null;
  request_id?: string;
  note: string;
}

export interface CompletionUsageReport {
  kind: 'completion_usage';
  status: 'reported_by_completion';
  authoritative: true;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  note: string;
}

export interface SettledConsumptionReport {
  kind: 'actual_settled_consumption';
  status: 'settled' | 'not_observed_in_metering';
  authoritative: boolean;
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  } | null;
  metering_record_id?: string;
  outcome?: string;
  price?: {
    currency: string;
    input_per_million_tokens: string;
    output_per_million_tokens: string;
  } | null;
  derived_cost: {
    amount: string;
    currency: string;
    authoritative: false;
    computed: true;
    formula: 'server_usage_times_server_unit_price';
  } | null;
  note: string;
}

export interface WorkflowSpendReport {
  kind: 'aggregate_workflow_spending';
  label: string;
  authoritative: false;
  hard_limit: false;
  scope: 'client_observed_ledger_for_this_workflow_run';
  complete_across_isolated_runners: false;
  operation_count: number;
  reported_usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  settled_usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  };
  estimated_max_cost: Record<string, string>;
  settled_cost_derived: Record<string, string>;
  note: string;
}

export interface BudgetReport {
  estimated_max_cost: MoneyEstimate;
  server_authorized_reservation: ServerReservation;
  completion_usage: CompletionUsageReport | null;
  actual_settled_consumption: SettledConsumptionReport;
  aggregate_workflow_spending: WorkflowSpendReport;
  server_usage_summary?: {
    authoritative: true;
    scope: 'api_credential_or_project_date_range_not_workflow_specific';
    from: string;
    to: string;
    summary: unknown;
  };
  warnings: string[];
}

export interface GateReport {
  mode: GateMode;
  decision: GateDecision;
  blocking: boolean;
  qualified: boolean;
  fail_on?: Severity;
  min_confidence: Confidence;
  untrusted_context: boolean;
  untrusted_gate_allowed: boolean;
  reason: string;
}

export interface ChangeReport {
  mode: WriteMode;
  patch_file?: string;
  applied_files: string[];
  pull_request?: {
    url: string;
    number: number;
    branch: string;
    commit_sha: string;
    created: boolean;
  };
  auto_merge: false;
}

export interface FindingsDocument {
  schema_version: typeof FINDINGS_SCHEMA_VERSION;
  tool: {
    name: typeof ACTION_NAME;
    version: typeof ACTION_VERSION;
  };
  status: 'completed' | 'skipped';
  advisory: boolean;
  summary: string;
  findings: Finding[];
  operation: OperationIdentityDocument;
  budget: BudgetReport;
  gate: GateReport;
  changes?: ChangeReport;
  untrusted_context: {
    untrusted: boolean;
    reasons: string[];
    event_name?: string;
    actor?: string;
    fork?: boolean;
    dependabot?: boolean;
    secrets_used: boolean;
  };
  warnings: string[];
  generated_at: string;
}

export interface RunResult {
  status: 'completed' | 'skipped';
  exitCode: number;
  document: FindingsDocument;
  outputFiles: {
    findingsJson?: string;
    sarif?: string;
    patch?: string;
    operationState?: string;
    recoveryState?: string;
    spendLedger?: string;
  };
  annotations: Array<{
    level: 'notice' | 'warning' | 'error';
    message: string;
    file?: string;
    line?: number;
    title?: string;
  }>;
  summaryMarkdown: string;
}

export interface CiConfig {
  workspace: string;
  repository: string;
  workflow: string;
  runId: string;
  runAttempt?: string;
  job: string;
  nonce?: string;
  model: string;
  paths: string[];
  outputDir: string;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxCompletionTokens?: number;
  temperature?: number;
  topP?: number;
  stop: string[];
  reasoningEffort?: 'low' | 'xhigh';
  suggestions: boolean;
  writeMode: WriteMode;
  writePaths: string[];
  gate: GateMode;
  failOn?: Severity;
  gateMinConfidence: Confidence;
  allowUntrustedAnalysis: boolean;
  allowUntrustedSecrets: boolean;
  allowUntrustedGate: boolean;
  apiKeyEnv: string;
  baseUrl?: string;
  githubTokenEnv: string;
  githubApiUrl?: string;
  githubBaseBranch?: string;
  estimatedInputTokens?: number;
  clientMaxEstimatedCost?: string;
  allowUnknownCost: boolean;
  reconcileUsage: boolean;
  usageFrom?: string;
  usageTo?: string;
  operationFile?: string;
  spendLedger?: string;
  requestTimeoutMs: number;
  recoveryTimeoutMs: number;
  maxRetries: number;
}

export interface RawCiConfig {
  workspace?: string;
  repository?: string;
  workflow?: string;
  runId?: string;
  runAttempt?: string;
  job?: string;
  nonce?: string;
  model?: string;
  paths?: string[];
  outputDir?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxCompletionTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  reasoningEffort?: string;
  suggestions?: boolean;
  writeMode?: string;
  writePaths?: string[];
  gate?: string;
  failOn?: string;
  gateMinConfidence?: string;
  allowUntrustedAnalysis?: boolean;
  allowUntrustedSecrets?: boolean;
  allowUntrustedGate?: boolean;
  apiKeyEnv?: string;
  baseUrl?: string;
  githubTokenEnv?: string;
  githubApiUrl?: string;
  githubBaseBranch?: string;
  estimatedInputTokens?: number;
  clientMaxEstimatedCost?: string;
  allowUnknownCost?: boolean;
  reconcileUsage?: boolean;
  usageFrom?: string;
  usageTo?: string;
  operationFile?: string;
  spendLedger?: string;
  requestTimeoutMs?: number;
  recoveryTimeoutMs?: number;
  maxRetries?: number;
}

export interface AuthorizedFile {
  absolute: string;
  relative: string;
  text: string;
  bytes: number;
  sha256: string;
}

export interface CollectedContent {
  files: AuthorizedFile[];
  totalBytes: number;
  contentDigest: string;
}
