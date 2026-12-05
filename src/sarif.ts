import type { Finding, FindingsDocument, FixSuggestion } from './types.js';

function uriFor(path: string): string {
  return path.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function level(severity: Finding['severity']): 'error' | 'warning' | 'note' {
  if (severity === 'critical' || severity === 'high') return 'error';
  if (severity === 'medium') return 'warning';
  return 'note';
}

function ruleIdFor(finding: Finding, index: number): string {
  const slug = finding.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return `ninetwos/${slug || 'finding'}-${index + 1}`;
}

function fixFor(fix: FixSuggestion) {
  return {
    description: {
      text: fix.description ?? `Replace lines ${fix.start_line}-${fix.end_line} in ${fix.path}.`,
    },
    artifactChanges: [
      {
        artifactLocation: { uri: uriFor(fix.path) },
        replacements: [
          {
            deletedRegion: {
              startLine: fix.start_line,
              endLine: fix.end_line,
            },
            insertedContent: { text: fix.replacement },
          },
        ],
      },
    ],
  };
}

export function toSarif(document: FindingsDocument): Record<string, unknown> {
  const rules = document.findings.map((finding, index) => ({
    id: ruleIdFor(finding, index),
    name: finding.title.slice(0, 255),
    shortDescription: { text: finding.title },
    fullDescription: { text: finding.message },
    help: {
      text: [finding.evidence, finding.impact, finding.remediation]
        .filter(Boolean)
        .join('\n\n'),
    },
    defaultConfiguration: { level: level(finding.severity) },
    properties: {
      severity: finding.severity,
      ...(finding.confidence ? { confidence: finding.confidence } : {}),
      tags: ['security', 'ninetwos', finding.severity],
    },
  }));

  const results = document.findings.map((finding, index) => {
    const location = finding.file
      ? {
          physicalLocation: {
            artifactLocation: { uri: uriFor(finding.file) },
            ...(finding.start_line !== undefined
              ? {
                  region: {
                    startLine: finding.start_line,
                    ...(finding.end_line !== undefined ? { endLine: finding.end_line } : {}),
                  },
                }
              : {}),
          },
        }
      : undefined;
    return {
      ruleId: ruleIdFor(finding, index),
      ruleIndex: index,
      level: level(finding.severity),
      message: {
        text: [finding.title, finding.message].filter(Boolean).join(': '),
      },
      ...(location ? { locations: [location] } : {}),
      ...(finding.fixes.length > 0 ? { fixes: finding.fixes.map(fixFor) } : {}),
      partialFingerprints: {
        ninetwosFindingId: finding.id,
      },
      properties: {
        severity: finding.severity,
        ...(finding.confidence ? { confidence: finding.confidence } : {}),
        qualified_for_gate: finding.qualified,
        advisory: document.advisory,
      },
    };
  });

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'NineTwo\'s',
            version: document.tool.version,
            informationUri: 'https://github.com/ninetwos/ninetwos-action',
            rules,
          },
        },
        invocations: [
          {
            executionSuccessful: true,
            endTimeUtc: document.generated_at,
          },
        ],
        results,
        properties: {
          advisory: document.advisory,
          gate_decision: document.gate.decision,
          operation_id: document.operation.operation_id,
        },
      },
    ],
  };
}
