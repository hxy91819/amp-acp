# AGENTS.md

## Commands
- `bun run build` — Bundle TypeScript to `dist/index.js` (single file, Bun target)
- `bun start` or `bun dist/index.js` — Run the ACP adapter
- `bun run lint` — Type-check with `tsc --noEmit`
- `bun test src/` — Run tests with Bun's built-in test runner

## Architecture
This is an ACP (Agent Client Protocol) adapter that bridges Amp Code to ACP-compatible clients like Zed.

- `src/index.ts` — Entry point, redirects console to stderr (stdout reserved for ACP stream)
- `src/run-acp.ts` — Sets up ACP connection using stdin/stdout JSON streams
- `src/server.ts` — `AmpAcpAgent` class: handles sessions and durable context forks through Amp thread references, preserves ACP text/image prompt order, declares native steering, injects concurrent local prompts, and routes local or Orb execution
- `src/cli-prompt.ts` — Formats CLI input, enforces Amp's serialized input limit, and persists original images as durable file references when inline input is too large
- `src/amp-transport.ts` — Executes Amp through the CLI or SDK, sends explicit CLI model and effort flags only at thread creation, injects multimodal CLI steers into the original output iterator, matches text-only echoes through the latest accepted prompt, prioritizes recovery for acknowledged execution failures with bounded cancellable backoff, and manages native thread archival
- `src/retry-diagnostics.ts` — Writes categorized retry decisions and outcomes to stderr and bounded private JSONL logs, excluding raw inputs and error bodies
- `src/state-directory.ts` — Resolves the shared adapter state directory for durable thread mappings, images, and diagnostics
- `src/thread-mapping-store.ts` — Persists durable ACP-session-to-Amp-thread mappings and idle-fork source references for resume and lifecycle operations
- `src/amp-modes.ts` — Builds session mode selectors from local plugin metadata, available CLI models with Top Models and reasoning efforts, or the saved remote Dial
- `src/amp-model-cache.ts` — Shares CLI model snapshots and retry timestamps across sessions for the same account and workspace
- `src/amp-remote-dial.ts` — Reads Amp's internal `getUserInfo` Dial using CLI credentials; owns authentication refresh, validation, and a credential-scoped 5-minute disk cache shared across sessions/processes
- `src/to-acp.ts` — Converts Amp stream events to ACP `sessionUpdate` notifications
- `src/mcp-config.ts` — Converts ACP MCP server configs to Amp SDK format
- `src/utils.ts` — Node-to-Web stream converters

## Code Style
- TypeScript with ES modules (`"type": "module"` in package.json), use `.js` extension in imports
- Strict mode enabled; avoid `any` and type assertions unless necessary
- Use `console.error` for logging (stdout is for ACP protocol only)
- Error handling: throw `RequestError` from `@agentclientprotocol/sdk` for protocol errors
- Naming: camelCase for variables/functions, PascalCase for classes/interfaces

## Update Protocol

Canonical documentation:

- `README.md` — Installation, configuration, and user-facing capabilities
- `AGENTS.md` — Architecture, development commands, and repository conventions
- `docs/mcp-passthrough.md` — MCP configuration behavior and troubleshooting
- `docs/npm-oidc-trusted-publishing.md` — npm publishing and release authentication

| Change type | README | Architecture list | Specialized docs |
|---|---:|---:|---:|
| User-facing capability | Yes | Maybe | Maybe |
| Architecture or state change | Yes | Yes | Maybe |
| MCP behavior | Yes | Maybe | `docs/mcp-passthrough.md` |
| Release or publishing | Maybe | No | `docs/npm-oidc-trusted-publishing.md` |
| Rename or removal | Yes | Yes | Affected docs |

## Upstream pull requests

The owner has granted standing approval to open and update pull requests against `tao12345666333/amp-acp`. For each upstream-ready change, check for an existing fix or PR, then submit the reviewed and tested change directly without asking again. This project-specific approval overrides the per-PR confirmation step in `$open-source-fork-maintenance`.

Use a focused branch based on the upstream target branch, push it to `origin`, and open the PR from the personal fork. Keep aggregate history, local configuration and fork-only changes out of the PR. Record the PR link in the local feature registry and report its CI status. Separate issue, comment, merge and deployment permissions remain unchanged.

