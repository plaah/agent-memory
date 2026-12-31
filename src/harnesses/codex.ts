import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	MARKER_TAG,
	markers,
	markerSet,
	hasMarkedBlock,
	upsertMarkedBlock,
	exciseMarkedBlock,
	exciseAllMarkedBlocks,
	exciseLegacyBlocks,
	markerIndex,
	type Markers,
} from "../core/marked.ts";
import { instructionText } from "../core/instructions.ts";
import { nodeBin } from "../core/nodebin.ts";
import { atomicWriteFileSync } from "../core/fsutil.ts";
import { repairCodexBlock } from "../mcp/config.ts";
import { backupOnce, isFreshRender, strayMemoryPaths, strayPathsCheck, readRequiredText, readText, recordEdit, recordFile, stampRendered, withManifestRecord, type InstallReport, type Ctx } from "../core/adapter-kit.ts";

export interface Check { name: string; ok: boolean; detail?: string; /** ok but worth a look: shown as ⚠, exit code unaffected */ warn?: boolean }

const HARNESS_KEY = "codex";
/** Marker sets: the current agent-memory tag plus the legacy harness-memory alias. */
const MD_MARKERS = markerSet("hash");
/** Pattern identifying our session-start hook entry (matches .sh and .cmd). */
const HOOK_SIGNATURE = /session-start-codex\.(?:sh|cmd)/;
/** Old hand-wired block markers we adopt over. */
const LEGACY_MARKERS: Markers[] = [markers("claude-memory hook", "hash")];
/** Path of today's throwaway hook script referenced by the legacy wiring. */
const LEGACY_TMP_HOOK = "/tmp/codex-mem-hook.sh";

function assetScriptPath(): string {
	// fileURLToPath (not .pathname): percent-encodes correctly when the repo
	// path contains spaces or other special characters.
	return fileURLToPath(new URL("../../assets/session-start-codex.sh", import.meta.url));
}

export function detect(): boolean {
	return existsSync(join(homedir(), ".codex"));
}

function codexDir(): string {
	return join(homedir(), ".codex");
}
function configPath(): string {
	return join(codexDir(), "config.toml");
}
function hooksJsonPath(): string {
	return join(codexDir(), "hooks.json");
}
function agentsMdPath(): string {
	return join(codexDir(), "AGENTS.md");
}
function promptPath(): string {
	return join(codexDir(), "prompts", "memory.md");
}
function hookScriptPath(root: string): string {
	return join(root, "bin", process.platform === "win32" ? "session-start-codex.cmd" : "session-start-codex.sh");
}

/**
 * Render the hook wrapper from the committed template at install time: the
 * placeholders are replaced with the ABSOLUTE home root and node binary —
 * AGENT_MEMORY_HOME, the CLI path AND the node executable are all baked in —
 * so the wrapper injects from the correct home even when invoked without the
 * env var in its environment (codex hook exec does not inherit your shell
 * profile, so a bare `node` can resolve to nothing on nvm/asdf machines).
 */
