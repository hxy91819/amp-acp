# ACP adapter for Amp

[![CI](https://github.com/tao12345666333/amp-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/tao12345666333/amp-acp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/amp-acp)](https://www.npmjs.com/package/amp-acp)

![Screenshot](img/screenshot.png)

Use [Amp](https://ampcode.com) from [ACP](https://agentclientprotocol.com/)-compatible clients such as [Zed](https://zed.dev) or [Toad](https://github.com/batrachianai/toad).

## Prerequisites

amp-acp uses the Amp CLI as its default execution runtime. Install the [latest Amp CLI](https://ampcode.com/manual#get-started), sign in, and verify it is available before installing the adapter:

```bash
amp login
amp --version
```

If your editor does not inherit your shell `PATH`, set `AMP_CLI_PATH` to the absolute path printed by `command -v amp` (macOS/Linux) or `where amp` (Windows).

## Installation

### Option 1: Zed ACP Registry (Recommended)

Install Amp directly from Zed's ACP Registry:

1. In Zed, open the **Agent Panel**
2. Click **+**, then select **+ Add More Agents**
3. Search for **Amp** and install it

Zed will automatically download the correct binary for your platform.

### Option 2: Pre-built Binary

Download the adapter binary from the [GitHub Releases](https://github.com/tao12345666333/amp-acp/releases) page. The adapter itself has no JavaScript runtime dependency, but the Amp CLI described above is required for agent execution.

| Platform | Architecture | Binary |
|----------|-------------|--------|
| Linux | x64 | `amp-acp-linux-x64` |
| Linux | arm64 | `amp-acp-linux-arm64` |
| macOS | x64 (Intel) | `amp-acp-darwin-x64` |
| macOS | arm64 (Apple Silicon) | `amp-acp-darwin-arm64` |
| Windows | x64 | `amp-acp-windows-x64.exe` |

Download the binary for your platform, make it executable (`chmod +x` on Linux/macOS), and add to your Zed `settings.json` (open with `cmd+,` or `ctrl+,`):

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "/path/to/amp-acp-darwin-arm64",
      "env": {
        "AMP_CLI_PATH": "/absolute/path/to/amp"
      }
    }
  }
}
```

### Option 3: npx

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"],
      "env": {
        "AMP_CLI_PATH": "/absolute/path/to/amp"
      }
    }
  }
}
```

Requires Node.js 18+.

## Authentication

Run `amp login` before starting amp-acp. The adapter and CLI share the same Amp credentials. For headless environments, `AMP_API_KEY` is also supported. `amp-acp --setup` remains available as an interactive API-key setup fallback.

![Auth Process](img/auth-process.png)

## Features

- **Streaming responses** — Amp messages, tool calls, and thinking are streamed in real-time via ACP
- **Image support** — Sends ACP JPEG, PNG, GIF, and WebP images to the local Amp CLI, including image-only messages, resumed sessions, and steering. Handles image content blocks from Amp (base64 and URL).
- **MCP passthrough** — MCP servers configured in Zed are automatically passed through to Amp
- **Session configuration** — Choose local or Orb execution, configure permissions (*Default* or *Bypass*), and select discovered built-in or plugin-defined Amp agent modes via ACP config options
- **`/init` command** — Type `/init` to generate an `AGENTS.md` file for your project
- **Conversation continuity** — Thread context is preserved across multiple prompts within a session
- **Context forks** — `session/fork` creates an independent session that references the original Amp thread on its first prompt; idle forks survive adapter restarts
- **Session resume** — `session/load` reattaches to the underlying Amp thread after amp-acp restarts, so ACP clients can reopen earlier sessions
- **Native thread lifecycle** — ACP clients can persist Amp's durable thread ID and archive or unarchive that exact thread
- **Native steering** — Local CLI sessions accept additional ACP prompts during an active turn and send them directly to Amp as steer instructions; BB records these messages as **Steer**

### Forking in bb

Amp has retired its native fork command. This adapter implements ACP `session/fork` by creating a new session and prepending a reference to the source Amp thread to its first prompt. Amp reads relevant context from that thread; this does not copy the complete model history or freeze a historical checkpoint. The reference is read at prompt time, so later source updates may be visible. Images and the original prompt order are preserved.

A fork inherits the source permission mode, Amp mode, and execution environment, and uses the client's requested working directory and MCP servers. Its Amp thread is created only when the first prompt runs. Idle forks can be loaded or resumed after an adapter restart, and never fall back to `AMP_ACP_CONTINUE_LATEST`. Forking an idle fork retains its original source reference. A normal source session must have created its Amp thread before it can be forked. Native metadata and archival always refer to the fork's own thread, never its source.

In bb versions with automatic ACP fork discovery, the existing amp-acp custom agent entry needs no extra fork configuration. bb detects the adapter's `session/fork` capability on connected hosts and enables the UI fork action and `bb thread fork <thread-id>`. If an adapter was upgraded without changing its launch, reload the ACP providers plugin to refresh discovery. An explicit `"fork": "none"` keeps forks disabled. bb verifies the launched adapter again when executing a fork; ACP forks currently support the conversation tip only.

### Native Amp thread lifecycle extension

Amp's streamed `session_id` is a durable `T-...` thread ID, distinct from amp-acp's `S-...` ACP session ID. amp-acp persists that exact mapping under `$XDG_STATE_HOME/amp-acp/sessions` (or `$AMP_ACP_STATE_DIR/sessions`) so `session/resume`, `session/load`, and native archival remain safe after adapter restarts. It never reconstructs the relationship from a working directory, title, timestamp, or thread listing.

Mappings are small JSON records written atomically to an owner-only state directory (`0700`) with owner-only files (`0600`). They contain the ACP session ID, Amp thread ID, and the session's permission mode, Amp mode, execution environment, and working directory; context forks also retain their source thread ID — never prompts, responses, or credentials.

Compatible ACP clients can detect protocol revision 1 at `agentCapabilities._meta["amp-acp/thread-lifecycle"]` and use these custom methods:

- `amp-acp/session/native-metadata` with `{ "sessionId": "S-..." }` returns `{ "version": 1, "sessionId": "S-...", "ampThreadId": "T-..." | null }`.
- `amp-acp/thread/set-archived` with `{ "sessionId": "S-...", "threadId": "T-...", "archived": true | false }` validates both IDs against the persisted mapping, then invokes `amp threads archive <thread-id>` or `amp threads archive --unarchive <thread-id>` directly without a shell.

Archival is separate from ACP session close. Missing or mismatched mappings fail safely instead of selecting another Amp thread.

Existing ACP clients remain compatible and can ignore the extension metadata. Sessions created before 0.10.0 have no durable mapping, so they cannot be resumed or archived through this extension; starting a new session and completing its first prompt creates the mapping. Inferring a mapping from Amp's latest thread is deliberately forbidden because another CLI, editor, or concurrent session may have created a newer thread. The separate `AMP_ACP_CONTINUE_LATEST=1` option below remains an explicit request to continue the latest thread for a new session, not a lifecycle recovery mechanism.

### Orb execution

Select **Orb** under **Execution Environment** in the ACP session configuration to run the Amp thread in a remote Amp Orb. Orb sessions always use the `@ampcode/sdk` transport, even when local execution uses the default CLI transport.

By default, Amp infers the project from the Git remotes of the directory supplied by the ACP client. Set `AMP_ACP_ORB_PROJECT` to an Amp project reference (`namespace/name`, `owner/repo`, or a repository URL) to override that inference.

Permissions, MCP servers, skills, and enabled tools supplied by the local client do not apply inside an Orb. Configure them on the Amp project instead. Authentication must have access to Amp Orbs and to the selected project.

A gated live end-to-end test exercises this path against a real Amp account: `AMP_ACP_ORB_LIVE_E2E=1 bun run test:e2e:orb`. It creates a session in this repository, switches the execution environment to Orb, and runs one `low`-mode turn. It consumes Amp credits and requires orb access to the project inferred from the git remote.

### Continuing the latest thread on session start

When the environment variable `AMP_ACP_CONTINUE_LATEST=1` is set, the first prompt in a fresh ACP session will continue the most recent Amp thread on this installation (equivalent to `amp threads continue`) instead of starting a new one. Useful when the ACP session follows on from prior `amp` CLI activity (for example, a one-shot `amp -x` invocation) and you want the chat to inherit that context. Off by default.

### Resuming sessions

amp-acp advertises the ACP `loadSession` capability. Once a prompt has started an Amp thread, the ACP session ID is mapped to that thread in the durable session store described above (`$XDG_STATE_HOME/amp-acp/sessions`, one file per session; respects `%LOCALAPPDATA%\amp-acp` on Windows and can be overridden with `AMP_ACP_STATE_DIR`). The store also records the session's permission mode, Amp mode, and execution environment, so when a client calls `session/load`, amp-acp restores those settings and continues the same thread (equivalent to `amp threads continue <id>`), even across amp-acp process restarts.

During `session/load`, prior messages are replayed to the client as `session/update` notifications (user/agent messages, thinking, and tool calls) using `amp threads export`, so the client can rebuild the transcript. Replay is best-effort: if the export fails, the session still loads and the thread still continues with full server-side context.

### Amp execution transport

By default, amp-acp executes the installed Amp CLI directly through its streaming JSON interface. Set `AMP_ACP_TRANSPORT=sdk` to use `@ampcode/sdk` as a compatibility fallback; both transports pass the selected built-in or plugin-defined Amp mode through to Amp.

Image input requires the local CLI transport and an Amp CLI version that supports [streaming image input](https://ampcode.com/docs/cli/streaming-json). Images are sent as base64 content blocks with their MIME types and position relative to the text preserved. If the serialized CLI input exceeds Amp's 1 MiB limit, the adapter saves the original image bytes as files and replaces each image block with its absolute path and instructions to inspect it using `view_media` or another image-viewing tool. The files remain in the adapter's state directory under `images` so resumed threads can still open them; no resizing or recompression is applied. This also works during steering. Text that still exceeds the limit is rejected before execution starts. CLI execution errors are reported even when Amp exits successfully before echoing the input.

The pinned SDK accepts text only, so SDK transport advertises no image-input capability; SDK and Orb sessions reject image blocks with an ACP invalid-parameters error instead of dropping them. Unsupported image MIME types are also rejected before execution starts.

### Automatic recovery

Local CLI sessions prioritize recovery for model-reported errors and execution failures after input acknowledgement, including `server_is_overloaded`, WebSocket disconnects, unknown provider errors, authentication/subscription errors, and premature process exits. Error categories label diagnostics; they do not restrict which acknowledged execution errors can retry. The default is **up to 50 retries within a maximum 1-hour recovery window**, waiting **30, 60, 120, then 240 seconds**, followed by **5-minute intervals**. The window starts at the first execution failure, caps backoff and waiting for fresh assistant output on recovery attempts, and clips the last wait to the remaining time. A recovery process that produces no fresh assistant output before the deadline is terminated; no further attempt starts after the window expires. Once fresh assistant/tool-call progress resumes, normal long-running work can finish beyond the recovery window. Set `AMP_ACP_MAX_RETRIES=0` to disable recovery or set another non-negative integer to change the retry count. Set `AMP_ACP_RETRY_WINDOW_SECONDS` to shorten the recovery window (greater than 0, up to 3600 seconds). Both the retry count and the recovery window must allow another attempt.

Recovery starts a fresh CLI process on the same Amp thread and sends a short continuation instruction. It preserves the existing conversation and completed tool results instead of resending the original text or images. This is model-driven continuation, not an exactly-once guarantee for external actions: the model is instructed to check completed work before proceeding. Retry progress appears as an ACP thought update. Cancelling the turn or closing the adapter stops pending recovery.

Only failures after the latest submitted input has been echoed, with a known Amp thread ID, qualify for recovery. Local input validation, unknown delivery, unacknowledged steers, and process exits before input acknowledgement fail immediately. Model-reported authentication, subscription, or parameter failures are retried within the same limits; their original error is reported if recovery runs out. While reconnecting, native steering returns the client's normal `already in flight` fallback signal; the client can cancel and submit a replacement. SDK and Orb execution report failures but do not use this CLI recovery policy. Exhausted and non-retryable failures reject the ACP request with the original error rather than appearing as a successful assistant answer.

Structured `[amp-retry]` diagnostics go to stderr and to the adapter state directory under `logs/retry-<BB_THREAD_ID>.jsonl` (or `retry-<pid>.jsonl` outside BB). The state directory follows `AMP_ACP_STATE_DIR`, then `$XDG_STATE_HOME/amp-acp`, defaulting to `~/.local/state/amp-acp`. Each log rotates at 1 MiB with one `.1` backup, using owner-only directory/file permissions. Entries identify the execution, ACP/Amp thread, timestamp, error category and fingerprint, input acknowledgement, retry decision, next retry time, elapsed time, resumption of assistant progress, and final completion/cancellation/stop reason. These diagnostics exclude prompts, tool inputs, raw error bodies, credentials, and environment dumps. File-write failures leave stderr logging available and do not fail execution.

### Plugin-defined modes

For every new ACP session, amp-acp reads Amp's documented `// @amp-agent-mode {"key":"…","label":"…"}` metadata from valid project and system plugin entry files. A single-file plugin must be directly inside its plugin directory; a directory plugin contributes only `index.ts` or, when that is absent, `index.js`. Plugin sources are applied as Amp does: project, system, personal, then workspace, so a higher-precedence plugin entirely replaces a same-named lower-precedence plugin before its metadata is read. No plugin is imported or evaluated merely to build the selector.

Amp has no public non-executing command that proves which Personal or Workspace plugins are active. Configure checked-out active plugin locations with `AMP_ACP_PERSONAL_PLUGIN_PATHS` and `AMP_ACP_WORKSPACE_PLUGIN_PATHS` (platform path-delimited). A downloaded global-plugin cache is deliberately ignored unless its active cache root is explicitly selected with `AMP_ACP_GLOBAL_PLUGIN_CACHE_DIR`; amp-acp then uses only the newest cached revision for each plugin. This configuration boundary prevents old, other-account, or disabled cache entries from being advertised as current modes.

Set `AMP_ACP_TRUST_PLUGIN_DISCOVERY=1` only when every project, personal, and workspace plugin that Amp will load is trusted to opt into `amp plugins list`; that command loads plugin code and adds runtime-only keys whose labels are unavailable from its output. Successful discovery is briefly cached per working directory; failures appear in the Amp Mode option description, expose only safely discovered modes, and retry with the next session.

The selector value is the plugin mode's stable key, which amp-acp passes to Amp as `--mode <key>`. A plugin label is UI metadata and a plugin's underlying `provider/model` ID belongs to its agent definition; amp-acp does not infer either from a key or change model routing itself. Unknown plugin modes are rejected. Amp fixes the mode when the first prompt starts, so choose it before sending that prompt.

### Selecting installed CLI models

Set `AMP_ACP_MODE_SOURCE=models` to include available entries from `amp models --json`. The selector puts your Top Models first in Amp order and marks them with ★. The four built-in modes remain available and `medium` stays the default. If no `AMP_ACP_MODE_KEYS` filter is set, you can select or restore an explicit `provider/name` even when discovery is unavailable. Amp validates the model when it creates the thread.

Local CLI sessions send `--model` and any selected `--effort` only on thread creation. The reasoning selector follows the model's supported efforts. Auto uses Amp's default. Continuing a thread preserves the original model and effort. Built-in modes, plugin modes and SDK execution keep using the mode channel. SDK and Orb sessions do not expose a separate effort selector.

New sessions share a successful catalog for 60 seconds across adapter processes for the same account, server, CLI and working directory. If discovery fails, the adapter keeps the last successful models for up to 24 hours from their original fetch and waits 30 seconds before retrying on the next session. Local modes remain available on a cold start. The private cache under `$XDG_CACHE_HOME/amp-acp/models` (default `~/.cache/amp-acp/models`) is best effort and requires an identifiable active account or `AMP_API_KEY`. `AMP_ACP_MODE_KEYS` can filter the combined list.

### Following your remote Dial

Set `AMP_ACP_MODE_SOURCE=remote` to use the Dial saved in your Amp account:

```sh
AMP_ACP_MODE_SOURCE=remote amp-acp
```

Remote discovery reads the effective ordered `dialModes` from Amp's authenticated `getUserInfo` endpoint, the same data used by the Amp CLI. This takes precedence over `AMP_ACP_MODE_KEYS`. The list is cached on disk for **5 minutes** by default and shared across projects, ACP sessions, and adapter processes. New or resumed sessions reuse a fresh entry; the next session after expiry refreshes it. No polling or per-prompt lookup is needed. Existing sessions keep their selected mode; a resumed session whose saved mode has left the current cached Dial is rejected rather than switched to another mode.

Set `AMP_ACP_DIAL_CACHE_TTL_SECONDS` to change the lifetime (for example, `3600` for one hour). Set it to `0` to fetch on every new or resumed session and update the shared cache, then remove the override to restore normal caching. To immediately pick up a saved Dial change without changing configuration, delete the adapter's `remote-dial` cache directory and create a new session. A client's cached model picker may also need a refresh.

Cache files live in `$XDG_CACHE_HOME/amp-acp/remote-dial` (default `~/.cache/amp-acp/remote-dial`). Entries are isolated by service URL and a hash of the login credential; changing credentials causes a fresh lookup. Only mode keys and cache timestamps are stored, never credentials or the full account response. Writes are atomic with owner-only file permissions. Concurrent misses in one adapter process share a request; separately started processes can each fetch on a simultaneous cold miss. Missing, damaged, or inaccessible cache files trigger a fresh lookup; an unwritable cache does not prevent a successful session.

Only remote Dial keys are advertised. Local plugin metadata supplies labels when available; newly saved remote modes remain selectable even before their plugins reach the local cache. The selected key is passed unchanged to Amp, which loads the agent and applies its server-side model routing, model tuning, tools, and billing. amp-acp does not replace your remote configuration with built-in model choices.

Authentication uses `AMP_API_KEY` when set, otherwise the credentials written by `amp login` in `$XDG_DATA_HOME/amp/secrets.json` (default `~/.local/share/amp/secrets.json`). Expired stored credentials are refreshed through `amp usage`, without running inference or project plugins. For a custom Amp service, set `AMP_URL` consistently for the adapter and CLI. Discovery uses that variable, not a URL override in an Amp settings file.

When a fresh lookup is needed, missing saved Dial settings, authentication errors, timeouts, and invalid responses fail session creation explicitly. Failed requests are not cached, and expired entries are not used as a fallback. A still-fresh entry remains usable while offline. Remote discovery never falls back to the built-in mode list or a manually configured local snapshot. Resetting your remote Dial to Amp's standard default may remove the saved list; select local discovery if you want the default catalog instead.

This integration uses Amp's internal `POST /api/internal?getUserInfo` API, verified with CLI `0.0.1790064360-g301b53`. It is not a public API stability contract and may need updates when Amp changes. The dependency is isolated in `src/amp-remote-dial.ts`; response bodies and credentials are never included in discovery diagnostics.

### Configuring a local Dial snapshot

Local discovery remains the default (`AMP_ACP_MODE_SOURCE=local`). Amp's mode catalog is broader than its Dial. To expose only an ordered local subset in an ACP client, set `AMP_ACP_MODE_KEYS` to a comma-separated list of stable mode keys, for example:

```sh
AMP_ACP_MODE_KEYS=low,medium,high,reviewer
```

The adapter preserves this order and only exposes entries that its normal static discovery has verified for the session. It keeps its established `medium` default when that key remains visible, and otherwise defaults to the first configured visible key. A missing configured key is reported in the option diagnostic and remains hidden; if none of the configured keys is available, session creation fails clearly instead of falling back to another mode. The selected key is still passed to Amp unchanged, so Amp remains responsible for model routing and billing.

Update `AMP_ACP_MODE_KEYS` and restart the adapter to change this explicit local snapshot, or use remote discovery above to follow your saved account Dial automatically. Existing sessions retain their selected mode.

Native steering uses the CLI transport because Amp exposes the steer marker through `--stream-json-input`. The adapter declares `_meta.midTurnSteering: true` in its ACP initialize response when the transport supports direct injection. BB then submits another `session/prompt` during the active turn, and the adapter writes `{"steer":true}` to the same Amp process. The original prompt keeps ownership of the output stream and completes after the latest accepted instruction is processed. BB records this delivery as **Steer** without first sending `session/cancel`. If an earlier input with the same text has not been echoed yet (including image-only inputs, whose images Amp omits from echoes), the adapter rejects concurrent injection with `already in flight` so BB can cancel and resend safely. These ambiguous deliveries retain the **Interrupted and sent** label. BB disables native injection for the remainder of that connection after this rejection; reconnecting negotiates it again.

`AMP_ACP_CANCEL_MODE=steer` remains available for clients that use cancellation followed by a replacement prompt: it keeps the input stream alive and marks the replacement as a steer. Without that setting, cancellation terminates Amp as required by the standard ACP stop behavior. Closing the ACP connection always terminates its CLI processes. CLI mode and permission options must be selected before the first prompt; start a new ACP session to change them afterward. SDK and Orb execution do not support native mid-turn injection; overlapping prompts return an ACP invalid-parameters error containing `already in flight`, which allows BB to use its interrupt fallback.

## MCP Configuration Passthrough

MCP servers configured in Zed's `context_servers` are automatically forwarded to Amp. This is compatible with how other ACP agents like [Claude Code](https://github.com/zed-industries/claude-code-acp) and [Codex](https://github.com/zed-industries/codex-acp) handle MCP servers.

### Supported MCP Server Types

| Type | Description | Example |
|------|-------------|---------|
| **stdio** | Local command-line MCP servers | `@playwright/mcp`, `@modelcontextprotocol/server-filesystem` |
| **HTTP** | Remote HTTP MCP servers | `https://mcp.exa.ai/mcp` |
| **SSE** | Remote Server-Sent Events MCP servers | `https://mcp.monday.com/sse` |

### Example: Using Exa Search with Amp

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"]
    }
  },
  "context_servers": {
    "exa": {
      "url": "https://mcp.exa.ai/mcp"
    }
  }
}
```

### Example: Multiple MCP Servers

```json
{
  "agent_servers": {
    "Amp": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "amp-acp"]
    }
  },
  "context_servers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--headless"]
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "your-token"
      }
    }
  }
}
```

For more details, see [docs/mcp-passthrough.md](docs/mcp-passthrough.md).

## Development

```bash
bun install
bun run build        # Bundle to dist/index.js
bun run lint         # Type-check with tsc
bun test src/        # Run unit tests
bun run test:binary  # Run binary integration and ACP client E2E tests
bun run test:all     # Run all tests
```

The regular suite uses a deterministic fake CLI and is safe for CI. Maintainers can additionally verify the complete path against their installed, authenticated Amp CLI:

```bash
AMP_ACP_LIVE_E2E=1 AMP_ACP_REAL_CLI_PATH="$(command -v amp)" bun run test:e2e:real
```

This opt-in test is never enabled by CI. It creates a temporary workspace, runs two short prompts in `low` mode, verifies streaming and same-thread continuation through the official ACP client SDK, and consumes a small amount of Amp usage.

## Troubleshooting

**Adapter doesn't start**: Make sure you have Node.js 18+ (for `npx`) or use a pre-built binary / Zed extension instead.

**Connection issues**: Restart Zed and try again. The adapter creates a fresh connection each time.

**Amp CLI not found**: Run `amp --version` in a terminal. If it works there but not in your editor, set `AMP_CLI_PATH` to the absolute CLI path in the agent server environment.

**Tool execution problems**: Check Zed's output panel for detailed errors from the Amp CLI.

**MCP server not connecting**: Ensure the MCP server command is correct and any required environment variables are set. Check Zed's logs for connection errors.

## License

[Apache-2.0](https://opensource.org/licenses/Apache-2.0)
