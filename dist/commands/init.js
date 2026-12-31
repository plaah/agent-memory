import { cpSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homeRoot, memoryHomeFor } from "../core/paths.js";
import { bootstrapMemoryHome } from "../core/bootstrap.js";
import { loadManifestChecked, manifestPath } from "../core/manifest.js";
import { migrateLegacyHomes, planLegacyMigrations } from "../core/migrate.js";
import { instructionText } from "../core/instructions.js";
import { nodeBin } from "../core/nodebin.js";
import { MARKER_TAG, markers } from "../core/marked.js";
import * as antigravity from "../harnesses/antigravity.js";
import * as claudeCode from "../harnesses/claude-code.js";
import * as codex from "../harnesses/codex.js";
import * as opencode from "../harnesses/opencode.js";
import { previewMcpWiring, wireMcp } from "../mcp/config.js";
export const ADAPTERS = [
    { name: "claude-code", detect: claudeCode.detect, install: claudeCode.install },
    { name: "codex", detect: codex.detect, install: codex.install },
    { name: "opencode", detect: opencode.detect, install: opencode.install },
    { name: "antigravity", detect: antigravity.detect, install: antigravity.install },
];
/**
 * Copy the running build (the directory containing cli.js — dist/ when
 * running the committed build, src/ under node --test) to <root>/bin/.
 * Must run BEFORE any adapter install: the adapters wire hooks that point at
 * <root>/bin/cli.js.
 */
export function copyBin(root) {
    // This module lives at <buildRoot>/commands/init.{ts,js}; the CLI entry
    // lives at <buildRoot>/cli.js — so the running build's root is one up.
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const buildRoot = join(moduleDir, "..");
    if (!existsSync(join(buildRoot, "cli.js"))) {
        throw new Error("copyBin must run from the built dist/ (run npm run build)");
    }
    // Self-copy guard: re-running init from the INSTALLED CLI (<root>/bin/cli.js)
    // would make src === dest. That rewire must be a clean no-op, not a crash.
    try {
        if (realpathSync(buildRoot) === realpathSync(join(root, "bin")))
            return;
    }
    catch {
        // dest does not exist yet (or vanished) — fall through to the normal copy
    }
    cpSync(buildRoot, join(root, "bin"), { recursive: true });
    // Says "type": "module" for the copy. Node only guesses that from 20.19 and
    // 22.7 on; before, every hook would die on the first import statement. An
    // installed copy has the file next to cli.js, so the line above took it along.
    const packageJson = join(buildRoot, "..", "package.json");
    if (!existsSync(join(buildRoot, "package.json")) && existsSync(packageJson))
        cpSync(packageJson, join(root, "bin", "package.json"));
    // Content-asset templates resolve relative to the running build
    // (<buildRoot>/harnesses/x.js → ../../assets = <buildRoot>/../assets). Mirror
    // that layout next to the installed bin so re-running init from the
    // INSTALLED CLI can still render the templates.
    const assetsDir = join(buildRoot, "..", "assets");
    const assetsDest = join(root, "assets");
    let sameAssets = false;
    try {
        sameAssets = realpathSync(assetsDir) === realpathSync(assetsDest);
    }
    catch { /* missing → copy */ }
    if (existsSync(assetsDir) && !sameAssets)
        cpSync(assetsDir, assetsDest, { recursive: true });
}
function unknownHarnessError(list) {
    const unknown = list.filter((n) => !ADAPTERS.some((a) => a.name === n));
    return unknown.length > 0
        ? `unknown harness(es): ${unknown.join(", ")} — known: ${ADAPTERS.map((a) => a.name).join(", ")}`
        : null;
}
async function resolveHarnesses(opts) {
    if (opts.harnesses?.length) {
        const bad = unknownHarnessError(opts.harnesses);
        if (bad)
            return bad;
        return opts.harnesses;
    }
    const detected = ADAPTERS.filter((a) => a.detect());
    if (opts.yes)
        return detected.map((a) => a.name);
    // Interactive pick over the detected harnesses (y/n per harness).
    const names = [];
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        for (const a of detected) {
            const answer = (await rl.question(`install agent-memory for ${a.name}? [y/N] `)).trim().toLowerCase();
            if (answer === "y" || answer === "yes")
                names.push(a.name);
        }
    }
    finally {
        rl.close();
    }
    return names;
}
/**
 * Print-mode harness resolution: the flag when given, else EVERY detected
 * harness — no interactive prompts (print must work on non-TTY stdin, where
 * prompting silently selects nothing).
 */