<!-- open-source-fork-maintenance:start -->
## Local aggregate fork maintenance

This checkout is maintained as a non-maintainer fork. Its root workspace is the `local/aggregate` integration branch. It is based on the configured upstream ref and is the only checkout used for local integration, packaging, and experience. After verification, publish it to the personal fork as a reusable source snapshot; never use it for an upstream pull request.

Every product change starts on an independent `feature/*` or `fix/*` branch and worktree. That worktree owns implementation, tests, commits, `$autoreview` closeout, and fork publication. Invoke `$autoreview` there after development is complete; the branch is verified for aggregation only after that review reports no accepted/actionable findings. The aggregate receives only verified commits through `git cherry-pick -x`; repair aggregate conflicts in the source worktree and reintroduce a new source commit instead of creating product-only aggregate fixes.

Commit and push every completed, verified change, including documentation and configuration, to the personal fork with normal non-forced pushes; publish the affected source branches and the completed `local/aggregate`. Prepare the verified, committed, and pushed result before requesting deployment confirmation. Once the user confirms deployment for that scope, deploy directly to the current environment and verify that it takes effect; reuse existing confirmation without asking again.

`config/local-aggregate-features.json` is the authoritative registry for each included branch's last packaged source commit, aggregate commit, and upstream feedback issue. Keep this overview synchronized with that registry. Every local `feature/*` and `fix/*` worktree is a default aggregation candidate once it is committed, verified, and registered.

| Branch | Source commit | Aggregate commit | Upstream feedback |
| --- | --- | --- | --- |
| `fix/amp-steer-v0.10` | `9344f5be` | `55232e89` | [#61](https://github.com/tao12345666333/amp-acp/issues/61) |
| `fix/amp-persistent-steer-v0.10` | `c47d2c7d` | `03c4f12c` | [#61](https://github.com/tao12345666333/amp-acp/issues/61) |
| `fix/amp-plugin-mode-discovery-v0.10` | `62dbb523` | `4e33ce75` | Internal; no upstream ticket |
| `feature/amp-remote-dial` | `c7dfbae0` | `f14f87c4` | Internal; no upstream ticket |
| `fix/amp-image-input` | `91408771` | `f0c22cbd` | Internal; no upstream ticket |
| `fix/amp-native-steering` | `44ff7391` | `12998b4f` | Internal; no upstream ticket |
| `fix/amp-large-image-input` | `0fbc2f2d` | `b13ea0a4` | Internal; no upstream ticket |
| `feature/amp-context-fork` | `27cc79ff` | `1887a509` | Internal; no upstream ticket |
| `fix/amp-provider-error-retry` | `7814a38a` | `c7b57cf4` | Internal; no upstream ticket |
| `fix/amp-overload-retry-logs` | `7cf2e2db` | `075a26dc` | Internal; no upstream ticket |
| `fix/zod-4-security` | `764c87bb` | `9a88e34a` | Internal; no upstream ticket |
| `fix/amp-cli-models` | `9d5e653f` | `05ca9eec` | Internal; no upstream ticket |
| `fix/amp-model-refresh` | `892896ce` | `dd985782` | [PR #124](https://github.com/tao12345666333/amp-acp/pull/124) |
| `fix/amp-model-selection` | `fe4bbaad` | `ffb25937` | Adapted [#106](https://github.com/tao12345666333/amp-acp/pull/106) and [#113](https://github.com/tao12345666333/amp-acp/pull/113) |

Use `$open-source-fork-maintenance` before upstream synchronization, aggregate rebuilding, or local packaging. It checks new worktrees, source commit changes, upstream changes, and upstream feedback before asking for a rebase or packaging decision. When a stable-release tag pattern is configured, rebase affected source branches onto the latest matching tag and rebuild from that tag. Unreleased commits on the upstream ref after that tag are debt unless the user chooses them. When the user explicitly declines a rebase, incremental packaging on the existing local baseline remains allowed, but the registry must retain the previous upstream baseline and the result must report the outstanding upstream debt.
<!-- open-source-fork-maintenance:end -->