function hookSource(root: string): string {
	return readFileSync(assetScriptPath(), "utf-8") + root;
}
function renderHookScript(root: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\n"${nodeBin()}" "${join(root, "bin", "cli.js")}" --home="${root}" session-start-codex\r\n`;
	}
	const body = readFileSync(assetScriptPath(), "utf-8")
		.replaceAll("__AGENT_MEMORY_ROOT__", root)
		.replaceAll("__NODE_BIN__", nodeBin());
	return stampRendered(body, "#", hookSource(root));
}

type Hook = { type?: string; command?: string };
type HookGroup = { hooks?: Hook[] };
type HooksJson = { hooks?: Record<string, HookGroup[]> };

const isOurHook = (h: Hook) => typeof h.command === "string" && HOOK_SIGNATURE.test(h.command);

/**
 * Put `ours` in place of the first hook of ours (null: drop it) and drop any
 * duplicates; other hooks and the group's matcher stay. Groups emptied by us go.
 */
function setOurHook(groups: HookGroup[], ours: Hook | null): { groups: HookGroup[]; placed: boolean } {
	let placed = false;
	const next = groups.flatMap((g) => {
		if (!(g.hooks ?? []).some(isOurHook)) return [g];
		const hooks = (g.hooks ?? []).flatMap((h) => (!isOurHook(h) ? [h] : placed || !ours ? [] : ((placed = true), [ours])));
		return hooks.length ? [{ ...g, hooks }] : [];
	});
	return { groups: next, placed };
}

/** [group, handler] index of our hook — Codex keys trust by `<file>:session_start:<group>:<handler>`. */
function ourHookIndex(groups: HookGroup[]): [number, number] | null {
	for (const [gi, g] of groups.entries()) {
		const hi = (g.hooks ?? []).findIndex(isOurHook);
		if (hi !== -1) return [gi, hi];
	}
	return null;
}
/** Our old [[hooks.SessionStart]] entry inside a config.toml marked block. */
const OUR_TOML_ENTRY = /^[ \t]*\[\[hooks\.SessionStart\]\][ \t]*\n[^\n]*session-start-codex\.(?:sh|cmd)[^\n]*(\n|$)/m;

/**
 * Port of today's ~/.codex/prompts/memory.md audit slash command, with the CLI
 * path swapped to the installed agent-memory CLI (node binary baked in). The
 * memory-home argument is the concrete per-project path — the template tells
 * the model to compute it from cwd via the slug rule (no fixed cwd is baked in).
 */
function promptText(root: string): string {
	return `---
description: Audit the shared agent-memory home and fix any flagged problems
---

Run the memory-doctor audit on this project's shared memory home (same one Claude Code and pi use):

\`\`\`bash
"${nodeBin()}" "${join(root, "bin", "cli.js")}" audit "<memory-home>"
\`\`\`

\`<memory-home>\` is \`${root}/projects/<slug>/memory\`, where the slug is
the cwd with every non-alphanumeric char replaced by \`-\`, i.e.
\`cwd.replace(/[^a-zA-Z0-9]/g, "-")\` — compute it from the current cwd.
(If running from a different cwd, recompute the slug for that cwd. macOS
gotcha: \`/tmp/x\` and \`/private/tmp/x\` slugify differently.)

Then show me the report. For every flagged file, propose and apply the minimal fix:
- **stale**: refresh content to current truth (verify facts first if cheap), update \`metadata.modified\` to today; if the file is genuinely obsolete, say so instead of re-dating.
- **frontmatter problems** (missing/invalid \`name\`, \`description\`, \`tags\`, \`metadata.modified\`): repair to the standard.
- **index problems** (\`MEMORY.md\` ↔ disk mismatch): add/remove/fix the one-line pointer entries.

After fixing, re-run the CLI and confirm it exits healthy.
`;
}

// ---------------------------------------------------------------------------
// config.toml wiring
// ---------------------------------------------------------------------------

/**
 * Adoption: excise the old `# BEGIN claude-memory hook` block and the
 * pre-rename `# BEGIN harness-memory` blocks, then drop any remaining lines
 * referencing the legacy /tmp hook script (stray hook entries outside the
 * marked block).
 */
function adoptLegacyConfig(text: string): string {
	let next = exciseAllMarkedBlocks(text, LEGACY_MARKERS);
	if (next.includes(LEGACY_TMP_HOOK)) {
		next = next
			.split("\n")
			.filter((line) => !line.includes(LEGACY_TMP_HOOK))
			.join("\n");
	}
	return next;
}

/**
 * Pre-hooks.json installs kept our hook in a config.toml marked block, and
 * Codex appends its own tables ([hooks.state] trust, [tui]) inside it. Strip
 * only our entry and the markers; foreign content stays where it is.
 */
