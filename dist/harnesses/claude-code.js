import { copyFileSync, existsSync, mkdirSync, rmSync, } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MARKER_TAG, markers, markerSet, hasMarkedBlock, upsertMarkedBlock, exciseAllMarkedBlocks, exciseLegacyBlocks, } from "../core/marked.js";
import { instructionText } from "../core/instructions.js";
import { nodeBin } from "../core/nodebin.js";
import { atomicWriteFileSync } from "../core/fsutil.js";
import { backupOnce, readRequiredText, strayMemoryPaths, strayPathsCheck, readText, recordEdit, recordFile, withManifestRecord } from "../core/adapter-kit.js";
const HARNESS_KEY = "claude-code";
/** Marker sets: the current agent-memory tag plus the legacy harness-memory alias. */
const MD_MARKERS = markerSet("html");
/** Patterns identifying our hook entries (matches both new --home= and legacy formats, / or \). */
const HOOK_SIGNATURE = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+session-start(?:\s|$)/;
const CAPTURE_SIGNATURE = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+capture(?:\s|$)/;
const HANDOFF_SIGNATURE = /bin[/\\]cli\.js"(?:\s+--home="[^"]*")?\s+handoff(?:\s|$)/;
/** Substring identifying the legacy pi cli.ts hook entries we adopt over. */
const LEGACY_SIGNATURE = "extensions/memory/cli.ts";
export function detect() {
    return existsSync(join(homedir(), ".claude"));
}
function settingsPath() {
    return join(homedir(), ".claude", "settings.json");
}
function commandFilePath() {
    return join(homedir(), ".claude", "commands", "memory-audit.md");
}
function claudeMdPath() {
    return join(homedir(), ".claude", "CLAUDE.md");
}
export function commandString(root) {
    return hookCommand(root, "session-start");
}
export function captureCommandString(root) {
    return hookCommand(root, "capture --harness=claude-code");
}
export function handoffCommandString(root) {
    return hookCommand(root, "handoff --harness=claude-code");
}
/** Every hook group init adds to settings.json; `init --print` shows the same. */
export function hookSpec(root) {
    return {
        SessionStart: { hooks: [{ type: "command", command: commandString(root) }] },
        PostToolUseFailure: { matcher: "Bash|PowerShell", hooks: [{ type: "command", command: captureCommandString(root) }] },
        SessionEnd: { hooks: [{ type: "command", command: handoffCommandString(root) }] },
    };
}
function hookCommand(root, sub) {
    // Quote the paths (the home root and node may contain spaces) AND bake the
    // home root via --home= + the node BINARY into the command: works identically
    // in sh, zsh, cmd.exe, and PowerShell without shell-specific env syntax.
    return `"${nodeBin()}" "${join(root, "bin", "cli.js")}" --home="${root}" ${sub}`;
}
function auditCommandText(root) {
    return `---
description: Run the agent-memory health audit and fix flagged files
allowed-tools: Bash(node:*)
---

Run the shared-memory health audit from any directory:

\`\`\`bash
"${nodeBin()}" "${join(root, "bin", "cli.js")}" audit
\`\`\`

Exit 0 = healthy. If it exits 1, it lists flagged files. Fix each flagged file
per the frontmatter standard in the shared-memory instructions (update
\`metadata.modified\`, fix frontmatter, repair MEMORY.md pointers, re-date
explicitly-still-valid files), then re-run the audit until it exits 0.
`;
}
/** All command strings inside a SessionStart group list (tolerates junk shapes). */
export function commandsIn(sessionStart) {
    if (!Array.isArray(sessionStart))
        return [];
    return sessionStart.flatMap((g) => {
        const hooks = g?.hooks;
        if (!Array.isArray(hooks))
            return [];
        return hooks.map((h) => (h && typeof h === "object" && typeof h.command === "string" ? h.command : ""));
    });
}
function isLegacyEntry(h) {
    return typeof h.command === "string" && h.command.includes(LEGACY_SIGNATURE);
}
function entryWith(signature) {
    return (h) => typeof h.command === "string" && signature.test(h.command);
}
/**
 * Rewire one hook event array in place: drop legacy entries, drop empty
 * groups, REWRITE stale-shape entries of ours (command !== cmd — e.g. an old
 * no-env command or a command baked with a previous root) to the current cmd
 * IN PLACE (preserving group position), and append newGroup only when no
 * entry of ours exists anywhere. This is what makes the documented
 * remediation ("re-run init after changing AGENT_MEMORY_HOME") actually
 * re-bake the hook command. Returns true if anything changed.
 */
