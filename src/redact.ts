const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|api[-_]?key|x-api-key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|token|secret|password|credential|cookie|set-cookie|github[-_]?token)$/i;
const BEARER = /\bBearer\s+[^\s,;]+/gi;
const NINETWOS_KEY = /\bntw_[A-Za-z0-9_-]{4,}\b/g;
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(value: string, secrets: readonly string[] = []): string {
  let result = value;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      result = result.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
    }
  }
  return result
    .replace(BEARER, 'Bearer [REDACTED]')
    .replace(NINETWOS_KEY, '[REDACTED]')
    .replace(GITHUB_TOKEN, '[REDACTED]');
}

export function redactValue(
  value: unknown,
  secrets: readonly string[] = [],
  fieldName = '',
  depth = 0,
): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return SENSITIVE_KEY.test(fieldName) ? '[REDACTED]' : redactText(value, secrets);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 500)
      .map((entry) => redactValue(entry, secrets, fieldName, depth + 1));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 500)) {
      output[key] = SENSITIVE_KEY.test(key)
        ? '[REDACTED]'
        : redactValue(entry, secrets, key, depth + 1);
    }
    return output;
  }
  return String(value);
}

export function truncate(value: string, maxLength = 4_000): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}… [truncated]`;
}

export function escapeCommandData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export function escapeCommandProperty(value: string): string {
  return escapeCommandData(value)
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}