function unmarkConfig(text: string): string {
	let out = text;
	for (const m of MD_MARKERS) {
		if (!hasMarkedBlock(out, m)) {
			exciseMarkedBlock(out, m); // throws on a dangling BEGIN
			continue;
		}
		const start = markerIndex(out, m.begin);
		const end = markerIndex(out, m.end, start);
		if (end === -1) continue;
		const foreign = out.slice(start + m.begin.length, end).replace(OUR_TOML_ENTRY, "").trim();
		// END was the last line: keep the file newline-terminated
		out = foreign ? out.slice(0, start) + foreign + (out.slice(end + m.end.length) || "\n") : exciseMarkedBlock(out, m);
	}
	return out;
}

/** Returns true when an old config.toml hook was migrated off (trust must be re-approved). */
function migrateConfig(ctx: Ctx, adopt: boolean): boolean {
	const p = configPath();
	const current = readText(p);
	if (current === null) return false;
	const repaired = repairCodexBlock(current);
	if (repaired !== current) ctx.lines.push(`repaired: ${p} (0.5.0 had cut the MCP block's markers)`);
	// Remove never adopts the hand-wired legacy blocks (they are not ours to delete).
	const next = unmarkConfig(adopt ? adoptLegacyConfig(repaired) : repaired);
	if (next === current) return false;
	const backupPath = adopt ? backupOnce(ctx, p, "edit") : undefined;
	atomicWriteFileSync(p, next);
	if (adopt) recordEdit(ctx, p, "marked-block", backupPath);
	else ctx.lines.push(`edit(marked-block): ${p}`);
	return next !== repaired;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function readHooksJson(p: string): HooksJson {
	const text = readRequiredText(p);
	if (!text.trim()) return {};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`agent-memory: ${p} is not valid JSON — refusing to modify it; fix it and re-run.`);
	}
	const hooks = isObj(json) ? json.hooks : undefined;
	const ss = isObj(hooks) ? hooks.SessionStart : undefined;
	const ok =
		isObj(json) &&
		(hooks === undefined || isObj(hooks)) &&
		(ss === undefined || (Array.isArray(ss) && ss.every((g) => isObj(g) && (g.hooks === undefined || Array.isArray(g.hooks)))));
	if (!ok) throw new Error(`agent-memory: ${p} is not shaped like {"hooks":{"SessionStart":[...]}} — refusing to modify it; fix it and re-run.`);
	return json as HooksJson;
}

/** Upsert our SessionStart hook in ~/.codex/hooks.json, in place, so its index (part of the trust key) stays stable. */
function wireHooks(ctx: Ctx): void {
	const p = hooksJsonPath();
	const current = readRequiredText(p);
	const json = readHooksJson(p);
	const ours = { type: "command", command: hookScriptPath(ctx.root) };
	const { groups, placed } = setOurHook(json.hooks?.SessionStart ?? [], ours);
	if (!placed) groups.push({ hooks: [ours] });
	const next = JSON.stringify({ ...json, hooks: { ...json.hooks, SessionStart: groups } }, null, 2) + "\n";
	if (next === current) return;
	const backupPath = backupOnce(ctx, p, "edit");
	mkdirSync(codexDir(), { recursive: true });
	atomicWriteFileSync(p, next);
	recordEdit(ctx, p, "json", backupPath);
}

function unwireHooks(ctx: Ctx): void {
	const p = hooksJsonPath();
	if (!existsSync(p)) return;
	let json: HooksJson;
	try {
		json = readHooksJson(p);
	} catch (err) {
		ctx.lines.push(`warn: ${(err as Error).message} — leaving untouched`);
		return;
	}
	const groups = json.hooks?.SessionStart ?? [];
	if (!ourHookIndex(groups)) return;
	const hooks = { ...json.hooks, SessionStart: setOurHook(groups, null).groups };
	if (hooks.SessionStart.length === 0) delete (hooks as Partial<typeof hooks>).SessionStart;
	const next = { ...json, hooks };
	if (Object.keys(hooks).length === 0 && Object.keys(next).length === 1) {
		rmSync(p, { force: true });
		ctx.lines.push(`removed: ${p}`);
		return;
	}
	atomicWriteFileSync(p, JSON.stringify(next, null, 2) + "\n");
	ctx.lines.push(`edit(json): ${p}`);
}

