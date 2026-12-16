import { ConfigError } from './config.js';

/**
 * Reasoning efforts are model-defined identifiers. The action must not pin a
 * fixed union: discovery may advertise none/minimal/xhigh/max, a future
 * identifier, or no reasoning at all.
 */
export const MAX_REASONING_EFFORT_CHARS = 64;
const REASONING_EFFORT_PATTERN = /^(?!default$)[a-z][a-z0-9_-]{0,63}$/;

export interface ReasoningDiscovery {
  id: string;
  reasoning_efforts?: unknown;
  capabilities?: unknown;
}

export function advertisedReasoningEfforts(model: ReasoningDiscovery): string[] | null {
  let raw: unknown;
  if (model.reasoning_efforts !== undefined) {
    raw = model.reasoning_efforts;
  } else if (typeof model.capabilities === 'object' && model.capabilities !== null) {
    raw = (model.capabilities as { reasoning_efforts?: unknown }).reasoning_efforts;
  }
  if (!Array.isArray(raw)) return null;
  const efforts: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_REASONING_EFFORT_CHARS) {
      return null;
    }
    const normalized = value.trim();
    if (!REASONING_EFFORT_PATTERN.test(normalized)) return null;
    if (!efforts.includes(normalized)) efforts.push(normalized);
  }
  return efforts;
}

export function resolveReasoningEffort(
  model: ReasoningDiscovery,
  requested: string | undefined,
): string | undefined {
  if (requested === undefined) return undefined;
  const supported = advertisedReasoningEfforts(model);
  if (supported === null) {
    throw new ConfigError(
      `Model ${model.id} does not advertise a reasoning-effort capability set. ` +
        'Refusing to guess; choose a model whose discovery metadata lists reasoning_efforts.',
      'reasoning_capability_unavailable',
      { model: model.id },
    );
  }
  if (!supported.includes(requested)) {
    throw new ConfigError(
      `Model ${model.id} does not support reasoning effort '${requested}'. ` +
        `Advertised values: ${supported.length > 0 ? supported.join(', ') : '(none)'}.`,
      'unsupported_reasoning_effort',
      { model: model.id, requested, supported },
    );
  }
  return requested;
}
