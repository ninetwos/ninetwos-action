import type { CiConfig, Finding, GateReport } from './types.js';
import { confidenceRank, severityRank } from './findings.js';
import type { UntrustedContext } from './context.js';

export function evaluateGate(
  config: CiConfig,
  findings: readonly Finding[],
  untrusted: UntrustedContext,
): GateReport {
  const base = {
    mode: config.gate,
    fail_on: config.failOn,
    min_confidence: config.gateMinConfidence,
    untrusted_context: untrusted.untrusted,
    untrusted_gate_allowed: config.allowUntrustedGate,
  };
  if (config.gate === 'advisory') {
    return {
      ...base,
      decision: findings.length > 0 ? 'advisory' : 'pass',
      blocking: false,
      qualified: false,
      reason:
        findings.length > 0
          ? 'Findings are advisory. No release-blocking verdict is produced unless gate=enforce and fail-on are explicitly configured.'
          : 'No findings; advisory run completed.',
    };
  }
  if (untrusted.untrusted && !config.allowUntrustedGate) {
    return {
      ...base,
      decision: 'skipped',
      blocking: false,
      qualified: false,
      reason:
        'A gate was configured, but untrusted pull_request/fork/Dependabot contexts cannot block releases without allow-untrusted-gate=true.',
    };
  }
  const threshold = config.failOn ? severityRank(config.failOn) : Number.POSITIVE_INFINITY;
  const minConfidence = confidenceRank(config.gateMinConfidence);
  const blockingFindings = findings.filter(
    (finding) =>
      finding.qualified &&
      severityRank(finding.severity) >= threshold &&
      confidenceRank(finding.confidence ?? 'low') >= minConfidence,
  );
  if (blockingFindings.length > 0) {
    return {
      ...base,
      decision: 'block',
      blocking: true,
      qualified: true,
      reason: `${blockingFindings.length} qualified finding(s) met the explicitly configured severity/confidence gate.`,
    };
  }
  return {
    ...base,
    decision: 'pass',
    blocking: false,
    qualified: true,
    reason: 'No qualified finding met the explicitly configured severity/confidence gate.',
  };
}
