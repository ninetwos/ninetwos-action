import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CiConfig, RawCiConfig } from '../../src/types.js';
import { normalizeConfig } from '../../src/config.js';

export function makeWorkspace(files: Record<string, string> = {}): string {
  const workspace = mkdtempSync(join(tmpdir(), 'ninetwos-action-test-'));
  for (const [path, content] of Object.entries(files)) {
    const target = join(workspace, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return workspace;
}

export function cleanup(workspace: string): void {
  rmSync(workspace, { recursive: true, force: true });
}

export function testConfig(
  workspace: string,
  overrides: RawCiConfig = {},
  env: NodeJS.ProcessEnv = {},
): CiConfig {
  return normalizeConfig(
    {
      workspace,
      repository: 'acme/widgets',
      workflow: 'ci.yml',
      runId: 'run-123',
      job: 'security',
      model: 'zuv-test',
      paths: ['src/a.ts'],
      reconcileUsage: true,
      ...overrides,
    },
    {
      CI_REPOSITORY: 'acme/widgets',
      CI_WORKFLOW: 'ci.yml',
      CI_RUN_ID: 'run-123',
      CI_JOB_ID: 'security',
      ...env,
    },
    workspace,
  );
}

export const SAMPLE_FILE = 'const query = "SELECT * FROM users WHERE id = " + userInput;\n';
