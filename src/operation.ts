import { createHash } from 'node:crypto';
import { canonicalize, payloadDigest } from '@ninetwos-/sdk';
import type { CiConfig, OperationIdentityDocument } from './types.js';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function contentDigestFor(files: Array<{ relative: string; sha256: string; bytes: number }>): string {
  return payloadDigest(
    canonicalize({
      version: 1,
      files: files.map((file) => ({
        path: file.relative,
        sha256: file.sha256,
        bytes: file.bytes,
      })),
    }),
  );
}

export interface AnalysisConfigurationInput {
  model: string;
  maxCompletionTokens: number;
  temperature?: number;
  topP?: number;
  stop: string[];
  reasoningEffort?: 'low' | 'xhigh';
  suggestions: boolean;
}

export function analysisConfigDigest(input: AnalysisConfigurationInput): string {
  return payloadDigest(
    canonicalize({
      version: 1,
      prompt: 'ninetwos-security-review-v1',
      output: 'structured-findings-v1',
      model: input.model,
      max_completion_tokens: input.maxCompletionTokens,
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.topP !== undefined ? { top_p: input.topP } : {}),
      ...(input.stop.length > 0 ? { stop: input.stop } : {}),
      ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
      suggestions: input.suggestions,
    }),
  );
}

/**
 * Derive a stable logical operation identity. GitHub's run attempt is
 * deliberately excluded: reruns of the same run/job/content/config/model must
 * reuse the same idempotency key. A caller-provided nonce is the explicit
 * escape hatch for a genuinely new operation.
 */
export function deriveOperationIdentity(
  config: CiConfig,
  contentDigest: string,
  configDigest: string,
): OperationIdentityDocument {
  const identity = {
    version: '1' as const,
    repository: config.repository,
    workflow: config.workflow,
    run_id: config.runId,
    job: config.job,
    content_digest: contentDigest,
    model: config.model,
    analysis_config_digest: configDigest,
    ...(config.nonce ? { nonce: config.nonce } : {}),
  };
  const canonical = canonicalize(identity);
  const digest = sha256(canonical);
  const operationId = `ninetwos_op_${digest.slice(0, 32)}`;
  return {
    ...identity,
    ...(config.runAttempt ? { run_attempt: config.runAttempt } : {}),
    operation_id: operationId,
    idempotency_key: `ninetwos-ci-${digest}`,
  };
}

export function operationStateRelativePath(
  config: CiConfig,
  operation: OperationIdentityDocument,
): string {
  if (config.operationFile) return config.operationFile;
  return `${config.outputDir}/operations/${operation.operation_id}.json`;
}

export function recoveryStateRelativePath(
  config: CiConfig,
  operation: OperationIdentityDocument,
): string {
  return `${config.outputDir}/recovery/${operation.operation_id}.json`;
}