function rewireEvent(settings, event, cmd, signature, newGroup) {
    const hooks = settings.hooks;
    const raw = hooks[event];
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
        // A non-array event value (e.g. a single user hook group object) would be
        // silently destroyed by the array rewrite below — and remove() could
        // never restore it.
        throw new Error(`agent-memory: settings.json has a non-array "hooks.${event}" value (type: ${Array.isArray(raw) ? "array" : typeof raw}); refusing to auto-wire. Fix or remove the "${event}" key in ${settingsPath()} and re-run install.`);
    }
    const groups = (Array.isArray(raw) ? raw : []);
    const isOurEntry = entryWith(signature);
    // Remove legacy entries (adoption); rewrite stale-shape entries of ours to
    // the current cmd in place (dedupe = never more than one) and keep every
    // other hook untouched.
    const cleaned = [];
    let wired = false;
    for (const g of groups) {
        // Non-conforming entries (strings, null, groups without a hooks array)
        // pass through UNCHANGED — only legacy entries and our own rewire logic
        // may remove/merge anything.
        if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
            cleaned.push(g);
            continue;
        }
        let changed = false;
        const kept = g.hooks.flatMap((h) => {
            if (isLegacyEntry(h)) {
                changed = true;
                return [];
            }
            if (isOurEntry(h)) {
                wired = true;
                if (h.command !== cmd) {
                    // Stale shape (old no-env command, or baked with a different
                    // root): replace the command in place, preserving position
                    // and any other fields the entry carries.
                    changed = true;
                    return [{ ...h, command: cmd }];
                }
            }
            return [h];
        });
        if (kept.length > 0)
            cleaned.push(changed ? { ...g, hooks: kept } : g);
    }
    if (!wired)
        cleaned.push(newGroup);
    const next = JSON.stringify(cleaned) !== JSON.stringify(groups) ? cleaned : groups;
    hooks[event] = next;
    return next !== groups;
}
/** Drop our entries from one event, and the groups that leaves empty; everything else stays verbatim. */
function dropOurEntries(hooks, event, signature) {
    if (!Array.isArray(hooks[event]))
        return false;
    const groups = hooks[event];
    const isOurEntry = entryWith(signature);
    const hasOurs = (g) => Boolean(g) && typeof g === "object" && Array.isArray(g.hooks) && g.hooks.some(isOurEntry);
    if (!groups.some(hasOurs))
        return false;
    hooks[event] = groups.flatMap((g) => {
        if (!hasOurs(g))
            return [g];
        const kept = g.hooks.filter((h) => !isOurEntry(h));
        return kept.length > 0 ? [{ ...g, hooks: kept }] : [];
    });
    return true;
}
function wireSettings(ctx) {
    const p = settingsPath();
    let settings = {};
    if (existsSync(p)) {
        let parsed;
        try {
            parsed = JSON.parse(readText(p) ?? "");
        }
        catch {
            ctx.lines.push(`warn: unparseable ${p}; leaving untouched`);
            return;
        }
        // A parseable but non-object top level (e.g. `[1,2,3]`, `42`, `"str"`)
        // would be mutated and then silently dropped by JSON.stringify's
        // array/primitive handling — claiming success while wiring nothing.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`agent-memory: ${p} does not contain a JSON object at the top level (type: ${Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed}); refusing to auto-wire. Fix the file and re-run install.`);
        }
        settings = parsed;
    }
    const rawHooks = settings.hooks;
    if (rawHooks !== undefined && rawHooks !== null && (typeof rawHooks !== "object" || Array.isArray(rawHooks))) {
        // A primitive/array "hooks" value cannot hold our group without being
        // replaced (which would drop the user's data). Install may fail loudly.
        throw new Error(`agent-memory: settings.json has a non-object "hooks" value (type: ${Array.isArray(rawHooks) ? "array" : typeof rawHooks}); refusing to auto-wire. Fix or remove the "hooks" key in ${settingsPath()} and re-run install.`);
    }
    settings.hooks ??= {};
    const spec = hookSpec(ctx.root);
    // All must run (no short-circuit): each event is rewired independently.
    const changed = [
        rewireEvent(settings, "SessionStart", commandString(ctx.root), HOOK_SIGNATURE, spec.SessionStart),
        rewireEvent(settings, "PostToolUseFailure", captureCommandString(ctx.root), CAPTURE_SIGNATURE, spec.PostToolUseFailure),
        rewireEvent(settings, "SessionEnd", handoffCommandString(ctx.root), HANDOFF_SIGNATURE, spec.SessionEnd),
        dropOldCaptureHook(settings.hooks),
    ].some(Boolean);
    if (!changed)
        return; // byte-identical: skip write
    const backupPath = backupOnce(ctx, p, "edit");
    mkdirSync(join(homedir(), ".claude"), { recursive: true });
    atomicWriteFileSync(p, JSON.stringify(settings, null, 2) + "\n");
    recordEdit(ctx, p, "json", backupPath);
}
/** Up to 0.5.0 capture ran on PostToolUse, which never sees a failure and delayed every Bash call. */
function dropOldCaptureHook(hooks) {
    if (!dropOurEntries(hooks, "PostToolUse", CAPTURE_SIGNATURE))
        return false;
    if (hooks.PostToolUse.length === 0)
        delete hooks.PostToolUse;
    return true;
}
function unwireSettings(ctx) {
    const p = settingsPath();
    if (!existsSync(p))
        return;
    let settings;
    try {
        const parsed = JSON.parse(readText(p) ?? "");
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
            return; // nothing of ours can be wired there
        settings = parsed;
    }
    catch {
        ctx.lines.push(`warn: unparseable ${p}; leaving untouched`);
        return;
    }
    const hooks = settings.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
        return; // fail open
    // Touch ONLY our entries (command contains one of our hook signatures).
    // Never filter legacy or user entries on the remove path; never rewrite the
    // file when nothing of ours is present.
    let changed = false;
    for (const [event, signature] of [
        ["SessionStart", HOOK_SIGNATURE],
        ["PostToolUse", CAPTURE_SIGNATURE],
        ["PostToolUseFailure", CAPTURE_SIGNATURE],
        ["SessionEnd", HANDOFF_SIGNATURE],
    ]) {
        if (dropOurEntries(hooks, event, signature))
            changed = true;
    }
    if (!changed)
        return;
    atomicWriteFileSync(p, JSON.stringify(settings, null, 2) + "\n");
    ctx.lines.push(`edit(json): ${p}`);
}
// ---------------------------------------------------------------------------
// install / remove / checks
// ---------------------------------------------------------------------------
export function install(o) {
    return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
        // 1. settings.json hook
        wireSettings(ctx);
        // 2. commands/memory-audit.md — ALWAYS (over)write so a pre-existing or
        // user-edited command file is self-healed to the ported text. A
        // pre-existing user file is backed up first (backupOnce) and the backup
        // recorded in the manifest so remove() can restore it (mirrors the codex
        // prompts/memory.md handling).
        const cmdFile = commandFilePath();
        const cmdBackup = backupOnce(ctx, cmdFile, "file");
        mkdirSync(join(homedir(), ".claude", "commands"), { recursive: true });
        atomicWriteFileSync(cmdFile, auditCommandText(ctx.root));
        recordFile(ctx, cmdFile, cmdBackup);
        // 3. CLAUDE.md marked block (instruction text baked with the concrete
        // root — global file). Blocks written by the pre-rename version
        // (harness-memory markers) are adopted over (excised) so a re-init
        // migrates them in place.
        const mdPath = claudeMdPath();
        const current = readRequiredText(mdPath);
        const adopted = exciseLegacyBlocks(current, MD_MARKERS);
        const m = markers(MARKER_TAG, "html");
        const want = instructionText(ctx.root).trim();
        const hasBlock = hasMarkedBlock(adopted, m);
        const blockMatches = hasBlock
            ? adopted
                .slice(adopted.indexOf(m.begin) + m.begin.length, adopted.indexOf(m.end, adopted.indexOf(m.begin)))
                .trim() === want
            : false;
        if (adopted === current && hasBlock && blockMatches) {
            ctx.lines.push(`ok: ${mdPath} block already up to date`);
        }
        else {
            const next = upsertMarkedBlock(adopted, m, instructionText(ctx.root));
            const backupPath = backupOnce(ctx, mdPath, "edit");
            mkdirSync(join(homedir(), ".claude"), { recursive: true });
            atomicWriteFileSync(mdPath, next);
            recordEdit(ctx, mdPath, "marked-block", backupPath);
        }
        for (const hit of strayMemoryPaths(mdPath, ctx.root, MD_MARKERS))
            ctx.lines.push(`warn: memory path outside the agent-memory block points elsewhere — ${hit}`);
    });
}
export function remove(o) {
    return withManifestRecord(o.root, HARNESS_KEY, (ctx) => {
        unwireSettings(ctx);
        const cmdFile = commandFilePath();
        // Only touch the command file when OUR manifest record lists it; when we
        // backed up a pre-existing user command, RESTORE the backup instead of
        // deleting (mirror of the codex prompt handling).
        const cmdEntry = ctx.record.files.find((f) => f.path === cmdFile);
        if (cmdEntry?.backupPath && existsSync(cmdEntry.backupPath)) {
            copyFileSync(cmdEntry.backupPath, cmdFile);
            ctx.lines.push(`restored: ${cmdFile} (from ${cmdEntry.backupPath})`);
        }
        else if (cmdEntry && existsSync(cmdFile)) {
            rmSync(cmdFile, { force: true });
            ctx.lines.push(`removed: ${cmdFile}`);
        }
        const mdPath = claudeMdPath();
        const current = readText(mdPath);
        if (current === null) {
            ctx.lines.push(`warn: cannot read ${mdPath} — leaving untouched`);
        }
        else if (current !== "") {
            // Excise the current-tag block AND the legacy harness-memory blocks
            // (the old CLI's markers) — remove must revert an old install too.
            const next = exciseAllMarkedBlocks(current, MD_MARKERS);
            if (next !== current) {
                atomicWriteFileSync(mdPath, next);
                ctx.lines.push(`edit(marked-block): ${mdPath}`);
            }
        }
        // Tombstone the harness record so a later reinstall takes FRESH backups
        // instead of trusting stale backupPaths.
        ctx.record.files = [];
        ctx.record.edits = [];
    });
}
export function checks(o) {
    const out = [];
    /** Read-only: parse settings and report whether OUR entry for `event` is wired. */
    function hookCheck(p, event, signature, name, missing) {
        if (!existsSync(p))
            return { name, ok: false, detail: `${p} does not exist` };
        const text = readText(p);
        if (text === null)
            return { name, ok: false, detail: `cannot read ${p}` };
        try {
            const s = JSON.parse(text);
            const ok = commandsIn(s.hooks?.[event]).some((c) => signature.test(c));
            return { name, ok, detail: ok ? undefined : missing };
        }
        catch (e) {
            return { name, ok: false, detail: `unparseable: ${e.message}` };
        }
    }
    // settings-hook
    {
        const p = settingsPath();
        let ok = false;
        let detail;
        if (!existsSync(p)) {
            detail = `${p} does not exist`;
        }
        else {
            const text = readText(p);
            if (text === null) {
                detail = `cannot read ${p}`;
            }
            else {
                try {
                    const s = JSON.parse(text);
                    // Match against the PARSED command strings, not JSON text — quoted
                    // commands contain literal quotes that JSON.stringify would escape.
                    const ssCmds = commandsIn(s.hooks?.SessionStart);
                    const ssCmd = ssCmds.find((c) => HOOK_SIGNATURE.test(c));
                    if (ssCmd) {
                        ok = true;
                        // a versioned node path (e.g. Homebrew Cellar) vanishes on upgrade and the hook then dies silently
                        const node = ssCmd.match(/^(?:AGENT_MEMORY_HOME="[^"]*" )?"([^"]+)"/)?.[1];
                        if (node && !existsSync(node)) {
                            ok = false;
                            detail = `node binary ${node} no longer exists — re-run init`;
                        }
                    }
                    else if (ssCmds.some((c) => c.includes(LEGACY_SIGNATURE)))
                        detail = "legacy pi cli.ts hook still wired";
                    else
                        detail = "session-start hook not wired";
                }
                catch (e) {
                    detail = `unparseable: ${e.message}`;
                }
            }
        }
        out.push({ name: "settings-hook", ok, detail });
    }
    // settings-hook-capture / settings-hook-handoff (read-only, same matcher rules)
    {
        const p = settingsPath();
        out.push(hookCheck(p, "PostToolUseFailure", CAPTURE_SIGNATURE, "settings-hook-capture", "PostToolUseFailure capture hook not wired — re-run init"));
        out.push(hookCheck(p, "SessionEnd", HANDOFF_SIGNATURE, "settings-hook-handoff", "SessionEnd handoff hook not wired"));
    }
    // command file
    {
        const p = commandFilePath();
        const ok = existsSync(p);
        out.push({ name: "command-file", ok, detail: ok ? undefined : `${p} missing` });
    }
    // CLAUDE.md block
    {
        const p = claudeMdPath();
        let ok = false;
        let detail;
        if (!existsSync(p))
            detail = `${p} does not exist`;
        else {
            const text = readText(p) ?? "";
            const m = markers(MARKER_TAG, "html");
            ok = text.includes(m.begin) && text.includes(m.end);
            if (ok) {
                const legacy = MD_MARKERS.slice(1).some((mm) => text.includes(mm.begin) && text.includes(mm.end));
                if (legacy)
                    detail = "legacy harness-memory block still present — re-run init to migrate";
            }
            else {
                detail = "agent-memory block missing";
            }
        }
        out.push({ name: "claude-md-block", ok, detail });
    }
    out.push(strayPathsCheck("claude-md-paths", strayMemoryPaths(claudeMdPath(), o.root, MD_MARKERS)));
    return out;
}
