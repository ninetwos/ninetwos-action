import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { normalizeConfig, parseBoolean, parseDecimalString, parseInteger, ConfigError } from './config.js';
import { buildErrorDocument, errorExitCode, runCi } from './runner.js';
import { escapeCommandData, escapeCommandProperty, redactText, redactValue } from './redact.js';
import type { RawCiConfig, RunResult } from './types.js';

function rawInput(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  const candidates = [
    `INPUT_${upper.replace(/ /g, '_')}`,
    `INPUT_${upper.replace(/ /g, '_').replace(/-/g, '_')}`,
  ];
  for (const key of candidates) {
    const value = env[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function multiline(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function writeFileCommand(env: NodeJS.ProcessEnv, name: string, value: string): void {
  const path = env.GITHUB_OUTPUT;
  if (!path) return;
  const delimiter = `ninetwos_${randomUUID()}`;
  appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, 'utf8');
}

function output(env: NodeJS.ProcessEnv, name: string, value: unknown): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (env.GITHUB_OUTPUT) {
    writeFileCommand(env, name, text);
  } else {
    process.stdout.write(`${name}=${text}\n`);
  }
}

function mask(value: string): void {
  if (value) process.stdout.write(`::add-mask::${escapeCommandData(value)}\n`);
}

function annotation(
  env: NodeJS.ProcessEnv,
  level: 'notice' | 'warning' | 'error',
  message: string,
  properties: { file?: string; line?: number; title?: string } = {},
): void {
  const parts: string[] = [];
  if (properties.file) parts.push(`file=${escapeCommandProperty(properties.file)}`);
  if (properties.line !== undefined) parts.push(`line=${properties.line}`);
  if (properties.title) parts.push(`title=${escapeCommandProperty(properties.title)}`);
  const suffix = parts.length > 0 ? ` ${parts.join(',')}` : '';
  process.stdout.write(`::${level}${suffix}::${escapeCommandData(message)}\n`);
}

function setOutputs(
  env: NodeJS.ProcessEnv,
  result: RunResult,
  outputFiles: RunResult['outputFiles'],
): void {
  const document = result.document;
  output(env, 'status', result.status);
  output(env, 'findings-json', JSON.stringify(document));
  if (outputFiles.findingsJson) output(env, 'findings-file', outputFiles.findingsJson);
  if (outputFiles.sarif) output(env, 'sarif-file', outputFiles.sarif);
  if (outputFiles.patch) output(env, 'patch-file', outputFiles.patch);
  if (document.changes?.pull_request?.url) {
    output(env, 'pull-request-url', document.changes.pull_request.url);
  }
  if (document.changes?.applied_files) {
    output(env, 'applied-files', document.changes.applied_files);
  }
  output(env, 'operation-id', document.operation.operation_id);
  output(env, 'idempotency-key', document.operation.idempotency_key);
  if (document.operation.request_id) output(env, 'request-id', document.operation.request_id);
  output(env, 'estimated-max-cost', document.budget.estimated_max_cost);
  output(env, 'server-reservation', document.budget.server_authorized_reservation);
  output(env, 'actual-settled-consumption', document.budget.actual_settled_consumption);
  output(env, 'workflow-spend', document.budget.aggregate_workflow_spending);
  output(env, 'gate-decision', document.gate.decision);
  output(env, 'exit-code', String(result.exitCode));
  if (outputFiles.recoveryState) output(env, 'recovery-file', outputFiles.recoveryState);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.summaryMarkdown}\n`, 'utf8');
  }
  for (const entry of result.annotations) {
    annotation(env, entry.level, entry.message, {
      ...(entry.file ? { file: entry.file } : {}),
      ...(entry.line !== undefined ? { line: entry.line } : {}),
      ...(entry.title ? { title: entry.title } : {}),
    });
  }
}

function rawConfig(env: NodeJS.ProcessEnv): RawCiConfig {
  const maxFileBytes = parseInteger(rawInput(env, 'max-file-bytes'), 'max-file-bytes', {
    min: 1,
    max: 8_388_608,
  });
  const maxTotalBytes = parseInteger(rawInput(env, 'max-total-bytes'), 'max-total-bytes', {
    min: 1,
    max: 16_777_216,
  });
  const maxCompletionTokens = parseInteger(
    rawInput(env, 'max-completion-tokens'),
    'max-completion-tokens',
    { min: 1, max: Number.MAX_SAFE_INTEGER },
  );
  const temperatureRaw = rawInput(env, 'temperature');
  const topPRaw = rawInput(env, 'top-p');
  const temperature = temperatureRaw === undefined ? undefined : Number(temperatureRaw);
  const topP = topPRaw === undefined ? undefined : Number(topPRaw);
  const estimatedInputTokens = parseInteger(
    rawInput(env, 'estimated-input-tokens'),
    'estimated-input-tokens',
    { min: 0, max: Number.MAX_SAFE_INTEGER },
  );
  const requestTimeoutMs = parseInteger(
    rawInput(env, 'request-timeout-ms'),
    'request-timeout-ms',
    { min: 1_000, max: 3_600_000 },
  );
  const recoveryTimeoutMs = parseInteger(
    rawInput(env, 'recovery-timeout-ms'),
    'recovery-timeout-ms',
    { min: 1_000, max: 300_000 },
  );
  const maxRetries = parseInteger(rawInput(env, 'max-retries'), 'max-retries', {
    min: 0,
    max: 10,
  });
  return {
    ...(rawInput(env, 'workspace') ? { workspace: rawInput(env, 'workspace') } : {}),
    ...(rawInput(env, 'repository') ? { repository: rawInput(env, 'repository') } : {}),
    ...(rawInput(env, 'workflow') ? { workflow: rawInput(env, 'workflow') } : {}),
    ...(rawInput(env, 'run-id') ? { runId: rawInput(env, 'run-id') } : {}),
    ...(rawInput(env, 'run-attempt') ? { runAttempt: rawInput(env, 'run-attempt') } : {}),
    ...(rawInput(env, 'job') ? { job: rawInput(env, 'job') } : {}),
    ...(rawInput(env, 'nonce') ? { nonce: rawInput(env, 'nonce') } : {}),
    ...(rawInput(env, 'model') ? { model: rawInput(env, 'model') } : {}),
    paths: multiline(rawInput(env, 'paths')),
    ...(rawInput(env, 'output-dir') ? { outputDir: rawInput(env, 'output-dir') } : {}),
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
    ...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
    ...(temperature !== undefined && Number.isFinite(temperature) ? { temperature } : {}),
    ...(topP !== undefined && Number.isFinite(topP) ? { topP } : {}),
    stop: multiline(rawInput(env, 'stop')),
    ...(rawInput(env, 'reasoning-effort')
      ? { reasoningEffort: rawInput(env, 'reasoning-effort') }
      : {}),
    suggestions: parseBoolean(rawInput(env, 'suggestions'), 'suggestions', false),
    ...(rawInput(env, 'write-mode') ? { writeMode: rawInput(env, 'write-mode') } : {}),
    writePaths: multiline(rawInput(env, 'write-paths')),
    ...(rawInput(env, 'gate') ? { gate: rawInput(env, 'gate') } : {}),
    ...(rawInput(env, 'fail-on') ? { failOn: rawInput(env, 'fail-on') } : {}),
    ...(rawInput(env, 'gate-min-confidence')
      ? { gateMinConfidence: rawInput(env, 'gate-min-confidence') }
      : {}),
    allowUntrustedAnalysis: parseBoolean(
      rawInput(env, 'allow-untrusted-analysis'),
      'allow-untrusted-analysis',
      false,
    ),
    allowUntrustedSecrets: parseBoolean(
      rawInput(env, 'allow-untrusted-secrets'),
      'allow-untrusted-secrets',
      false,
    ),
    allowUntrustedGate: parseBoolean(
      rawInput(env, 'allow-untrusted-gate'),
      'allow-untrusted-gate',
      false,
    ),
    ...(rawInput(env, 'api-key-env') ? { apiKeyEnv: rawInput(env, 'api-key-env') } : {}),
    ...(rawInput(env, 'base-url') ? { baseUrl: rawInput(env, 'base-url') } : {}),
    ...(rawInput(env, 'github-token-env')
      ? { githubTokenEnv: rawInput(env, 'github-token-env') }
      : {}),
    ...(rawInput(env, 'github-api-url')
      ? { githubApiUrl: rawInput(env, 'github-api-url') }
      : {}),
    ...(rawInput(env, 'github-base-branch')
      ? { githubBaseBranch: rawInput(env, 'github-base-branch') }
      : {}),
    ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
    ...(parseDecimalString(
      rawInput(env, 'client-max-estimated-cost'),
      'client-max-estimated-cost',
    )
      ? {
          clientMaxEstimatedCost: parseDecimalString(
            rawInput(env, 'client-max-estimated-cost'),
            'client-max-estimated-cost',
          ),
        }
      : {}),
    allowUnknownCost: parseBoolean(
      rawInput(env, 'allow-unknown-cost'),
      'allow-unknown-cost',
      false,
    ),
    reconcileUsage: parseBoolean(rawInput(env, 'reconcile-usage'), 'reconcile-usage', true),
    ...(rawInput(env, 'usage-from') ? { usageFrom: rawInput(env, 'usage-from') } : {}),
    ...(rawInput(env, 'usage-to') ? { usageTo: rawInput(env, 'usage-to') } : {}),
    ...(rawInput(env, 'operation-file')
      ? { operationFile: rawInput(env, 'operation-file') }
      : {}),
    ...(rawInput(env, 'spend-ledger') ? { spendLedger: rawInput(env, 'spend-ledger') } : {}),
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(recoveryTimeoutMs !== undefined ? { recoveryTimeoutMs } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  };
}

export async function runAction(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const apiKey = rawInput(env, 'api-key');
  const githubToken = rawInput(env, 'github-token');
  if (apiKey) mask(apiKey);
  if (githubToken) mask(githubToken);
  try {
    const config = normalizeConfig(rawConfig(env), env);
    const result = await runCi(config, {
      env,
      ...(apiKey ? { apiKey } : {}),
      ...(githubToken ? { githubToken } : {}),
    });
    setOutputs(env, result, result.outputFiles);
    return result.exitCode;
  } catch (error) {
    const secrets = [apiKey, githubToken].filter((value): value is string => Boolean(value));
    const document = buildErrorDocument(error, secrets);
    const exitCode = errorExitCode(error);
    output(env, 'status', 'error');
    output(env, 'error-json', JSON.stringify(document));
    output(env, 'exit-code', String(exitCode));
    if (error && typeof error === 'object' && 'recoveryState' in error) {
      const recovery = (error as { recoveryState?: string }).recoveryState;
      if (recovery) output(env, 'recovery-file', recovery);
    }
    const message = redactText(
      error instanceof Error ? error.message : 'An unexpected error occurred.',
      secrets,
    );
    annotation(env, 'error', truncate(message, 1_000), {
      title: 'NineTwo\'s action failed',
    });
    if (!env.GITHUB_OUTPUT) {
      process.stderr.write(
        `${JSON.stringify(redactValue(document, secrets), null, 2)}\n`,
      );
    }
    return exitCode;
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}… [truncated]`;
}

if (process.env.NINETWOS_ACTION_NO_AUTORUN !== '1') {
  runAction().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `${redactText(error instanceof Error ? error.message : 'Unexpected action failure.')}\n`,
      );
      process.exitCode = 1;
    },
  );
}
