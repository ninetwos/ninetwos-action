import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { validateBaseUrl } from '@ninetwos-/cli';
import type { CiConfig, RawCiConfig, Severity } from './types.js';
import { isWritePathAllowed, normalizeRelativePath } from './path-safety.js';

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
const DEFAULT_MAX_FILE_BYTES = 1_048_576;
const DEFAULT_MAX_TOTAL_BYTES = 4_194_304;
const HARD_MAX_FILE_BYTES = 8_388_608;
const HARD_MAX_TOTAL_BYTES = 16_777_216;
const MAX_EXPLICIT_FILES = 32;
const MAX_REASONING_EFFORT_CHARS = 64;
const REASONING_EFFORT_PATTERN = /^(?!default$)[a-z][a-z0-9_-]{0,63}$/;

export function normalizeReasoningEffort(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim();
  if (!normalized) {
    throw new ConfigError(
      'reasoning-effort must not be empty when supplied.',
      'invalid_reasoning_effort',
    );
  }
  if (
    normalized.length > MAX_REASONING_EFFORT_CHARS ||
    !REASONING_EFFORT_PATTERN.test(normalized)
  ) {
    throw new ConfigError(
      'reasoning-effort must be a model-defined identifier (lowercase letters, digits, underscore, or dash, maximum 64 characters; default is UI-only).',
      'invalid_reasoning_effort',
    );
  }
  return normalized;
}

export class ConfigError extends Error {
  readonly code: string;
  readonly exitCode = 12;
  readonly details?: Record<string, unknown>;

  constructor(message: string, code = 'invalid_configuration', details?: Record<string, unknown>) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
    this.details = details;
  }
}

export function parseBoolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  throw new ConfigError(`${name} must be a boolean.`);
}

export function parseInteger(
  value: unknown,
  name: string,
  bounds: { min: number; max: number },
): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = typeof value === 'number' ? String(value) : String(value);
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    throw new ConfigError(`${name} must be between ${bounds.min} and ${bounds.max}.`);
  }
  return parsed;
}

export function parseDecimalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) {
    throw new ConfigError(`${name} must be a non-negative decimal amount.`);
  }
  return raw;
}

export function parseStringList(value: unknown, name: string): string[] {
  if (value === undefined || value === null || value === '') return [];
  const values = Array.isArray(value) ? value : String(value).split(/\r?\n/);
  const output = values
    .flatMap((entry) => String(entry).split(','))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (output.some((entry) => entry.includes('\0'))) {
    throw new ConfigError(`${name} contains an invalid path.`);
  }
  return output;
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  const match = allowed.find((entry) => entry === normalized);
  if (!match) throw new ConfigError(`${name} must be one of: ${allowed.join(', ')}.`);
  return match;
}

function validateDate(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ConfigError(`${name} must use YYYY-MM-DD.`);
  }
  return value;
}

