---
name: agent-memory-setup
description: Install and wire shared persistent agent memory (agent-memory) so pi, Claude Code, Codex, opencode, and Antigravity share one per-project markdown memory home. Use when the user asks to install or wire shared persistent agent memory, set up agent-memory, or share memory between pi, Claude Code, Codex, opencode, and Antigravity.
---

# agent-memory setup

Install agent-memory, which gives pi, Claude Code, Codex, opencode, and Antigravity one shared per-project markdown memory home at `~/.agent-memory/projects/<slug>/memory` (`AGENT_MEMORY_HOME` overrides the root).

Tag used here: `#v0.5.1`.

## 1. Prerequisites (version-guard first)

```sh
node -v    # must be >= 20 — abort and tell the user to upgrade if lower
git --version
```

Never run under sudo.

## 2. Detect harnesses, then install

Detect which harnesses exist by config dirs: `~/.claude` (claude-code), `~/.codex` (codex), `~/.config/opencode` (opencode), `~/.gemini/config` or `~/.gemini/antigravity*` (antigravity), and pi if the user uses pi.

Run init — ALWAYS with `--yes` and an explicit `--harnesses=` list. NEVER run a bare `init`: interactive prompts get EOF on non-TTY stdin and silently wire nothing.

```sh
npx github:plaah/agent-memory#v0.5.1 init --harnesses=claude-code,codex,opencode,antigravity --yes
```

(Adjust the `--harnesses=` list to the detected ones. Pi installs separately via `pi install git:github.com/plaah/agent-memory@v0.5.1`.)

## 3. Verify

```sh
npx github:plaah/agent-memory#v0.5.1 doctor   # expect exit 0
```

Treat exit 1 as an incomplete install: report which harness failed from the doctor output and the likely cause; do not declare success. Later, re-running `node ~/.agent-memory/bin/cli.js doctor` avoids the network entirely.

## 4. Report to the user

State plainly:

- What was wired per harness (claude-code: SessionStart hook in `~/.claude/settings.json`, `/memory-audit` command, instruction block in `~/.claude/CLAUDE.md`; codex: hooks block in `~/.codex/hooks.json`, `session-start-codex.sh`, `/memory` prompt, instruction block in `~/.codex/AGENTS.md`; opencode: plugin in `~/.config/opencode/plugins/`; antigravity: `"agent-memory"` hooks in `~/.gemini/config/hooks.json`, `agent-memory-audit` skill in `~/.gemini/config/skills/agent-memory-audit/SKILL.md`, instruction block in `~/.gemini/GEMINI.md`).
- Install manifest path: `~/.agent-memory/install-manifest.json`.
- If codex was wired: the MANDATORY one-time trust step — the user must start the codex TUI, run `/hooks`, and approve `session-start-codex.sh`; until then the hook is silently skipped.
- The SessionStart hook fires from the NEXT session. In the current session, if the memory home for this project already exists (`~/.agent-memory/projects/<slug-of-cwd>/memory/MEMORY.md`), perform the session-start read yourself NOW: read `NOW.md` and `MEMORY.md`, and any topic file the index marks relevant. If it does not exist yet, say the home starts empty and fills as sessions end.

## Failure branches

- `engines` / node-version failure → the user's node is < 20; tell them to upgrade node (nvm/asdf) and re-run; the CLI bakes the current node path, so re-running init after a node switch re-bakes it.
- Migration reports "both homes exist" (legacy `~/.claude/projects/<slug>/memory` AND the shared home) → never auto-merged; report both paths to the user and let them choose which to keep.
- network or git fetch failure on `npx` → check git/network access or clone the repo locally and run `./install.sh`.
