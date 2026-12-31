# agent-memory

[![CI](https://github.com/plaah/agent-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/plaah/agent-memory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@plaah/agent-memory)](https://www.npmjs.com/package/@plaah/agent-memory)
[![Release](https://img.shields.io/github/v/release/plaah/agent-memory)](https://github.com/plaah/agent-memory/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Keep your coding agents aligned with your own working memory.**

When you work on a project, you hold a living mental model — what's active right now, why a trade-off was made, which build error bit you yesterday, and what's already obsolete. `agent-memory` turns that working memory into a single, human-readable Markdown home (`~/.agent-memory/projects/<slug>/memory`) shared across **Claude Code**, **Codex**, **opencode**, **Antigravity**, and **pi** — so every agent stays in sync with how *you* remember the project, not an opaque black-box database.

- **Aligned with how you think** — plain Markdown files (`NOW.md`, `MEMORY.md`, and focused topic notes) you can inspect, edit, expire (`valid_until`), or supersede (`supersedes`) anytime so agent context never drifts from your own mental model.
- **One working memory, five agents** — context, conventions, and decisions carry straight across **Claude Code**, **Codex**, **opencode**, **Antigravity**, and **pi** (per-project with git worktree canonicalization, plus optional cross-project global memory).
- **Native MCP v2 + Hooks (`init --mcp`)** — auto-wires both lifecycle hooks and a `2025-06-18` stdio MCP server with `readOnlyHint` auto-approval, `memory://` resources, and built-in workflow prompts.
- **Sub-millisecond runtime, zero dependencies** — pure-JS git root resolution (~0.06 ms) and an `mtime`-validated in-memory BM25-lite cache (~0.2 ms across 50 topics), with zero external dependencies, vector DBs, or background daemons.
- **Remembers hard-won fixes automatically** — captures recurring command/tool failures, writes session handoffs, recalls known fixes when errors recur, and auto-consolidates resolved lessons into `lessons-learned.md`.
- **Bounded, local-first & reversible** — strict priority-ranked context budget (`AGENT_MEMORY_MAX_CHARS`), `doctor` health audits, automatic secret redaction, zero network calls, and `remove` cleanly reverts every config edit without ever deleting your notes.

## Requirements

- **Node.js >= 20** and **git**
- **macOS, Linux, or Windows**
- Do not run under `sudo` — everything installs into `$HOME`.

## Quickstart

### Claude Code, Codex, opencode, and Antigravity

```sh
# Preview what will be wired (dry-run, writes nothing)
npx @plaah/agent-memory init --print

# Wire detected harnesses (hooks + native MCP server)
npx @plaah/agent-memory init --harnesses=claude-code,codex,opencode,antigravity --yes --mcp

# Verify installation (expect exit 0)
npx @plaah/agent-memory doctor
```

Or install globally so `agent-memory` shortcuts (`now`, `remember`, `search`, `doctor`, `mcp`) are available anywhere:

```sh
npm i -g @plaah/agent-memory
agent-memory init --harnesses=claude-code,codex,opencode,antigravity --yes --mcp
```

*(You can also install directly from a GitHub release tag: `npx github:plaah/agent-memory#v0.5.0 init ...`)*

> **Non-TTY note:** Always pass `--harnesses=...` and `--yes` in scripts or agent sessions; interactive prompts read EOF on non-TTY stdin.

Once installed, the CLI is copied to `~/.agent-memory/bin/cli.js`, so you can run `doctor`, `init`, or `remove` locally without touching the network.

### pi

```sh
pi install git:github.com/plaah/agent-memory@v0.5.0
# or from a local clone:
pi install /path/to/agent-memory
```

The pi extension registers the `memory` tool (`list`/`read`/`write`/`append`), injects `MEMORY.md` + `NOW.md` at session start, mirrors compaction summaries into `session-summaries/`, adds a `mem:<n>` status indicator, and provides a `/memory` hygiene audit command.

### From a local clone

```sh
git clone https://github.com/plaah/agent-memory.git
cd agent-memory && ./install.sh       # macOS / Linux
# or on Windows (PowerShell):
.\install.ps1
```

Wires every detected harness and runs `doctor`. Pass `--harnesses=claude-code,codex` to select specific ones.

## Supported Agents & Wiring

`init` backs up every config file it touches (`<file>.bak-<epoch-ms>`) and records all changes in `~/.agent-memory/install-manifest.json` so `remove` can cleanly revert them.

| Agent | What gets wired |
| --- | --- |
| **Claude Code** | `SessionStart`, `PostToolUseFailure`, and `SessionEnd` hooks in `~/.claude/settings.json`, `/memory-audit` command in `~/.claude/commands/memory-audit.md`, instruction block in `~/.claude/CLAUDE.md` |
| **Codex** | `SessionStart` hook in `~/.codex/hooks.json` (`session-start-codex.sh`), `/memory` prompt in `~/.codex/prompts/memory.md`, instruction block in `~/.codex/AGENTS.md` |
| **opencode** | Plugin in `~/.config/opencode/plugins/` (`memory_audit` tool, session-start digest, failure capture, and living handoff) |
| **Antigravity** | `SessionStart`, `PreInvocation`, `PostToolUse` (`run_command`), and `Stop` hooks in `~/.gemini/config/hooks.json`, `agent-memory-audit` skill in `~/.gemini/config/skills/agent-memory-audit/SKILL.md`, instruction block in `~/.gemini/GEMINI.md` |
| **pi** | Native extension loaded via `pi install` (no external config files edited) |

### Codex one-time hook approval

Codex silently skips untrusted hooks until approved. After running `init`, open the Codex TUI once, run `/hooks`, and approve `session-start-codex.sh`.

## How It Works

### Memory layout

```text
~/.agent-memory/                             # Override with AGENT_MEMORY_HOME
├── bin/                                     # Installed CLI & hook scripts
├── assets/                                  # Templates rendered at install time
├── global/memory/                           # Optional cross-project preferences & rules
└── projects/<slug>/memory/                  # One home per canonical repo root
    ├── MEMORY.md                            # Topic index ("- [Title](file.md) — hook")
    ├── NOW.md                               # Current-state digest
    ├── <topic>.md                           # One topic per file (kebab-case)
    ├── scratchpad/                          # Auto-captured failure logs (14-day TTL)
    ├── handoffs/                            # Session-end handoff summaries (14-day TTL)
    └── session-summaries/                   # Compaction summaries (pi / opencode)
```

Symlinks, subdirectories, and git worktrees are canonicalized to the repository root so every worktree shares one project memory home.

### Topic file format

Each topic file uses YAML frontmatter checked by `audit` and `doctor` for staleness (`NOW.md` > 7 days, `type/project` > 14 days, others > 30 days) and index consistency. Optional `valid_until` (ISO date) and `supersedes` (topic filename or array) fields let expired or superseded topics be flagged by `audit` and excluded from `search` and `MEMORY.md` ranking:

```markdown
---
name: release-signing-env
description: "How release signing env vars are configured"
tags:
  - type/reference
  - area/android
metadata:
  node_type: memory
  type: reference
  modified: 2026-10-05
---

Notes go here…
```

See [`examples/`](examples/) for a full worked example.

### Failure-learning & recall

When a tool or shell command fails, `agent-memory` automatically captures the failure into `memory/scratchpad/<session>.md` (deduped by normalized error signature, secrets redacted, 14-day TTL).

- **Recall on recurrence:** Captured failures are matched against your topic files (fast-path signature match + token-overlap fallback). On a match, a pointer to the known fix is surfaced immediately (pi notification, Claude Code `PostToolUseFailure` context, Antigravity `PreInvocation` message).
- **Session handoffs & dreaming consolidation:** At session end, unresolved failures and next steps are written to `memory/handoffs/<ts>.md`. Recurring resolved failures (≥2 sessions, uncovered) are automatically consolidated into a bounded `lessons-learned.md` file (FIFO cap of 20 entries; manually edited sections are never evicted) and indexed in `MEMORY.md` so future sessions recall them immediately. Set `AGENT_MEMORY_AUTO_CONSOLIDATE=0` to opt out, or run `agent-memory distill --apply` manually.
- **Distill:** `agent-memory doctor` and `agent-memory distill` highlight recurring failure signatures that should be promoted into durable topic files.

| Agent | Capture | Recall | Handoff | Distill |
| --- | --- | --- | --- | --- |
| **pi** | `tool_result` | Notification | `session_shutdown` | `doctor` / `distill` |
| **Claude Code** | `PostToolUseFailure` (`Bash`, `PowerShell`) | `PostToolUseFailure` context | `SessionEnd` | `doctor` / `distill` |
| **opencode** | `tool.execute.after` | `agent-memory search` | `session.idle` | `doctor` / `distill` |
| **Antigravity** | `PostToolUse` (`run_command`) | `PreInvocation` message | `Stop` | `doctor` / `distill` |
| **Codex** | — | `agent-memory search` | — | `doctor` / `distill` |

### MCP Server (optional)

`agent-memory` includes a zero-dependency stdio MCP server (`agent-memory mcp`, protocol `2025-06-18`) with native auto-wiring for **Antigravity**, **Claude Code**, **Codex**, and **opencode**:

```sh
# Auto-wire the MCP server alongside hooks for your harnesses
npx @plaah/agent-memory init --harnesses=claude-code,codex,opencode,antigravity --yes --mcp

# Or run the stdio MCP server directly via npx
npx @plaah/agent-memory mcp

# Or print a ready-to-paste config snippet for any other MCP client
node ~/.agent-memory/bin/cli.js mcp --print-config
```

`init --mcp` writes only the `"agent-memory"` server entry (preserving all existing MCP servers), `doctor` verifies wired MCP configs and node binaries, and `remove` cleanly unwires them.

- **Tool annotations:** read-only tools are annotated (`readOnlyHint: true`) so clients can auto-approve reads without prompting.
- **Resources & prompts:** exposes project and global memory files as MCP resources (`memory://...`) along with built-in memory workflow prompts.
- **Tools** (all accept an optional `cwd` parameter, with `--cwd=<path>` as fallback):
  - `memory_context` — read `NOW.md`, `MEMORY.md`, recent handoff pointer, and global digest under a strict priority-ranked character budget (optional `max_chars`, default `AGENT_MEMORY_MAX_CHARS` or `8000`).
  - `memory_read` — list memory files or read a `.md` file (`project` or `global`), including recent `handoffs/` and `scratchpad/` entries.
  - `memory_write` — atomic, file-locked write or append with auto-bootstrap, auto-frontmatter, `metadata.modified` stamping, and optional `MEMORY.md` index upsert.
  - `memory_search` — section-aware multi-term `AND` search across project and global topics, plus error-signature recall mode.
  - `memory_maintain` — run `audit`, `distill`, `consolidate`, `bootstrap`, or `delete`.

## CLI Reference

```text
agent-memory <command> [flags]
```

| Command | Description |
| --- | --- |
| `init` | Wire detected harnesses (`--harnesses=a,b`, `--yes`, `--print` dry-run, `--bootstrap`, `--adopt-legacy`, `--mcp`). |
| `doctor` / `status` | Read-only health check of memory hygiene, pending migrations, and harness wiring. |
| `audit [memory-home]` | Run standalone markdown hygiene audit (exit `0` healthy, `1` issues, `2` unreadable). |
| `bootstrap [cwd]` | Idempotently scaffold `MEMORY.md` and `NOW.md` (`--json`). |
| `now <text>` | Append to or replace `NOW.md` (`--cwd=<path>`, `--replace`, `--json`). |
| `remember <topic> <text>` | Save or append a topic note and upsert `MEMORY.md` (`--scope=project\|global`, `--cwd=<path>`, `--json`). |
| `search <terms>` | BM25-lite + recency-boosted multi-term `AND` search across active project and global topic files. |
| `distill [cwd]` | Surface recurring failure signatures as topic stubs (`--apply` to consolidate into `lessons-learned.md`, `--json`). |
| `mcp` | Start stdio MCP server (`--cwd=<path>`, `--print-config`). |
| `migrate` | Move legacy `~/.claude/projects/*/memory` homes into `~/.agent-memory`. |
| `debug-tail` | Tail redacted hook traces when `AGENT_MEMORY_DEBUG=1` (`--lines=N`, `--json`). |
| `remove` | Un-wire harnesses recorded in the manifest (`--harnesses=...`, `--purge-home`). |

## Configuration

### Custom home directory (`AGENT_MEMORY_HOME`)

Override the default `~/.agent-memory` root (for example, to sync notes via Dropbox or iCloud):

```sh
AGENT_MEMORY_HOME=~/Dropbox/agent-memory npx @plaah/agent-memory init --harnesses=claude-code,codex,opencode,antigravity --yes --mcp
```

`init` bakes the absolute path into wired hooks (since hook subprocesses often don't inherit shell profiles). Re-run `init` if you change `AGENT_MEMORY_HOME`, and avoid running `init` simultaneously from two machines against the same synced folder.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_MEMORY_HOME` | `~/.agent-memory` | Root directory for memory homes and installed CLI |
| `AGENT_MEMORY_MAX_CHARS` | `8000` | Strict character budget for session-start & `memory_context` injection (priority: handoff → `NOW.md` → global → ranked `MEMORY.md`) |
| `AGENT_MEMORY_AUTO_CONSOLIDATE` | `1` | Set to `0` to disable automatic consolidation into `lessons-learned.md` on session end |
| `AGENT_MEMORY_DEBUG` | `0` | Set to `1` to write redacted hook traces to `<homeRoot>/debug.log` |

## Uninstall

```sh
npx @plaah/agent-memory remove                    # un-wire all harnesses
npx @plaah/agent-memory remove --harnesses=codex  # un-wire just one
```

`remove` reverts every wired hook, prompt, plugin, and instruction block while **keeping your memory files intact**. Pass `--purge-home` to also remove `~/.agent-memory/bin/` and temporary files (memory homes are still preserved). To delete everything including your notes: `rm -rf ~/.agent-memory` (and `pi remove agent-memory` if installed in pi).

## Why Plain Markdown + MCP?

| Capability | `agent-memory` | Vector DB / Cloud Memory | Manual `CLAUDE.md` / `AGENTS.md` |
| --- | --- | --- | --- |
| **Human-aligned & editable** | Plain Markdown (`NOW.md`, `MEMORY.md`, topics) — edit in any editor | Opaque embeddings / DB rows | Plain Markdown, manual upkeep |
| **Shared across 5 agents** | Claude Code, Codex, opencode, Antigravity, pi (hooks + MCP `2025-06-18`) | Per-client SDK/MCP setup | Separate files per tool |
| **Dependencies & infra** | Zero runtime dependencies, no DB, no daemon, no API keys | Vector store, embeddings model, or cloud account | None |
| **Search & latency** | Sub-ms in-memory BM25-lite + recency cache (~0.2 ms / 50 topics), pure-JS git root (~0.06 ms) | Network / embedding / vector query latency | Manual grep or full-file load |
| **Failure-learning** | Automatic failure capture, handoffs, recall on recurrence, dreaming consolidation (`lessons-learned.md`) | Usually manual or chat-summary only | Manual |
| **Hygiene & context budget** | Strict `AGENT_MEMORY_MAX_CHARS` budget, `valid_until` / `supersedes`, `doctor` health audit | Varies; often grows unbounded | Grows unbounded until pruned by hand |
| **Privacy** | 100% local on disk, zero network calls, automatic secret redaction | Often cloud-hosted or external embedding calls | Local |

## Known Limitations & FAQ

- **How do I share memory between Claude Code, Codex, opencode, Antigravity, and pi?** Run `npx github:plaah/agent-memory#v0.5.0 init --harnesses=claude-code,codex,opencode,antigravity --yes --mcp` (and `pi install git:github.com/plaah/agent-memory@v0.5.0` for pi). Every harness is wired to the same `~/.agent-memory/projects/<slug>/memory` directory (canonicalized to the git repo root, including worktrees).
- **Does `agent-memory` require a vector database, embeddings model, or cloud API key?** No. It has zero runtime dependencies and uses section-aware BM25-lite + recency ranking over plain local Markdown files.
- **How does it stay aligned with my own working memory as the project evolves?** Every topic file is a short Markdown note you can read and edit directly. `NOW.md` tracks active state, `valid_until` / `supersedes` retire outdated decisions automatically, and `agent-memory doctor` flags stale or unindexed files.
- **Does it work on Windows, macOS, and Linux?** Yes — both POSIX (`install.sh`) and native Windows (`install.ps1`, Windows-safe locking, path canonicalization, and CI matrix on `ubuntu-latest` + `windows-latest`) are supported.
- **Which Claude Code version do I need?** 2.0.56 or later. Older versions do not know `PostToolUseFailure`, and they ignore a `settings.json` that contains it.
- **Some custom model gateways hide `SessionStart` injection:** Automatic session-start context is delivered using `developer`-role messages. If a model or OpenAI-compatible gateway drops `developer`-role messages, the automatic digest won't appear — however, your agent still reads the memory instructions in `CLAUDE.md` / `AGENTS.md` and can read the memory files directly (or via MCP `memory_context`).
- **Duplicate instructions in opencode:** opencode reads `~/.claude/CLAUDE.md` by default, which can duplicate the memory policy if you also use Claude Code. Set `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` in your shell to avoid duplication.
- **Is my memory private?** Yes. Everything is plain local markdown under `~/.agent-memory`. The CLI, MCP server, and hooks make zero network calls, and secret patterns are redacted before writing to scratchpads or debug logs.
- **Does it slow down session start?** Negligibly — pure-JS git root resolution (~0.06 ms) and small local markdown reads, and hooks always fail open so your session never blocks.

## Development

```sh
npm run build        # compile TypeScript to dist/
npm test             # run test suite (node --test)
npm run verify-dist  # verify dist/ matches src/
```
