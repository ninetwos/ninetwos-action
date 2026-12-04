import { createHash } from 'node:crypto';
import type { AuthorizedFile, CiConfig, Confidence, Finding, FixSuggestion, Severity } from './types.js';
import { isWritePathAllowed, normalizeRelativePath } from './path-safety.js';
import { truncate } from './redact.js';

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
const CONFIDENCES: readonly Confidence[] = ['low', 'medium', 'high'];
const MAX_FINDINGS = 200;
const MAX_FIXES_PER_FINDING = 8;
const MAX_REPLACEMENT_BYTES = 65_536;
const MAX_CHANGED_LINES = 200;

function text(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/\u0000/g, '').trim();
  return truncate(cleaned, maxLength);
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\u0000/g, '').trim();
  return cleaned ? truncate(cleaned, maxLength) : undefined;
}

function integer(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

function severityOf(value: unknown): Severity {
  return SEVERITIES.includes(value as Severity) ? (value as Severity) : 'info';
}

function confidenceOf(value: unknown): Confidence | undefined {
  return CONFIDENCES.includes(value as Confidence) ? (value as Confidence) : undefined;
}

function findingId(parts: string[]): string {
  return `ninetwos-${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)}`;
}

export interface ParsedModelOutput {
  summary: string;
  findings: Finding[];
  warnings: string[];
}

export function parseModelOutput(
  content: string | null | undefined,
  config: CiConfig,
  authorizedFiles: readonly AuthorizedFile[],
): ParsedModelOutput {
  const warnings: string[] = [];
  const raw = (content ?? '').trim();
  if (!raw) {
    return {
      summary: 'The model returned an empty response; no findings were inferred.',
      findings: [],
      warnings: ['model_output_empty'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(raw);
    if (fenced?.[1]) {
      try {
        parsed = JSON.parse(fenced[1]);
      } catch {
        parsed = undefined;
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      summary: truncate(raw, 2_000),
      findings: [],
      warnings: ['model_output_not_json_no_findings_inferred'],
    };
  }

  const record = parsed as Record<string, unknown>;
  const summary = text(record.summary, 'No summary supplied.', 4_000);
  const rawFindings = Array.isArray(record.findings) ? record.findings : [];
  if (rawFindings.length > MAX_FINDINGS) {
    warnings.push(`model_findings_truncated_to_${MAX_FINDINGS}`);
  }
  const files = new Map(authorizedFiles.map((file) => [file.relative, file]));
  const findings: Finding[] = [];

  for (const [index, entry] of rawFindings.slice(0, MAX_FINDINGS).entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const severity = severityOf(item.severity);
    const title = text(item.title, `Finding ${index + 1}`, 500);
    const message =
      optionalText(item.message, 4_000) ??
      optionalText(item.evidence, 4_000) ??
      optionalText(item.description, 4_000) ??
      title;
    const evidence = optionalText(item.evidence, 4_000);
    const impact = optionalText(item.impact, 2_000);
    const remediation = optionalText(item.remediation, 4_000);
    const confidence = confidenceOf(item.confidence);
    let file: string | undefined;
    try {
      const candidate = optionalText(item.file ?? item.path, 1_000);
      if (candidate && files.has(normalizeRelativePath(candidate))) file = normalizeRelativePath(candidate);
    } catch {
      file = undefined;
    }
    const source = file ? files.get(file) : undefined;
    const lineCount = source ? source.text.split(/\r?\n/).length : 0;
    const start = integer(item.start_line ?? item.line);
    const end = integer(item.end_line) ?? start;
    const startLine = start !== undefined && start >= 1 && start <= lineCount ? start : undefined;
    const endLine =
      end !== undefined && end >= (startLine ?? 1) && end <= lineCount ? end : startLine;

    const fixes = config.suggestions
      ? parseFixes(item.fixes, config, files, warnings, title)
      : [];
    const qualified = Boolean(
      file &&
        source &&
        startLine !== undefined &&
        evidence &&
        remediation &&
        (confidence ?? 'low') !== 'low',
    );

    findings.push({
      id: findingId([
        file ?? '',
        String(startLine ?? ''),
        severity,
        title,
        message,
      ]),
      severity,
      title,
      message,
      ...(evidence ? { evidence } : {}),
      ...(impact ? { impact } : {}),
      ...(remediation ? { remediation } : {}),
      ...(file ? { file } : {}),
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(endLine !== undefined ? { end_line: endLine } : {}),
      ...(confidence ? { confidence } : {}),
      qualified,
      fixes,
    });
  }

  return { summary, findings, warnings };
}

function parseFixes(
  value: unknown,
  config: CiConfig,
  files: Map<string, AuthorizedFile>,
  warnings: string[],
  findingTitle: string,
): FixSuggestion[] {
  if (!Array.isArray(value)) return [];
  const fixes: FixSuggestion[] = [];
  for (const entry of value.slice(0, MAX_FIXES_PER_FINDING)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    let path: string;
    try {
      path = normalizeRelativePath(String(item.path ?? ''));
    } catch {
      warnings.push('fix_rejected_invalid_path');
      continue;
    }
    const source = files.get(path);
    if (!source) {
      warnings.push('fix_rejected_path_not_authorized_input');
      continue;
    }
    if (config.writeMode !== 'none' && !isWritePathAllowed(path, config.writePaths)) {
      warnings.push('fix_rejected_outside_write_paths');
      continue;
    }
    const lines = source.text.split(/\r?\n/);
    const start = integer(item.start_line);
    const end = integer(item.end_line) ?? start;
    if (
      start === undefined ||
      end === undefined ||
      start < 1 ||
      end < start ||
      end > lines.length ||
      end - start + 1 > MAX_CHANGED_LINES
    ) {
      warnings.push('fix_rejected_invalid_or_excessive_line_range');
      continue;
    }
    const replacement = typeof item.replacement === 'string' ? item.replacement : undefined;
    if (replacement === undefined || Buffer.byteLength(replacement, 'utf8') > MAX_REPLACEMENT_BYTES) {
      warnings.push('fix_rejected_missing_or_oversized_replacement');
      continue;
    }
    fixes.push({
      path,
      start_line: start,
      end_line: end,
      replacement,
      ...(optionalText(item.description, 500)
        ? { description: optionalText(item.description, 500) }
        : {}),
    });
  }
  if (Array.isArray(value) && value.length > MAX_FIXES_PER_FINDING) {
    warnings.push(`fixes_truncated_for_${findingTitle}`);
  }
  return fixes;
}

export function applyFixes(
  source: AuthorizedFile,
  fixes: readonly FixSuggestion[],
): { content: string; applied: number; rejected: number } {
  if (fixes.length === 0) return { content: source.text, applied: 0, rejected: 0 };
  const lines = source.text.split(/\r?\n/);
  const ordered = [...fixes].sort((a, b) => b.start_line - a.start_line);
  let applied = 0;
  let rejected = 0;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const fix of ordered) {
    if (
      fix.path !== source.relative ||
      fix.start_line < 1 ||
      fix.end_line < fix.start_line ||
      fix.end_line > lines.length ||
      fix.end_line >= previousStart
    ) {
      rejected += 1;
      continue;
    }
    lines.splice(
      fix.start_line - 1,
      fix.end_line - fix.start_line + 1,
      ...fix.replacement.split(/\r?\n/),
    );
    previousStart = fix.start_line;
    applied += 1;
  }
  return { content: lines.join('\n'), applied, rejected };
}

export function severityRank(severity: Severity): number {
  return { critical: 5, high: 4, medium: 3, low: 2, info: 1 }[severity];
}

export function confidenceRank(confidence: Confidence): number {
  return { low: 1, medium: 2, high: 3 }[confidence];
}
