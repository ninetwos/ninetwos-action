#!/usr/bin/env node
import { parseArgs } from 'node:util';
import {
  ConfigError,
  normalizeConfig,
  parseBoolean,
  parseDecimalString,
  parseInteger,
} from './config.js';
import { buildErrorDocument, errorExitCode, runCi } from './runner.js';
import { redactText, redactValue } from './redact.js';
import { ACTION_VERSION } from './types.js';
import type { RawCiConfig } from './types.js';

const HELP = `ninetwos-ci - advisory NineTwo's security analysis for generic CI

Usage:
  ninetwos-ci --model MODEL_ID --run-id STABLE_RUN_ID --file path [--file path ...]
  ninetwos-ci --model MODEL_ID --run-id STABLE_RUN_ID --output text path ...

Required identity:
  --model ID                 Caller-selected model (no default)
  --run-id ID                Stable across retries/reruns of the same logical operation
  --file PATH                Explicit workspace-relative file (repeatable)

Common options:
  --workspace DIR            Absolute workspace root (default: CI_WORKSPACE/GITHUB_WORKSPACE/cwd)
  --repository OWNER/REPO    Repository identity (default: CI_REPOSITORY/GITHUB_REPOSITORY)
  --workflow ID              Stable workflow identity
  --job ID                   Stable job identity (add matrix suffix when needed)
  --nonce VALUE              Request a new logical operation for identical input/config
  --output-dir DIR           Default: .ninetwos
  --max-completion-tokens N  Explicit output limit; otherwise dynamic model capability
  --max-file-bytes N         Per-file byte bound
  --max-total-bytes N        Combined byte bound
  --suggestions              Allow model-suggested fixes (does not write)
  --write-mode MODE          none (default), patch, apply, or pr
  --write-path PATH          Authorized write bound (repeatable; required for writes)
  --gate advisory|enforce    advisory is the default
  --fail-on SEVERITY         critical|high|medium|low|info (requires --gate enforce)
  --gate-min-confidence C    low|medium|high (default high)
  --allow-untrusted-analysis
  --allow-untrusted-secrets
  --allow-untrusted-gate
  --api-key-env NAME         Default: NINETWOS_API_KEY
  --base-url URL             NineTwo's API origin
  --github-token-env NAME    Default: GITHUB_TOKEN
  --github-api-url URL       Default: GITHUB_API_URL/https://api.github.com
  --github-base-branch NAME  Base branch for --write-mode pr
  --estimated-input-tokens N
  --client-max-estimated-cost AMOUNT
  --allow-unknown-cost
  --no-reconcile-usage       Skip metering-ledger reconciliation
  --usage-from YYYY-MM-DD --usage-to YYYY-MM-DD
  --operation-file PATH      Durable SDK PendingOperation state
  --spend-ledger PATH        Client-observed workflow ledger
  --request-timeout-ms N
  --recovery-timeout-ms N
  --max-retries N
  --untrusted                Mark a generic CI context untrusted
  --trusted                  Explicitly mark trusted (overrides CI_UNTRUSTED)
  --output json|text         Default: json
  --json                     Alias for --output json
  --version
  --help

Security:
  No shell execution, directory scanning, glob expansion, or implicit file discovery.
  Findings are advisory unless --gate enforce and --fail-on are both explicit.
  Write/PR modes are opt-in, path-bounded, and never auto-merge.
`;

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
  json: { type: 'boolean' },
  output: { type: 'string' },
  workspace: { type: 'string' },
  repository: { type: 'string' },
  workflow: { type: 'string' },
  'run-id': { type: 'string' },
  'run-attempt': { type: 'string' },
  job: { type: 'string' },
  nonce: { type: 'string' },
  model: { type: 'string' },
  file: { type: 'string', multiple: true, short: 'f' },
  'output-dir': { type: 'string' },
  'max-file-bytes': { type: 'string' },
  'max-total-bytes': { type: 'string' },
  'max-completion-tokens': { type: 'string' },
  temperature: { type: 'string' },
  'top-p': { type: 'string' },
  stop: { type: 'string', multiple: true },
  'reasoning-effort': { type: 'string' },
  suggestions: { type: 'boolean' },
  'write-mode': { type: 'string' },
  'write-path': { type: 'string', multiple: true },
  gate: { type: 'string' },
  'fail-on': { type: 'string' },
  'gate-min-confidence': { type: 'string' },
  'allow-untrusted-analysis': { type: 'boolean' },
  'allow-untrusted-secrets': { type: 'boolean' },
  'allow-untrusted-gate': { type: 'boolean' },
  'api-key-env': { type: 'string' },
  'base-url': { type: 'string' },
  'github-token-env': { type: 'string' },
  'github-api-url': { type: 'string' },
  'github-base-branch': { type: 'string' },
  'estimated-input-tokens': { type: 'string' },
  'client-max-estimated-cost': { type: 'string' },
  'allow-unknown-cost': { type: 'boolean' },
  'reconcile-usage': { type: 'boolean' },
  'no-reconcile-usage': { type: 'boolean' },
  'usage-from': { type: 'string' },
  'usage-to': { type: 'string' },
  'operation-file': { type: 'string' },
  'spend-ledger': { type: 'string' },
  'request-timeout-ms': { type: 'string' },
  'recovery-timeout-ms': { type: 'string' },
  'max-retries': { type: 'string' },
  untrusted: { type: 'boolean' },
  trusted: { type: 'boolean' },
} as const;

