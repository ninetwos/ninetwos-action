# SDK/CLI integration notes

## Qualified sources

| Component | Repository | Commit | Package |
| --- | --- | --- | --- |
| SDK | `ninetwos/ninetwos-node` | `d4bdf9ddab6a8d1caaa84241bfab9035fa536655` | `@ninetwos-/sdk@0.1.0-pre.0` |
| CLI | `ninetwos/ninetwos-cli` | `6d994ec60bb2eae5c47818b071073f967e43170d` | `@ninetwos-/cli@0.1.0-pre.0` |

Both packages are unpublished. The action's `package.json` declares the
intended release versions, while `scripts/setup-local-deps.mjs` installs
locally built tarballs with `--no-save`. The script verifies the source
commits, copies sources before building if `dist/` is absent, and never writes
machine-specific paths or publishes anything. Local tarball names use the
`ninetwos--` prefix required by the `@ninetwos-` scope: `ninetwos--sdk-*.tgz`
and `ninetwos--cli-*.tgz`.

The CLI commit contains the final Windows-safe npm launcher, CI updates, and
adoption of the qualified SDK's strict-validation/JSON-completed-replay
semantics. Its review/content/error APIs used here are compatible with SDK
`479fb6f`, which is a test-only descendant of the CLI's qualified SDK runtime
pin (`860541c`); the SDK runtime source is unchanged between those commits.

## What the action uses

From `@ninetwos-/sdk`:

- `NinetwosClient` with native-fetch transport, explicit timeouts, safe
  retries, and automatic same-key recovery;
- `models.retrieve()` and `recommendedMaxOutputTokens()` for dynamic model
  capabilities and pricing;
- `chat.completions.operation()` and `Operation.execute()` for non-streaming
  logical operations;
- `operations.restore()`, `Operation.recover()`, and `PendingOperation` for
  durable recovery;
- `canonicalize()` and `payloadDigest()` for deterministic operation and
  content identity;
- `usage.list()` for best-effort metering reconciliation;
- coded SDK error classes and retry classes for exit/error mapping.

From `@ninetwos-/cli`:

- `collectExplicitContent()` for bounded, explicit-only file input with UTF-8
  validation and no directory/glob/stdin discovery;
- `validateBaseUrl()` for API origin policy;
- `EXIT_CODES` for the shared CLI-compatible exit-code contract.

The action does not invoke the CLI's interactive/auth/keychain paths. The
bundled action includes only the required SDK/CLI modules; the optional
`@napi-rs/keyring` import remains external and is never loaded by CI
analysis.

## Final structural-validation semantics

The final SDK validates request structure before any network call. The action
therefore:

- sends `stream: false` explicitly and never coerces a caller string into a
  boolean;
- requires a non-empty caller-selected model and a positive integer output
  limit;
- limits `stop` to four strings and passes through only documented sampling
  fields;
- splits the canonical review payload into ordered user messages with at most
  32,000 payload characters per message, below the SDK's 32,768-character
  per-message limit, and at most 99 content messages plus one system message
  (100 total);
- rejects over-capacity content before dispatch rather than truncating it;
- relies on the SDK's pre-network `InvalidRequestError` for any remaining
  malformed request.

The final error catalog includes `invalid_stream`. The action maps it, along
with the other structural `invalid_*` codes, to input/configuration exit code
12. Retry classification remains SDK-owned: `invalid_stream` is not retried.

## JSON completed replay semantics

The final SDK also handles a same-key streaming request that the server
answers with a stored JSON `chat.completion` (`Content-Type:
application/json`) rather than SSE. It exposes `stream.replayed`,
`stream.replay` metadata, a `completion` event, and `finalCompletion()`
without feeding JSON to the SSE parser or issuing another request.

The action itself deliberately uses non-streaming operations so a complete
review is emitted atomically and no stream is ever blindly restarted. The
test suite exercises the final SDK's JSON replay path directly to ensure the
dependency semantics are preserved. Both paths share the same rule:
completed replay is a successful reuse of the original operation, not a new
dispatch or charge.

## Recovery and error mapping

The action persists `PendingOperation` before dispatch. On an ambiguous
failure it writes recovery state under `output-dir` with mode `0600` and
reports its path. A later run restores the same key and canonical payload and
calls `recover()`; a payload mismatch is an idempotency conflict, not a reason
to generate a new key.

Exit mapping follows the CLI's stable contract:

| Condition | Exit |
| --- | ---: |
| success, advisory findings, safe skip | 0 |
| explicitly qualified blocking gate | 1 |
| usage/configuration/structural input error | 2 or 12 as mapped |
| authentication/permission/not found | 3 / 4 / 5 |
| idempotency/terminal conflict | 6 |
| rate limit / payment required | 7 / 8 |
| timeout / service or connection failure | 9 / 10 |
| unresolved outcome or reconciliation required | 11 |
| local interruption | 130 |

The action never converts model findings into a failure unless the qualified
gate explicitly allows it. Infrastructure and recovery errors remain
operational failures.
