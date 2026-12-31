# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.5.1] — 2026-12-31

### Security

- **Expanded secret redaction (`redact()`):** redact compound/quoted secret keys (env vars like `DB_PASSWORD`, `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, JSON keys, connection strings), CLI secret flags (`--password`, `--api-token`), URL credentials, non-Bearer `Authorization` schemes (`Basic`, `Digest`, `Token`, `ApiKey`, `Negotiate`), PEM private keys, and additional token literals (GitHub, npm, Google API keys, JWTs) before persisting failure output to scratchpads, handoffs, or debug logs (#22).

### Fixed

- **Codex `config.toml` MCP wiring & auto-repair:** prevent `# BEGIN agent-memory` from prefix-colliding with `# BEGIN agent-memory-mcp`, preserve user-added tables and newlines around our block, auto-repair configs damaged by `0.5.0` (and report them in `doctor`), and leave hand-written `[mcp_servers.agent-memory]` entries untouched (#16).
- **Claude Code failure capture (`PostToolUseFailure`):** wire `PostToolUseFailure` for `Bash|PowerShell` (since `PostToolUse` only fires on success), migrate existing installs off the old `PostToolUse` capture hook while preserving user hooks, and parse exit codes/output/timeouts from real payloads (#17).
- **Claude Code memory migration guard:** resolve harnesses before migrating `~/.claude/projects/*/memory`, only migrate when wiring `claude-code`, and report conflicts without aborting `init` (#18).
- **Session-start context priority & 10k limit:** print memory context before the audit report and trim the audit to stay within Claude Code's 10,000-character hook output limit so stale-file lists never push `NOW.md` / `MEMORY.md` out of context (#19).
- **Audit frontmatter compatibility:** accept UTF-8 BOM, CRLF line endings (Windows editors), and full ISO timestamps in `metadata.modified` (#20).
- **Installed CLI ESM compatibility on older Node 20/22:** copy `package.json` into `~/.agent-memory/bin/` so Node 20.0–20.18 and 22.0–22.6 recognize `cli.js` as an ES module (#21).

### Docs

- Added global npm install (`npm i -g @plaah/agent-memory`) alongside `npx` in `README.md` (#15).

## [0.5.0] — 2026-12-27

### Added

- **Modern MCP server (protocol `2025-06-18`):** multi-version negotiation (`2025-06-18`, `2025-03-26`, `2024-11-05`), tool `annotations` (`readOnlyHint: true` for zero-prompt auto-approval on reads), server `instructions`, MCP Resources (`memory://project/...`, `memory://global/...`, `handoffs/`, `scratchpad/`), and built-in MCP Prompts (`memory-session-start`, `memory-session-end`, `memory-audit`).
- **100% v0.4.0 MCP tool parity:** `memory_read` supports `handoffs/*.md` and `scratchpad/*.md` plus rich metadata listing (`type`, `modified`, `status`, `description`); `memory_write` adds `mode: "append"` and optional auto-frontmatter (`type`, `description`, `valid_until`, `supersedes`); `memory_search` tags hits with `[project]`/`[global]`, adds `include_inactive`, and adds `mode: "recall"` for native error-signature known-fix lookup; `memory_maintain` adds `action: "consolidate"` and `action: "delete"`.
- **Native MCP harness wiring (`init --mcp`):** opt-in auto-wiring of `agent-memory` MCP server into Antigravity, Claude Code, Codex, and opencode (preserving existing servers), with `doctor` health checks and clean `remove` rollback.

### Changed

- **Pure-JS Git root resolution & in-memory MCP cache:** replaced hot-path `git rev-parse` subprocess spawns with pure-JS `.git`/worktree/submodule resolution (~1,390x faster) and added an `mtime`-validated in-memory `McpMemoryCache` for sub-millisecond MCP reads and BM25-lite searches (~417x end-to-end speedup).

## [0.4.0] — 2026-12-27

### Added

- **Supersession & expiry (`valid_until` / `supersedes`):** optional frontmatter fields let topics declare an expiry date or supersede older topics. `audit` flags expired and superseded topics, and `search` / `MEMORY.md` ranking automatically skip inactive topics.
- **BM25-lite + recency search ranking:** `searchTopics` / `agent-memory search` now scores matching sections with BM25-lite term weighting plus a recency boost based on `metadata.modified`.
- **`now` and `remember` CLI shortcuts:** quickly append or replace `NOW.md` (`agent-memory now <text> [--replace]`) and save or append a topic note with automatic `MEMORY.md` index upsert (`agent-memory remember <topic> <text> [--scope=project|global]`).
- **Windows native support & CI matrix:** added `install.ps1`, Windows-safe path/ESM/file-locking handling across core and harnesses, and a Linux (`ubuntu-latest`) + Windows (`windows-latest`) GitHub Actions CI matrix.

## [0.3.0] — 2026-12-26

### Added

- **Strict context budget & priority-ranked injection:** `readMemoryContext()` enforces a configurable character budget (`AGENT_MEMORY_MAX_CHARS`, default `8000`, or MCP `max_chars`) in priority order: unresolved handoff → project `NOW.md` → global rules → ranked `MEMORY.md` (keeping `"keep this file current"` and newest topics first, with a 1-line omission footer).
- **Post-session dreaming consolidation (`lessons-learned.md`):** recurring resolved failures (≥2 sessions, uncovered) are automatically consolidated into a bounded `lessons-learned.md` file (FIFO cap of 20 entries; manually edited sections are protected) and indexed in `MEMORY.md` so future sessions recall them immediately. Manual trigger via `agent-memory distill --apply`; opt-out via `AGENT_MEMORY_AUTO_CONSOLIDATE=0`.
- **GitHub Actions CI:** automated `verify-dist` + `npm test` on every push and pull request to `main`.

## [0.2.0] — 2026-12-26

### Changed

- **Rename: `harness-memory` → `agent-memory`** (matches the `~/.agent-memory` root and `AGENT_MEMORY_HOME` env var). Old `harness-memory` marked blocks (config.toml, CLAUDE.md/AGENTS.md) are auto-recognized for clean migration and uninstall; re-running `init` replaces them in place.
- Distribution: `SKILL.md` setup skill + `npx github:plaah/agent-memory` / local `./install.sh` installation.
- Engines relaxed to **Node >= 20**.
- **Codex hook moved to `~/.codex/hooks.json`**; `config.toml` is no longer edited. Re-init migrates an old `# BEGIN agent-memory` config.toml block by removing only our `[[hooks.SessionStart]]` entry and the markers, keeping tables Codex wrote inside it (`[hooks.state]`, `[tui]`). The hook's trust key changes with its source file, so approve it once more via `/hooks`.

### Added

- **Failure-learning loop (phase 1)**: failure-shaped tool events are auto-captured to `memory/scratchpad/<session>.md` (deduped by normalized signature, secrets redacted, 14-day TTL); at session end a handoff is rendered to `memory/handoffs/<ts>.md` with unresolved failures + suggested next step, and the next session start surfaces a pointer when failures were left unresolved. `doctor` distills advisory "lesson candidates" (recurring signatures that later stopped, or repeat without a matching topic file). Coverage: pi (tool_result capture, session_shutdown handoff), Claude Code (PostToolUse `Bash` capture, SessionEnd handoff), opencode (tool.execute.after capture via text heuristic, living handoff on session.idle); Codex has no tool events — doctor distill only.
- Atomic config writes; per-write manifest recording with rollback on partial failure.
- `init --print` true dry-run (emits the plan, writes nothing).
- SessionStart / hook safety guards (fail-open, isTTY stdin guard).
- Baked node path in hook commands (nvm/asdf node works without the shell profile).
- Instruction text now bakes the concrete memory root into each harness's config.
- `doctor` reports pending legacy-home migrations without performing them (run `agent-memory migrate`) and no longer rotates the scratchpad; audit index-link matching tightened.
- **Upgrading**: re-run `agent-memory init` after upgrading — it adds the PostToolUse/SessionEnd hooks and creates the project memory home.
- Recall (phase 2): captured failures are matched against topic files; known fixes are injected at the moment of failure (pi notify, Claude Code PostToolUse context). Plus `agent-memory search`, scratchpad parse hardening, and codex kick-off pointer parity.

## [0.1.0] — 2026-09-19

- Initial release: shared per-project markdown memory home for pi, Claude Code, Codex, and opencode, with auto-wiring installer, migration, health audit, and reversible uninstall.