function stringValue(value: string | boolean | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function listValue(value: string | boolean | string[] | undefined): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value;
  return [];
}

function numberOption(
  value: string | boolean | string[] | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  return parseInteger(stringValue(value), name, { min, max });
}

function rawConfig(values: Record<string, string | boolean | string[] | undefined>, positionals: string[]): RawCiConfig {
  const reconcile =
    values['no-reconcile-usage'] === true
      ? false
      : parseBoolean(values['reconcile-usage'], 'reconcile-usage', true);
  return {
    ...(stringValue(values.workspace) ? { workspace: stringValue(values.workspace) } : {}),
    ...(stringValue(values.repository) ? { repository: stringValue(values.repository) } : {}),
    ...(stringValue(values.workflow) ? { workflow: stringValue(values.workflow) } : {}),
    ...(stringValue(values['run-id']) ? { runId: stringValue(values['run-id']) } : {}),
    ...(stringValue(values['run-attempt'])
      ? { runAttempt: stringValue(values['run-attempt']) }
      : {}),
    ...(stringValue(values.job) ? { job: stringValue(values.job) } : {}),
    ...(stringValue(values.nonce) ? { nonce: stringValue(values.nonce) } : {}),
    ...(stringValue(values.model) ? { model: stringValue(values.model) } : {}),
    paths: [...positionals, ...listValue(values.file)],
    ...(stringValue(values['output-dir']) ? { outputDir: stringValue(values['output-dir']) } : {}),
    ...(numberOption(values['max-file-bytes'], 'max-file-bytes', 1, 8_388_608) !== undefined
      ? { maxFileBytes: numberOption(values['max-file-bytes'], 'max-file-bytes', 1, 8_388_608) }
      : {}),
    ...(numberOption(values['max-total-bytes'], 'max-total-bytes', 1, 16_777_216) !== undefined
      ? {
          maxTotalBytes: numberOption(
            values['max-total-bytes'],
            'max-total-bytes',
            1,
            16_777_216,
          ),
        }
      : {}),
    ...(numberOption(
      values['max-completion-tokens'],
      'max-completion-tokens',
      1,
      Number.MAX_SAFE_INTEGER,
    ) !== undefined
      ? {
          maxCompletionTokens: numberOption(
            values['max-completion-tokens'],
            'max-completion-tokens',
            1,
            Number.MAX_SAFE_INTEGER,
          ),
        }
      : {}),
    ...(stringValue(values.temperature) !== undefined
      ? { temperature: Number(stringValue(values.temperature)) }
      : {}),
    ...(stringValue(values['top-p']) !== undefined
      ? { topP: Number(stringValue(values['top-p'])) }
      : {}),
    stop: listValue(values.stop),
    ...(stringValue(values['reasoning-effort'])
      ? { reasoningEffort: stringValue(values['reasoning-effort']) }
      : {}),
    suggestions: parseBoolean(values.suggestions, 'suggestions', false),
    ...(stringValue(values['write-mode'])
      ? { writeMode: stringValue(values['write-mode']) }
      : {}),
    writePaths: listValue(values['write-path']),
    ...(stringValue(values.gate) ? { gate: stringValue(values.gate) } : {}),
    ...(stringValue(values['fail-on']) ? { failOn: stringValue(values['fail-on']) } : {}),
    ...(stringValue(values['gate-min-confidence'])
      ? { gateMinConfidence: stringValue(values['gate-min-confidence']) }
      : {}),
    allowUntrustedAnalysis: parseBoolean(
      values['allow-untrusted-analysis'],
      'allow-untrusted-analysis',
      false,
    ),
    allowUntrustedSecrets: parseBoolean(
      values['allow-untrusted-secrets'],
      'allow-untrusted-secrets',
      false,
    ),
    allowUntrustedGate: parseBoolean(
      values['allow-untrusted-gate'],
      'allow-untrusted-gate',
      false,
    ),
    ...(stringValue(values['api-key-env'])
      ? { apiKeyEnv: stringValue(values['api-key-env']) }
      : {}),
    ...(stringValue(values['base-url']) ? { baseUrl: stringValue(values['base-url']) } : {}),
    ...(stringValue(values['github-token-env'])
      ? { githubTokenEnv: stringValue(values['github-token-env']) }
      : {}),
    ...(stringValue(values['github-api-url'])
      ? { githubApiUrl: stringValue(values['github-api-url']) }
      : {}),
    ...(stringValue(values['github-base-branch'])
      ? { githubBaseBranch: stringValue(values['github-base-branch']) }
      : {}),
    ...(numberOption(
      values['estimated-input-tokens'],
      'estimated-input-tokens',
      0,
      Number.MAX_SAFE_INTEGER,
    ) !== undefined
      ? {
          estimatedInputTokens: numberOption(
            values['estimated-input-tokens'],
            'estimated-input-tokens',
            0,
            Number.MAX_SAFE_INTEGER,
          ),
        }
      : {}),
    ...(stringValue(values['client-max-estimated-cost'])
      ? {
          clientMaxEstimatedCost: parseDecimalString(
            stringValue(values['client-max-estimated-cost']),
            'client-max-estimated-cost',
          ),
        }
      : {}),
    allowUnknownCost: parseBoolean(values['allow-unknown-cost'], 'allow-unknown-cost', false),
    reconcileUsage: reconcile,
    ...(stringValue(values['usage-from']) ? { usageFrom: stringValue(values['usage-from']) } : {}),
    ...(stringValue(values['usage-to']) ? { usageTo: stringValue(values['usage-to']) } : {}),
    ...(stringValue(values['operation-file'])
      ? { operationFile: stringValue(values['operation-file']) }
      : {}),
    ...(stringValue(values['spend-ledger'])
      ? { spendLedger: stringValue(values['spend-ledger']) }
      : {}),
    ...(numberOption(values['request-timeout-ms'], 'request-timeout-ms', 1_000, 3_600_000) !==
    undefined
      ? {
          requestTimeoutMs: numberOption(
            values['request-timeout-ms'],
            'request-timeout-ms',
            1_000,
            3_600_000,
          ),
        }
      : {}),
    ...(numberOption(
      values['recovery-timeout-ms'],
      'recovery-timeout-ms',
      1_000,
      300_000,
    ) !== undefined
      ? {
          recoveryTimeoutMs: numberOption(
            values['recovery-timeout-ms'],
            'recovery-timeout-ms',
            1_000,
            300_000,
          ),
        }
      : {}),
    ...(numberOption(values['max-retries'], 'max-retries', 0, 10) !== undefined
      ? { maxRetries: numberOption(values['max-retries'], 'max-retries', 0, 10) } : {}),
  };
}

