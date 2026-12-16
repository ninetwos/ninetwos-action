<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ninetwos/ninetwos-docs/main/public/media/ninetwos-white.svg">
    <img alt="NineTwo's" src="https://raw.githubusercontent.com/ninetwos/ninetwos-docs/main/public/media/ninetwos-black.svg" width="220">
  </picture>
</p>

# NineTwo's GitHub Action

Advisory-by-default security analysis for GitHub Actions and other CI systems,
built on `@ninetwos-/sdk` and `@ninetwos-/cli`.

[![Release](https://img.shields.io/github/v/release/ninetwos/ninetwos-action?label=release)](https://github.com/ninetwos/ninetwos-action/releases) [![Node](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)](https://nodejs.org/) [![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Documentation](https://docs.ninetwos.com) · [Console](https://console.ninetwos.com) · [CI guide](https://docs.ninetwos.com/docs/ci) · [Releases](https://github.com/ninetwos/ninetwos-action/releases)

The action is distributed through GitHub Releases. It does not publish to npm or
the GitHub Marketplace.

## GitHub Action

```yaml
permissions:
  contents: read

steps:
  - uses: actions/checkout@v4
  - uses: ninetwos/ninetwos-action@v0.1.1
    with:
      model: <caller-selected-model>
      paths: |
        src/auth.ts
        src/session.ts
      # advisory by default; explicitly configure a qualified gate only if wanted
      # gate: enforce
      # fail-on: high
    env:
      NINETWOS_API_KEY: ${{ secrets.NINETWOS_API_KEY }}
```

`paths` names individual workspace-relative files. The action does not scan
directories or expand globs, and it never checks out or executes pull-request
code. For forks, `pull_request_target`, and Dependabot, the default is a
successful skip with no secret read and no network dispatch.

`reasoning-effort` is an optional model-defined identifier. When supplied, it
is validated against the selected model's discovery `reasoning_efforts` set
(for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or a
future identifier). Unsupported values, or a model with no advertised set,
fail explicitly; omitting the setting never invents a universal default.

### Explicit untrusted analysis

Untrusted analysis requires three independent decisions:

```yaml
with:
  model: <caller-selected-model>
  paths: src/parser.ts
  allow-untrusted-analysis: true
  allow-untrusted-secrets: true
  # allow-untrusted-gate: true  # only if a qualified gate may block this context
```

Write/PR modes remain disabled for untrusted contexts even when these are set.

### Qualified gate

```yaml
with:
  model: <caller-selected-model>
  paths: src/auth.ts
  gate: enforce
  fail-on: high
  gate-min-confidence: high
```

A finding can block only when it has an authorized file, valid line range,
evidence, remediation, and sufficient model-reported confidence. Findings are
never treated as authoritative vulnerability proof. `fail-on` without
`gate: enforce` is a configuration error; an unqualified gate cannot silently
block.

### Suggestions and writes

`suggestions: true` permits fix data in JSON/SARIF but writes nothing. Write
mode additionally requires explicit `write-paths`:

```yaml
with:
  model: <caller-selected-model>
  paths: src/auth.ts
  suggestions: true
  write-mode: patch   # patch | apply | pr
  write-paths: src/auth.ts
```

- `patch` writes a `.patch` file under `output-dir`.
- `apply` modifies only authorized files under `write-paths`.
- `pr` creates a branch and **draft** pull request through the GitHub API.
  It requires a token with `contents: write` and `pull-requests: write`.
- `.git/**` and `.github/workflows/**` are never writable.
- Fixes must target an explicitly authorized input file and a valid,
  non-overlapping line range.
- There is no merge operation in the action and no auto-merge behavior.

## Generic CI

The package exposes a `ninetwos-ci` binary and a library API:

```sh
NINETWOS_API_KEY=… ninetwos-ci \
  --model <caller-selected-model> \
  --run-id "$CI_RUN_ID" \
  --job "$CI_JOB_NAME" \
  --repository "$CI_REPOSITORY" \
  --workflow "$CI_WORKFLOW_NAME" \
  --file src/auth.ts \
  --file src/session.ts \
  --output json > ninetwos-result.json
```

Generic CI can mark a context with `--untrusted` (or `CI_UNTRUSTED=true`) and
uses the same explicit `--allow-untrusted-analysis`,
`--allow-untrusted-secrets`, `--allow-untrusted-gate`, `--gate enforce`,
`--fail-on`, `--suggestions`, `--write-mode`, and `--write-path` controls.

Programmatic use:

```ts
import { normalizeConfig, runCi } from '@ninetwos/action';

const config = normalizeConfig(
  {
    workspace: process.cwd(),
    repository: 'owner/repo',
    workflow: 'security.yml',
    runId: process.env.CI_RUN_ID!,
    job: 'security',
    model: process.env.NINETWOS_MODEL!,
    paths: ['src/auth.ts'],
  },
  process.env,
);
const result = await runCi(config, { env: process.env });
```

## Operation identity and duplicate-charge prevention

For one logical operation, the action derives:

```text
repository + workflow + run id + job + authorized content digest
+ model + analysis configuration digest + optional explicit nonce
```

The canonical identity produces both `operation_id` and a valid SDK
`idempotency_key`. GitHub's run attempt is metadata only; a rerun of the same
run/job/content/config/model reuses the key. The SDK canonical request is
persisted as a `PendingOperation` before dispatch, and same-key replay or
`recover()` is used for retries and ambiguous outcomes. Completed server
replays create no new financial or metering rows.

The SDK's local `operation.id` is process-random and is reported separately as
`sdk_operation_id`; the deterministic idempotency key is the cross-process
identity. A rerun with a different logical payload must use a new explicit
nonce or new run identity.

## Budget and settlement semantics

The JSON output deliberately separates:

1. `estimated_max_cost` — computed **before dispatch** from model pricing,
   caller-supplied or byte-proxy input tokens, and dynamic
   `max_completion_tokens`. It is labeled `authoritative: false` and
   `hard_limit: false`.
2. `server_authorized_reservation` — the SDK/API response does not expose the
   reservation amount, so the action reports `not_exposed_by_sdk` instead of
   inventing one.
3. `completion_usage` — server-authoritative token usage returned with the
   completion.
4. `actual_settled_consumption` — a matching server metering record when
   `reconcile-usage` is enabled. Cost derived from server usage × server unit
   price is explicitly marked computed/non-authoritative; the server ledger is
   authoritative.
5. `aggregate_workflow_spending` — a client-observed ledger for operations
   that wrote the same ledger file. It is not complete across isolated jobs or
   runners and is not a spending limit.

`client-max-estimated-cost` is only a pre-dispatch guard for one operation. It
cannot bound concurrent or aggregate spending. Configure server-side
budget/authorization controls for authoritative limits.

## Security boundaries

- Only explicit files under the workspace are read. Paths are lexically and
  realpath-bounded; symlink escapes, directories, binary content, and
  over-limit content are rejected.
- Content is sent as bounded, deterministic message chunks that satisfy the
  final SDK's structural limits (100 messages, 32,768 characters per message).
  Over-capacity input fails before dispatch; it is never silently truncated.
- The action imports no shell/child-process module and never evaluates
  repository content.
- Untrusted contexts do not read an API credential unless
  `allow-untrusted-analysis` and `allow-untrusted-secrets` are both explicit.
- Errors and findings redact the configured API key, GitHub token, bearer
  tokens, and common NineTwo's/GitHub credential shapes.
- Operation state contains the canonical request and may therefore contain
  source text. It is written with mode `0600`, removed after successful
  default runs, and retained only for recovery or when `operation-file` is
  explicit. Protect it accordingly.

See [SECURITY.md](SECURITY.md) and [docs/sdk-integration.md](docs/sdk-integration.md).
## Development

Requires Node.js 22+ (the action runtime is Node 24). The release dependencies
are `@ninetwos-/sdk@0.1.0` and `@ninetwos-/cli@0.1.0`.

```sh
npm install
npm run typecheck
npm test
npm run build
npm run test:built
npm run verify:deps
npm run pack:test
# or: npm run ci
```

For source-level integration work, `npm run setup:local` verifies the qualified
SDK and CLI release commits and installs their locally built tarballs without
writing machine-specific paths into the manifest. It never publishes anything.

### Dependency and license choices

The action is MIT licensed. Runtime dependencies are:

- `@ninetwos-/sdk@0.1.0` (MIT; zero runtime dependencies);
- `@ninetwos-/cli@0.1.0` (MIT; optional OS keychain integration);
- `diff@8.0.4` (BSD-3-Clause) for local unified patch generation.

TypeScript, `tsx`, `esbuild`, and `ajv` are development-only. The verification
script checks direct and transitive licenses, intended versions, the absence of
machine-specific paths, and the standalone action bundle.

## Support and security

- [Documentation](https://docs.ninetwos.com/docs/ci)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)

## License

MIT © NineTwo's. See [LICENSE](LICENSE).
