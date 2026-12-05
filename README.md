# NINETWOS GitHub Action and generic CI

Advisory-by-default security analysis for GitHub Actions and other CI systems,
built on the unpublished pre-release `@ninetwos-/sdk` and `@ninetwos-/cli`.

- **No default model and no hardcoded model token limits.** Callers select the
  model; the output limit comes from the model's dynamic capability projection
  unless explicitly supplied.
- **Advisory unless explicitly gated.** Model findings never fail a job or
  become a release-blocking verdict unless `gate: enforce` and a `fail-on`
  severity are both configured. Untrusted pull request/fork/Dependabot
  contexts require a separate gate opt-in.
- **Structured output.** Writes a findings JSON document and a SARIF 2.1.0
  file. SARIF is validated against the official OASIS schema in tests.
- **Safe operation identity.** Deterministic idempotency keys are derived from
  repository, workflow, run/job identity, authorized content digest, model,
  and analysis configuration. Reruns reuse the key; an explicit nonce requests
  a new operation.
- **Recovery, not blind retry.** Uses the SDK operation/recovery layer,
  same-key replay, and request status. No streaming restart, no new key after
  an ambiguous dispatch.
- **Untrusted-context protections.** No implicit repository discovery, no
  shell execution, no writes for untrusted contexts, explicit bounded input
  paths, separate secret-use opt-ins, and redacted output.
- **Opt-in code changes only.** Suggested fixes are data by default. `patch`,
  `apply`, and `pr` modes are separately enabled, path-bounded, and never
  auto-merge.
- **Honest cost reporting.** Distinguishes a client-side estimated maximum,
  the server-authorized reservation (not exposed by the SDK), actual settled
  consumption from metering records, and client-observed workflow aggregates.
  None of the estimates or client guards is an authoritative/hard spending
  limit.

## GitHub Action

```yaml
permissions:
  contents: read

steps:
  - uses: actions/checkout@v4
  - uses: ninetwos/ninetwos-action@<commit-sha>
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

The action does not scan directories or expand globs. `paths` must name
individual workspace-relative files. It never checks out or executes code from
a pull request. For `pull_request` from forks, `pull_request_target`, and
Dependabot, the default is a successful skip with no secret read and no
network dispatch.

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
  tokens, and common NINETWOS/GitHub credential shapes.
- Operation state contains the canonical request and may therefore contain
  source text. It is written with mode `0600`, removed after successful
  default runs, and retained only for recovery or when `operation-file` is
  explicit. Protect it accordingly.

See [SECURITY.md](SECURITY.md) and [docs/sdk-integration.md](docs/sdk-integration.md).

## Development

Requires Node.js 22+ (the action runtime is Node 24). The SDK and CLI are
unpublished; build/pack them separately from the qualified commits, then
install them without saving machine-specific paths:

```sh
git clone https://github.com/ninetwos/ninetwos-node.git
git -C ninetwos-node checkout d4bdf9ddab6a8d1caaa84241bfab9035fa536655
git clone https://github.com/ninetwos/ninetwos-cli.git
git -C ninetwos-cli checkout 6d994ec60bb2eae5c47818b071073f967e43170d

NINETWOS_SDK_DIR="$PWD/ninetwos-node" \
NINETWOS_CLI_DIR="$PWD/ninetwos-cli" \
  npm run setup:local

npm run typecheck
npm test
npm run build
npm run test:built
npm run verify:deps
npm run pack:test
# or: npm run ci
```

The CLI pin includes its strict-validation and JSON completed-replay handling.
The SDK pin is a test-only, runtime-compatible descendant of the CLI's
qualified SDK runtime pin. `setup:local` verifies both commits before building.

`setup:local` copies sources to temporary build directories when a `dist/`
artifact is not present. It never modifies the source checkouts, never
publishes, and never writes local tarball paths into `package.json`.
`package.json` retains the intended release dependency versions. The locally
built tarballs are named `ninetwos--sdk-0.1.0-pre.0.tgz` and
`ninetwos--cli-0.1.0-pre.0.tgz`.

### Dependency and license choices

This package is MIT licensed. Runtime dependencies are intentionally limited
to:

- `@ninetwos-/sdk@0.1.0-pre.0` (MIT; zero runtime dependencies);
- `@ninetwos-/cli@0.1.0-pre.0` (MIT; optional OS keychain integration);
- `diff@8.0.4` (BSD-3-Clause) for local unified patch generation.

TypeScript, `tsx`, `esbuild`, and `ajv` are development-only. The optional
CLI keychain package is MIT; its platform binaries retain upstream notices
(including the Linux libdbus dual license documented by the CLI). The
verification script checks direct and transitive installed licenses, intended
versions, the absence of machine-specific paths, and the standalone action
bundle.

The SDK and CLI tarballs are for local development/testing only. Nothing in
this repository publishes npm packages, GitHub releases, or Marketplace
listings.

## License

MIT. See [LICENSE](LICENSE).