export async function runGenericCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Invalid arguments.'}\nRun ninetwos-ci --help.\n`,
    );
    return 2;
  }
  const values = parsed.values as Record<string, string | boolean | string[] | undefined>;
  if (values.help === true) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version === true) {
    process.stdout.write(`${ACTION_VERSION}\n`);
    return 0;
  }
  const outputMode =
    values.json === true ? 'json' : stringValue(values.output) ?? 'json';
  if (outputMode !== 'json' && outputMode !== 'text') {
    process.stderr.write('--output must be json or text.\n');
    return 2;
  }
  if (values.untrusted === true && values.trusted === true) {
    process.stderr.write('--untrusted and --trusted cannot be combined.\n');
    return 2;
  }
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(values.untrusted === true ? { CI_UNTRUSTED: 'true' } : {}),
    ...(values.trusted === true ? { CI_TRUSTED: 'true' } : {}),
  };
  const apiKeyEnv = stringValue(values['api-key-env']) ?? 'NINETWOS_API_KEY';
  const githubTokenEnv = stringValue(values['github-token-env']) ?? 'GITHUB_TOKEN';
  const secrets = [effectiveEnv[apiKeyEnv], effectiveEnv[githubTokenEnv]].filter(
    (value): value is string => Boolean(value),
  );
  try {
    const config = normalizeConfig(rawConfig(values, parsed.positionals), effectiveEnv);
    const result = await runCi(config, { env: effectiveEnv });
    if (outputMode === 'json') {
      process.stdout.write(`${JSON.stringify(redactValue(result.document, secrets), null, 2)}\n`);
    } else {
      process.stdout.write(`${redactText(result.summaryMarkdown, secrets)}\n`);
    }
    return result.exitCode;
  } catch (error) {
    const document = buildErrorDocument(error, secrets);
    if (outputMode === 'json') {
      process.stderr.write(`${JSON.stringify(redactValue(document, secrets), null, 2)}\n`);
    } else {
      const message =
        error instanceof Error ? error.message : 'An unexpected error occurred.';
      process.stderr.write(`error: ${redactText(message, secrets)}\n`);
    }
    return errorExitCode(error);
  }
}

if (process.env.NINETWOS_CLI_NO_AUTORUN !== '1') {
  runGenericCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `${redactText(error instanceof Error ? error.message : 'Unexpected CLI failure.')}\n`,
      );
      process.exitCode = error instanceof ConfigError ? 12 : 1;
    },
  );
}