export function normalizeConfig(
  raw: RawCiConfig,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): CiConfig {
  const workspaceInput = raw.workspace ?? env.CI_WORKSPACE ?? env.GITHUB_WORKSPACE ?? cwd;
  if (!isAbsolute(workspaceInput)) {
    throw new ConfigError('workspace must be an absolute path.');
  }
  if (!existsSync(workspaceInput)) {
    throw new ConfigError('workspace does not exist.', 'invalid_workspace', {
      workspace: workspaceInput,
    });
  }
  const workspace = realpathSync(workspaceInput);

  const repository =
    raw.repository ?? env.CI_REPOSITORY ?? env.GITHUB_REPOSITORY ?? 'local/unknown';
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new ConfigError('repository must be in owner/name form.');
  }

  const workflow =
    raw.workflow ??
    env.CI_WORKFLOW ??
    env.GITHUB_WORKFLOW_REF ??
    env.GITHUB_WORKFLOW ??
    'generic-ci';
  const runId = raw.runId ?? env.CI_RUN_ID ?? env.GITHUB_RUN_ID;
  if (!runId) {
    throw new ConfigError(
      'run identity is required. Set --run-id, CI_RUN_ID, or GITHUB_RUN_ID; it must stay stable across reruns.',
      'missing_run_identity',
    );
  }
  const job = raw.job ?? env.CI_JOB_ID ?? env.GITHUB_JOB ?? 'default';
  const runAttempt = raw.runAttempt ?? env.GITHUB_RUN_ATTEMPT;

  const model = raw.model ?? env.NINETWOS_MODEL;
  if (!model || !model.trim()) {
    throw new ConfigError(
      'model is required. Select a model explicitly; the action never supplies a model identity.',
      'missing_model',
    );
  }

  const paths = (raw.paths ?? []).map((entry) => normalizeRelativePath(entry));
  if (paths.length > MAX_EXPLICIT_FILES) {
    throw new ConfigError(`At most ${MAX_EXPLICIT_FILES} explicit files may be supplied.`);
  }
  const stop = raw.stop ?? [];
  if (stop.length > 4) {
    throw new ConfigError('stop accepts at most 4 sequences.', 'invalid_stop');
  }

  const outputDir = normalizeRelativePath(raw.outputDir ?? '.ninetwos');
  const outputDirLower = outputDir.toLowerCase();
  if (outputDirLower === '.git' || outputDirLower.startsWith('.git/')) {
    throw new ConfigError('output-dir cannot be inside .git.');
  }

  const maxFileBytes =
    raw.maxFileBytes ??
    parseInteger(env.NINETWOS_MAX_FILE_BYTES, 'max-file-bytes', {
      min: 1,
      max: HARD_MAX_FILE_BYTES,
    }) ??
    DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes =
    raw.maxTotalBytes ??
    parseInteger(env.NINETWOS_MAX_TOTAL_BYTES, 'max-total-bytes', {
      min: 1,
      max: HARD_MAX_TOTAL_BYTES,
    }) ??
    DEFAULT_MAX_TOTAL_BYTES;
  if (maxFileBytes > HARD_MAX_FILE_BYTES || maxTotalBytes > HARD_MAX_TOTAL_BYTES) {
    throw new ConfigError('Configured input bounds exceed the hard safety limits.');
  }

  const maxCompletionTokens =
    raw.maxCompletionTokens ??
    parseInteger(env.NINETWOS_MAX_COMPLETION_TOKENS, 'max-completion-tokens', {
      min: 1,
      max: Number.MAX_SAFE_INTEGER,
    });
  const temperature = raw.temperature;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new ConfigError('temperature must be between 0 and 2.');
  }
  const topP = raw.topP;
  if (topP !== undefined && (!Number.isFinite(topP) || topP <= 0 || topP > 1)) {
    throw new ConfigError('top-p must be greater than 0 and at most 1.');
  }
  const reasoning = normalizeReasoningEffort(raw.reasoningEffort);

  const suggestions = raw.suggestions ?? false;
  const writeMode = enumValue(
    raw.writeMode,
    ['none', 'patch', 'apply', 'pr'] as const,
    'none',
    'write-mode',
  );
  const writePaths = (raw.writePaths ?? []).map((entry) => normalizeRelativePath(entry));
  if (writeMode !== 'none') {
    if (!suggestions) {
      throw new ConfigError('write-mode requires explicitly enabled suggestions/patches.');
    }
    if (writePaths.length === 0) {
      throw new ConfigError('write-mode requires at least one explicit write-path bound.');
    }
    for (const path of writePaths) {
      if (!isWritePathAllowed(path === '.' ? 'placeholder' : path, ['.'])) {
        throw new ConfigError('write-path is not allowed.', 'invalid_write_path', { path });
      }
    }
  }

  const gate = enumValue(raw.gate, ['advisory', 'enforce'] as const, 'advisory', 'gate');
  const failOn = enumValue(
    raw.failOn,
    ['none', ...SEVERITIES] as const,
    'none',
    'fail-on',
  );
  const failOnSeverity = failOn === 'none' ? undefined : failOn;
  if (gate === 'enforce' && !failOnSeverity) {
    throw new ConfigError('gate=enforce requires an explicit fail-on severity.', 'unqualified_gate');
  }
  if (gate === 'advisory' && failOnSeverity) {
    throw new ConfigError(
      'fail-on requires gate=enforce. Findings are advisory unless a qualified gate is explicitly configured.',
      'unqualified_gate',
    );
  }
  const gateMinConfidence = enumValue(
    raw.gateMinConfidence,
    ['low', 'medium', 'high'] as const,
    'high',
    'gate-min-confidence',
  );

  const apiKeyEnv = raw.apiKeyEnv ?? 'NINETWOS_API_KEY';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new ConfigError('api-key-env must be a valid environment variable name.');
  }
  const githubTokenEnv = raw.githubTokenEnv ?? 'GITHUB_TOKEN';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(githubTokenEnv)) {
    throw new ConfigError('github-token-env must be a valid environment variable name.');
  }

  const baseUrl = raw.baseUrl ?? env.NINETWOS_BASE_URL;
  if (baseUrl) {
    try {
      validateBaseUrl(baseUrl);
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : 'Invalid API base URL.');
    }
  }
  const githubApiUrl = raw.githubApiUrl ?? env.GITHUB_API_URL ?? 'https://api.github.com';
  if (!/^https:\/\//.test(githubApiUrl) && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/.test(githubApiUrl)) {
    throw new ConfigError('github-api-url must use HTTPS (loopback HTTP is allowed for tests).');
  }

  const estimatedInputTokens =
    raw.estimatedInputTokens ??
    parseInteger(env.NINETWOS_ESTIMATED_INPUT_TOKENS, 'estimated-input-tokens', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
  const clientMaxEstimatedCost =
    raw.clientMaxEstimatedCost ??
    parseDecimalString(env.NINETWOS_CLIENT_MAX_ESTIMATED_COST, 'client-max-estimated-cost');
  const usageFrom = validateDate(raw.usageFrom ?? env.NINETWOS_USAGE_FROM, 'usage-from');
  const usageTo = validateDate(raw.usageTo ?? env.NINETWOS_USAGE_TO, 'usage-to');
  if ((usageFrom && !usageTo) || (!usageFrom && usageTo)) {
    throw new ConfigError('usage-from and usage-to must be supplied together.');
  }

  return {
    workspace,
    repository,
    workflow,
    runId: String(runId),
    ...(runAttempt ? { runAttempt: String(runAttempt) } : {}),
    job: String(job),
    ...(raw.nonce ? { nonce: String(raw.nonce) } : {}),
    model: String(model),
    paths,
    outputDir,
    maxFileBytes,
    maxTotalBytes,
    ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    stop,
    ...(reasoning ? { reasoningEffort: reasoning } : {}),
    suggestions,
    writeMode,
    writePaths,
    gate,
    ...(failOnSeverity ? { failOn: failOnSeverity } : {}),
    gateMinConfidence,
    allowUntrustedAnalysis: raw.allowUntrustedAnalysis ?? false,
    allowUntrustedSecrets: raw.allowUntrustedSecrets ?? false,
    allowUntrustedGate: raw.allowUntrustedGate ?? false,
    apiKeyEnv,
    ...(baseUrl ? { baseUrl } : {}),
    githubTokenEnv,
    ...(githubApiUrl ? { githubApiUrl } : {}),
    ...(raw.githubBaseBranch ?? env.GITHUB_BASE_REF ?? env.GITHUB_REF_NAME
      ? { githubBaseBranch: String(raw.githubBaseBranch ?? env.GITHUB_BASE_REF ?? env.GITHUB_REF_NAME) }
      : {}),
    ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
    ...(clientMaxEstimatedCost !== undefined ? { clientMaxEstimatedCost } : {}),
    allowUnknownCost: raw.allowUnknownCost ?? false,
    reconcileUsage: raw.reconcileUsage ?? true,
    ...(usageFrom && usageTo ? { usageFrom, usageTo } : {}),
    ...(raw.operationFile ? { operationFile: normalizeRelativePath(raw.operationFile) } : {}),
    ...(raw.spendLedger ? { spendLedger: normalizeRelativePath(raw.spendLedger) } : {}),
    requestTimeoutMs:
      raw.requestTimeoutMs ??
      parseInteger(env.NINETWOS_REQUEST_TIMEOUT_MS, 'request-timeout-ms', {
        min: 1_000,
        max: 3_600_000,
      }) ??
      600_000,
    recoveryTimeoutMs:
      raw.recoveryTimeoutMs ??
      parseInteger(env.NINETWOS_RECOVERY_TIMEOUT_MS, 'recovery-timeout-ms', {
        min: 1_000,
        max: 300_000,
      }) ??
      30_000,
    maxRetries:
      raw.maxRetries ??
      parseInteger(env.NINETWOS_MAX_RETRIES, 'max-retries', { min: 0, max: 10 }) ??
      2,
  };
}

export function resolveWorkspaceAbsolute(workspace: string, path: string): string {
  return resolve(workspace, path);
}
