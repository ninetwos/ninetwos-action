import { readFileSync } from 'node:fs';
import type { FindingsDocument } from './types.js';

export interface UntrustedContext {
  untrusted: boolean;
  reasons: string[];
  eventName?: string;
  actor?: string;
  fork?: boolean;
  dependabot?: boolean;
}

function truthy(value: string | undefined): boolean {
  return value === 'true' || value === '1' || value === 'yes';
}

export function detectUntrustedContext(
  env: NodeJS.ProcessEnv = process.env,
  event?: unknown,
): UntrustedContext {
  const reasons: string[] = [];
  const eventName = env.GITHUB_EVENT_NAME;
  const actor = env.GITHUB_ACTOR;
  const dependabot =
    actor === 'dependabot[bot]' ||
    actor === 'dependabot-preview[bot]' ||
    env.GITHUB_TRIGGERING_ACTOR === 'dependabot[bot]' ||
    truthy(env.DEPENDABOT);
  let fork = false;

  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    reasons.push(`event:${eventName}`);
  }
  if (dependabot) reasons.push('actor:dependabot');

  const payload =
    event ??
    (() => {
      const path = env.GITHUB_EVENT_PATH;
      if (!path) return undefined;
      try {
        const text = readFileSync(path, 'utf8');
        if (Buffer.byteLength(text, 'utf8') > 16 * 1024 * 1024) return undefined;
        return JSON.parse(text) as unknown;
      } catch {
        return undefined;
      }
    })();

  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const pull = record.pull_request as Record<string, unknown> | undefined;
    const head = pull?.head as Record<string, unknown> | undefined;
    const headRepo = head?.repo as Record<string, unknown> | undefined;
    const baseRepo = pull?.base as { repo?: Record<string, unknown> } | undefined;
    const repository = env.GITHUB_REPOSITORY;
    if (headRepo?.fork === true) fork = true;
    if (
      typeof headRepo?.full_name === 'string' &&
      typeof repository === 'string' &&
      headRepo.full_name.toLowerCase() !== repository.toLowerCase()
    ) {
      fork = true;
    }
    if (
      typeof headRepo?.full_name === 'string' &&
      typeof baseRepo?.repo?.full_name === 'string' &&
      headRepo.full_name.toLowerCase() !== baseRepo.repo.full_name.toLowerCase()
    ) {
      fork = true;
    }
    if (head?.repo === null) fork = true;
    const sender = record.sender as Record<string, unknown> | undefined;
    if (
      sender?.login === 'dependabot[bot]' ||
      (pull?.user as Record<string, unknown> | undefined)?.login === 'dependabot[bot]'
    ) {
      if (!reasons.includes('actor:dependabot')) reasons.push('actor:dependabot');
    }
  }

  if (fork) reasons.push('fork');
  if (truthy(env.CI_UNTRUSTED)) reasons.push('env:CI_UNTRUSTED');
  const explicitTrusted = truthy(env.CI_TRUSTED);

  const untrusted =
    !explicitTrusted &&
    (reasons.length > 0 ||
      eventName === 'pull_request' ||
      eventName === 'pull_request_target' ||
      fork ||
      dependabot);

  return {
    untrusted,
    reasons: [...new Set(reasons)],
    ...(eventName ? { eventName } : {}),
    ...(actor ? { actor } : {}),
    ...(fork ? { fork: true } : {}),
    ...(dependabot ? { dependabot: true } : {}),
  };
}

export function toUntrustedDocument(
  context: UntrustedContext,
  secretsUsed: boolean,
): FindingsDocument['untrusted_context'] {
  return {
    untrusted: context.untrusted,
    reasons: context.reasons,
    ...(context.eventName ? { event_name: context.eventName } : {}),
    ...(context.actor ? { actor: context.actor } : {}),
    ...(context.fork ? { fork: true } : {}),
    ...(context.dependabot ? { dependabot: true } : {}),
    secrets_used: secretsUsed,
  };
}
