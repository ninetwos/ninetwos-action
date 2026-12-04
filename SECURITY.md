# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately to the repository owners
through GitHub's private vulnerability reporting or the organization's
established security contact. Do not include live API keys, customer source,
or operation-state files in a public issue.

## Threat model and controls

### Untrusted pull requests, forks, and Dependabot

Pull request content is untrusted data. The action does not execute repository
code, install workspace dependencies, invoke a shell, use `pull_request_target`
to run PR code, or check out PR content into a privileged context.

By default, these contexts are skipped before an API key is read or a network
request is made. Analysis requires `allow-untrusted-analysis`; reading an API
credential additionally requires `allow-untrusted-secrets`. A qualified gate
requires `allow-untrusted-gate` and is never implied. Write/PR modes are
refused outright for untrusted contexts.

Workflow authors should still use least privilege:

```yaml
permissions:
  contents: read
```

Only grant `contents: write` and `pull-requests: write` to a separate trusted
job that explicitly uses `write-mode: pr`. Do not expose repository secrets to
untrusted code or run privileged follow-up steps against untrusted artifacts.

### Explicit input and path bounds

There is no implicit directory scan, glob expansion, git inspection, or
"review the whole repository" mode. Every input path must be explicit and
resolve inside the workspace (including after symlink resolution). Reads are
bounded per file and in aggregate. Binary/NUL content, directories, and
over-limit input are rejected rather than truncated.

Suggested fixes must name an authorized input file. Write modes require
`write-paths`; `.git/**` and `.github/workflows/**` are denied. Writes use
symlink-safe workspace paths, and PR mode rechecks the same bounds before
creating blobs.

### Secrets and artifacts

The action reads the API key from the environment (or the `api-key` input),
passes it only to the SDK, and never includes it in operation identity,
findings, SARIF, summaries, or errors. The GitHub token is read only for
`write-mode: pr`. Known secrets and common credential shapes are redacted as
a backstop.

Operation state is a sensitive recovery artifact because it contains the
canonical request, including source text. It is created with mode `0600`,
removed after successful default runs, and retained only when needed for
recovery or explicitly requested. Do not upload it to public artifacts.

### Idempotency and recovery

The action never generates a fresh key after an ambiguous dispatch. It uses
the SDK's canonical payload digest, `PendingOperation` state, request status,
and same-key replay. A completed replay creates no new charge. The action's
non-streaming request avoids stream restart ambiguity; the integration tests
also cover the final SDK's JSON completed-replay behavior for streaming
callers.

### Budget limits

Client estimates and client budget guards are not authoritative controls.
They cannot reserve funds or bound concurrent/aggregate usage. The action
never claims a hard ceiling. Use server-side project/key authorization and
budgets for enforceable limits, and reconcile with the server metering/usage
API for actual consumption.

## Supported versions

Only the current pre-release source is supported during DE-06. Security fixes
will be applied to the qualified SDK/CLI pins and the action branch before any
release process is considered.