// ---------------------------------------------------------------------------
// install / remove / checks
// ---------------------------------------------------------------------------

export function install(o: { root: string }): InstallReport {
	return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
		// 1. hook wrapper script (render the template with the absolute root,
		// chmod 755)
		const script = hookScriptPath(ctx.root);
		const scriptBackup = backupOnce(ctx, script, "file");
		mkdirSync(join(ctx.root, "bin"), { recursive: true });
		atomicWriteFileSync(script, renderHookScript(ctx.root));
		if (process.platform !== "win32") chmodSync(script, 0o755);
		recordFile(ctx, script, scriptBackup);

		// 2. hooks.json entry, then migrate any old config.toml wiring off
		// (hooks.json first: invalid JSON aborts before config.toml changes)
		wireHooks(ctx);
		const migrated = migrateConfig(ctx, true);

		// 3. AGENTS.md marked block (instruction text baked with the concrete
		// root — global file; legacy harness-memory blocks adopted over)
		const mdPath = agentsMdPath();
		const current = readRequiredText(mdPath);
		const adopted = exciseLegacyBlocks(current, MD_MARKERS);
		const m = markers(MARKER_TAG, "hash");
		const want = instructionText(ctx.root).trim();
		const hasBlock = hasMarkedBlock(adopted, m);
		const blockMatches = hasBlock
			? adopted
					.slice(adopted.indexOf(m.begin) + m.begin.length, adopted.indexOf(m.end, adopted.indexOf(m.begin)))
					.trim() === want
			: false;
		if (adopted === current && hasBlock && blockMatches) {
			ctx.lines.push(`ok: ${mdPath} block already up to date`);
		} else {
			const next = upsertMarkedBlock(adopted, m, instructionText(ctx.root));
			const backupPath = backupOnce(ctx, mdPath, "edit");
			mkdirSync(codexDir(), { recursive: true });
			atomicWriteFileSync(mdPath, next);
			recordEdit(ctx, mdPath, "marked-block", backupPath);
		}

		// 4. prompts/memory.md audit slash command — ALWAYS (over)write so a
		// legacy hand-written prompt is self-healed to the ported text. A
		// pre-existing user file is backed up first (backupOnce) and the backup
		// recorded in the manifest so remove() can restore it.
		const prPath = promptPath();
		const prBackup = backupOnce(ctx, prPath, "file");
		mkdirSync(join(codexDir(), "prompts"), { recursive: true });
		atomicWriteFileSync(prPath, promptText(ctx.root));
		recordFile(ctx, prPath, prBackup);

		for (const hit of strayMemoryPaths(mdPath, ctx.root, MD_MARKERS)) ctx.lines.push(`warn: memory path outside the agent-memory block points elsewhere — ${hit}`);

		// 5. trust reminder
		ctx.lines.push(
			migrated
				? "codex: hook moved from config.toml to ~/.codex/hooks.json — re-approve it via /hooks in Codex (trust is keyed by file)"
				: "codex: hook wired — approve once via /hooks in the TUI (trust-gated)",
		);
	});
}