function resolveHarnessesForPrint(harnesses) {
    if (harnesses?.length) {
        const bad = unknownHarnessError(harnesses);
        if (bad)
            return bad;
        return harnesses;
    }
    return ADAPTERS.filter((a) => a.detect()).map((a) => a.name);
}
/** What migrateLegacyHomes WOULD do — reported, never performed (print mode). */
function previewLegacyHomes() {
    const plan = planLegacyMigrations();
    for (const m of plan.moves)
        console.log(`would move ${m.from} → ${m.to}`);
    for (const c of plan.conflicts)
        console.log(`would NOT move ${c.from} — target already exists: ${c.to} (resolve manually)`);
}
/** Emit what install WOULD wire — no writes, no side effects. */
function printPlan(names, root, mcp) {
    const m = markers(MARKER_TAG, "html");
    // Single source of truth for the claude-code command: the same
    // commandString() the installer wires (env-baked, node-binary-baked, quoted).
    const sessionStart = claudeCode.commandString(root);
    for (const name of names) {
        console.log(`\n== ${name} ==`);
        if (name === "claude-code") {
            console.log(`~/.claude/settings.json — add one SessionStart hook group:`);
            console.log(JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: sessionStart }] }] } }, null, 2));
            console.log(`create ~/.claude/commands/memory-audit.md — /memory-audit running: "${nodeBin()}" "${join(root, "bin", "cli.js")}" audit`);
            console.log(`~/.claude/CLAUDE.md — upsert this marked block:`);
            console.log(`${m.begin}\n${instructionText(root).trim()}\n${m.end}`);
        }
        else if (name === "codex") {
            const hookName = process.platform === "win32" ? "session-start-codex.cmd" : "session-start-codex.sh";
            const hookPath = join(root, "bin", hookName);
            console.log(`copy the hook wrapper → ${hookPath}${process.platform === "win32" ? "" : " (chmod 755)"}`);
            console.log(`~/.codex/hooks.json — add one SessionStart hook group (an old agent-memory block in config.toml is migrated off, foreign tables kept):`);
            console.log(JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: hookPath }] }] } }, null, 2));
            console.log(`~/.codex/AGENTS.md — upsert the shared-instruction block (same text as claude-code, wrapped in #-comment markers)`);
            console.log(`~/.codex/prompts/memory.md — write the /memory audit prompt (calls: "${nodeBin()}" "${join(root, "bin", "cli.js")}" audit)`);
            console.log(`after install: approve the session-start hook once via /hooks in the codex TUI (trust-gated)`);
        }
        else if (name === "opencode") {
            console.log(`copy the plugin → ~/.config/opencode/plugins/agent-memory.ts`);
            console.log(`(the plugin registers the memory tools and injects the session-start memory context via the agent-memory CLI at ${join(root, "bin", "cli.js")})`);
        }
        else if (name === "antigravity") {
            console.log(`~/.gemini/config/hooks.json — upsert the "agent-memory" hook group (SessionStart, PreInvocation, PostToolUse on run_command, Stop):`);
            console.log(JSON.stringify({ "agent-memory": antigravity.hookSpec(root) }, null, 2));
            console.log(`create ~/.gemini/config/skills/agent-memory-audit/SKILL.md — audit skill running: "${nodeBin()}" "${join(root, "bin", "cli.js")}" audit`);
            console.log(`~/.gemini/GEMINI.md — upsert the shared-instruction block (same text as claude-code, wrapped in HTML comment markers)`);
        }
        else {
            console.log(`(no print plan for ${name})`);
        }
        if (mcp) {
            const preview = previewMcpWiring(name, root);
            if (preview)
                console.log(preview);
        }
    }
}
export async function runInit(opts) {
    const root = homeRoot();
    // 0. Refuse shell/TOML-unsafe home roots: the root is baked into quoted
    // shell command strings and TOML basic strings; $, backticks, double
    // quotes, backslashes and control characters would break (or execute!) in the wired hooks.
    const unsafe = process.platform === "win32" ? /[$`"\x00-\x1f\x7f]/ : /[$`"\\\x00-\x1f\x7f]/;
    if (unsafe.test(root)) {
        console.error(`AGENT_MEMORY_HOME contains shell/TOML-unsafe characters ($, backtick, double quote, backslash, or control character): ${root} — refusing to install. Choose a plain path.`);
        return 2;
    }
    // 1. A corrupt manifest aborts BEFORE any side effect — an aborted init
    // must not leave half-applied migrations behind.
    const manifestState = loadManifestChecked(root);
    if (manifestState.status === "corrupt") {
        console.error(`manifest at ${manifestPath(root)} is corrupt — repair or delete it, then re-run init`);
        return 1;
    }
    // 2. Print mode: report what install WOULD do — write NOTHING (no
    // migration, no bin copy, no manifest) and resolve harnesses without
    // prompts.
    if (opts.print) {
        const resolved = resolveHarnessesForPrint(opts.harnesses);
        if (typeof resolved === "string") {
            console.error(resolved);
            return 2;
        }
        if (resolved.includes("claude-code"))
            previewLegacyHomes();
        printPlan(resolved, root, opts.mcp);
        return 0;
    }
    // 3. Resolve the harness list: flag > interactive pick over detected. This
    // comes before the migration: an init that installs nothing must move nothing.
    const resolved = await resolveHarnesses(opts);
    if (typeof resolved === "string") {
        console.error(resolved);
        return 2;
    }
    const names = resolved;
    if (names.length === 0) {
        console.log("no harnesses selected — nothing to do");
        return 0;
    }
    // 4. Adopt legacy memory homes, so install sees the final layout. They are the
    // folders Claude Code keeps its own auto memory in: unless Claude Code gets
    // wired to the shared home, moving them only takes its memory away (a separate
    // `agent-memory migrate` still can).
    if (names.includes("claude-code")) {
        const mig = migrateLegacyHomes();
        for (const m of mig.moved)
            console.log(`moved ${m.from} → ${m.to}`);
        for (const e of mig.errors)
            console.error(e);
        // A conflict leaves both homes alone and must not stop init: Claude Code
        // recreates its folder with the next thing it saves, and upgrades re-run init.
        if (mig.errors.length > mig.conflicts.length)
            return 1;
    }
    // 5. Ensure the cwd's memory home exists BEFORE wiring: the memory tool and
    // capture/handoff guard on its existence — without it fresh installs no-op
    // forever. Data, not wiring: deliberately NOT in the manifest (remove never
    // touches memory homes).
    const memoryHome = memoryHomeFor(process.cwd());
    mkdirSync(memoryHome, { recursive: true });
    console.log(`memory home for this project: ${memoryHome}`);
    if (opts.bootstrap) {
        const boot = bootstrapMemoryHome(memoryHome);
        if (boot.created.length > 0)
            console.log(`bootstrapped: ${boot.created.join(", ")}`);
    }
    // 6. The bin copy FIRST (adapters wire hooks that point into <root>/bin).
    copyBin(root);
    // 7. Install per harness; any adapter failure aborts init loudly. (A failed
    // adapter still persists its partial manifest record — see the adapters'
    // withManifestRecord — so `remove` can revert a partially-completed install.)
    for (const name of names) {
        const a = ADAPTERS.find((x) => x.name === name);
        try {
            const r = a.install({ root, yes: opts.yes, adoptLegacy: opts.adoptLegacy });
            for (const line of r.lines)
                console.log(`${name}: ${line}`);
            if (opts.mcp) {
                const mr = wireMcp(name, root);
                for (const line of mr.lines)
                    console.log(`${name}: ${line}`);
            }
        }
        catch (err) {
            console.error(`init failed while installing ${name}: ${err.message}`);
            return 1;
        }
    }
    // 8. Report. The manifest was saved by the adapters themselves. The codex
    // trust reminder is printed by the codex adapter itself — not repeated here.
    console.log(`agent-memory installed for: ${names.join(", ")} — home at ${root}`);
    return 0;
}