export function remove(o: { root: string }): InstallReport {
	return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
		unwireHooks(ctx);
		migrateConfig(ctx, false);

		const mdPath = agentsMdPath();
		const current = readText(mdPath);
		if (current === null) {
			ctx.lines.push(`warn: cannot read ${mdPath} — leaving untouched`);
		} else if (current !== "") {
			const next = exciseAllMarkedBlocks(current, MD_MARKERS);
			if (next !== current) {
				atomicWriteFileSync(mdPath, next);
				ctx.lines.push(`edit(marked-block): ${mdPath}`);
			}
		}

		const prPath = promptPath();
		// Only touch the prompt when OUR manifest record lists it; when we backed
		// up a pre-existing user prompt, RESTORE the backup instead of deleting.
		const prEntry = ctx.record.files.find((f) => f.path === prPath);
		if (prEntry?.backupPath && existsSync(prEntry.backupPath)) {
			copyFileSync(prEntry.backupPath, prPath);
			ctx.lines.push(`restored: ${prPath} (from ${prEntry.backupPath})`);
		} else if (prEntry && existsSync(prPath)) {
			rmSync(prPath, { force: true });
			ctx.lines.push(`removed: ${prPath}`);
		}

		// Tombstone the harness record so a later reinstall takes FRESH backups
		// instead of trusting stale backupPaths.
		ctx.record.files = [];
		ctx.record.edits = [];
	});
}

export function checks(o: { root: string }): Check[] {
	const out: Check[] = [];

	// codex-hook: wrapper script matches a fresh render of the current template
	{
		const p = hookScriptPath(o.root);
		const text = readText(p);
		const ok = text !== null && (
			process.platform === "win32"
				? text.includes(`"${join(o.root, "bin", "cli.js")}" --home="${o.root}" session-start-codex`)
				: isFreshRender(text, hookSource(o.root))
		);
		out.push({ name: "codex-hook", ok, detail: text === null ? `${p} missing` : ok ? undefined : `${p} stale, re-run init` });
	}

	// codex-config: our hooks.json entry present, old config.toml block gone
	{
		const p = hooksJsonPath();
		let ok = false;
		let detail: string | undefined;
		try {
			ok = !!ourHookIndex(readHooksJson(p).hooks?.SessionStart ?? []);
			if (!ok) detail = `agent-memory hook missing from ${p}`;
		} catch (err) {
			detail = (err as Error).message;
		}
		const cfg = readText(configPath()) ?? "";
		if (ok && MD_MARKERS.some((m) => hasMarkedBlock(cfg, m))) detail = "old config.toml hook block present — re-run init to migrate";
		out.push({ name: "codex-config", ok, detail });
	}

	out.push(strayPathsCheck("codex-agents-md-paths", strayMemoryPaths(agentsMdPath(), o.root, MD_MARKERS)));

	// codex-features: hooks are default-on (codex 0.147 `features list`); flag only an explicit opt-out
	{
		// shortcut: [features] table + top-level `features.hooks` only; inline tables unsupported
		const text = readText(configPath()) ?? "";
		const features = text.match(/^\[features\][ \t]*(?:#.*)?\n((?:(?!\[).*\n?)*)/m)?.[1] ?? "";
		const topLevel = text.split(/^[ \t]*\[/m)[0];
		const off =
			/^[ \t]*hooks[ \t]*=[ \t]*false\b/m.test(features) || /^[ \t]*features[ \t]*\.[ \t]*hooks[ \t]*=[ \t]*false\b/m.test(topLevel);
		out.push({ name: "codex-features", ok: !off, detail: off ? "hooks disabled — remove `hooks = false` from [features]" : undefined });
	}

	// codex-trust: [hooks.state] has our hook's exact key (ok stays true either way)
	{
		let detail = "trust pending";
		let idx: [number, number] | null = null;
		try { idx = ourHookIndex(readHooksJson(hooksJsonPath()).hooks?.SessionStart ?? []); } catch { /* reported by codex-config */ }
		if (idx && (readText(configPath()) ?? "").includes(`"${hooksJsonPath()}:session_start:${idx[0]}:${idx[1]}"`)) detail = "trusted";
		out.push({ name: "codex-trust", ok: true, detail });
	}

	return out;
}
