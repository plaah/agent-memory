#!/usr/bin/env node
import { join, resolve } from "node:path";
import { auditDir, renderReport } from "./core/audit.js";
import { bootstrapMemoryHome } from "./core/bootstrap.js";
import { buildDistillPlan, consolidateLessons } from "./core/distill.js";
import { existingGlobalMemoryHome, existingMemoryHomeFor, homeRoot, memoryHomeFor } from "./core/paths.js";
import { appendFailure, consumePendingRecall, markResolved, writePendingRecall } from "./core/scratchpad.js";
import { findRecallAcross, renderRecall } from "./core/recall.js";
import { searchTopicsAcross } from "./core/search.js";
import { appendMemoryFile, readMemoryContext, readMemoryFile, writeMemoryFile } from "./core/store.js";
import { normalizeSignature, redact } from "./core/classify.js";
import { writeHandoff } from "./core/handoff.js";
import { fromAntigravityPostToolUse, fromAntigravityStop, fromAntigravitySuccess, fromClaudePostToolUseFailure, fromClaudeSessionEnd } from "./core/payloads.js";
import { migrateLegacyHomes } from "./core/migrate.js";
import { debugTrace, readDebugTail } from "./core/debug.js";
import { runInit } from "./commands/init.js";
import { runRemove } from "./commands/remove.js";
import { runDoctor, runStatus } from "./commands/doctor.js";
import { runMcpServer } from "./mcp/server.js";
import { packageVersion } from "./core/version.js";
import { printMcpConfig } from "./mcp/config.js";
const RECALL_LIMIT = 2;
const SEARCH_LIMIT = 10;
function memoryDirsFor(cwd) {
    return [existingMemoryHomeFor(cwd), existingGlobalMemoryHome()].filter((d) => Boolean(d));
}
/** Claude Code replaces hook output longer than this with a 2,000-character preview. */
const HOOK_OUTPUT_LIMIT = 10_000;
/**
 * The context the MCP `memory_context` tool returns, then the audit of project +
 * global memory. In this order, and with the audit cut to the space that is left:
 * a long list of stale files must not push the memory itself out of the session.
 */
export function renderSessionMemory(cwd) {
    const reports = [];
    for (const dir of memoryDirsFor(cwd)) {
        const result = auditDir(dir);
        if (result)
            reports.push(renderReport(dir, result.report, result.fileCount));
    }
    if (reports.length === 0)
        return null;
    const memory = readMemoryContext(cwd).rendered;
    // what else goes out: the blank line in between, and the newline console.log adds
    const room = HOOK_OUTPUT_LIMIT - memory.length - "\n\n".length - "\n".length;
    const audit = fitLines(reports.join("\n\n"), room);
    return audit ? `${memory}\n\n${audit}` : memory;
}
/** As many whole lines as fit in `max` characters, and how many were left out. */
function fitLines(text, max) {
    if (text.length <= max)
        return text;
    const lines = text.split("\n");
    const note = (kept) => `   … ${lines.length - kept} more line(s); run the memory audit for the full list`;
    let kept = 0;
    let used = 0;
    while (used + lines[kept].length + 1 + note(kept + 1).length <= max)
        used += lines[kept++].length + 1;
    return kept > 0 ? [...lines.slice(0, kept), note(kept)].join("\n") : "";
}
function runAudit(dir, json) {
    const result = auditDir(dir);
    if (!result) {
        console.error(`cannot read ${dir}`);
        return 2;
    }
    if (json)
        console.log(JSON.stringify({ dir, ...result.report }));
    else
        console.log(renderReport(dir, result.report, result.fileCount));
    const problems = result.report.report.filter((f) => f.issues.length > 0).length + result.report.indexProblems.length;
    return problems > 0 ? 1 : 0;
}
function objectKeys(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.keys(v)
        : undefined;
}
function summarizeFailure(ev) {
    return {
        harness: ev.harness,
        sessionId: ev.sessionId,
        tool: ev.tool,
        isError: ev.isError,
        exitCode: ev.exitCode,
        command: ev.command,
        outputTail: ev.outputTail,
    };
}
function extractAntigravityCwd(input) {
    if (typeof input.cwd === "string" && input.cwd)
        return input.cwd;
    if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0]) {
        return input.workspacePaths[0];
    }
    return process.cwd();
}
export async function readStdin() {
    // A TTY stdin (manual `agent-memory session-start-codex` invocation) never
    // delivers EOF — reading it would hang forever. Fail open on empty input.
    if (process.stdin.isTTY)
        return "";
    const chunks = [];
    for await (const c of process.stdin)
        chunks.push(c);
    return Buffer.concat(chunks).toString("utf-8");
}
async function main() {
    const argv = [];
    for (const a of process.argv.slice(2)) {
        if (a.startsWith("--home=")) {
            const v = a.slice("--home=".length);
            if (v)
                process.env.AGENT_MEMORY_HOME = v;
        }
        else {
            argv.push(a);
        }
    }
    const [cmd = "help", ...args] = argv;
    const json = args.includes("--json");
    switch (cmd) {
        case "audit": {
            const dir = args.find((a) => !a.startsWith("--")) ?? existingMemoryHomeFor(process.cwd()) ?? memoryHomeFor(process.cwd());
            return runAudit(dir, json);
        }
        case "bootstrap": {
            const arg = args.find((a) => !a.startsWith("--"));
            const cwd = arg ? resolve(arg) : process.cwd();
            const result = bootstrapMemoryHome(memoryHomeFor(cwd));
            if (json) {
                console.log(JSON.stringify(result));
            }
            else {
                console.log(`memory home: ${result.dir}`);
                if (result.created.length > 0)
                    console.log(`created: ${result.created.join(", ")}`);
                if (result.skipped.length > 0)
                    console.log(`skipped: ${result.skipped.join(", ")}`);
            }
            return 0;
        }
        case "distill": {
            const arg = args.find((a) => !a.startsWith("--"));
            const cwd = arg ? resolve(arg) : process.cwd();
            const dir = existingMemoryHomeFor(cwd) ?? memoryHomeFor(cwd);
            if (args.includes("--apply")) {
                const res = consolidateLessons(dir);
                if (json) {
                    console.log(JSON.stringify({ dir, ...res }));
                }
                else if (res.added.length === 0) {
                    console.log(`no lessons consolidated in ${dir} (${res.skippedReason ?? "none"})`);
                }
                else {
                    console.log(`consolidated ${res.added.length} lesson(s) into ${res.file} (total: ${res.total}, evicted: ${res.evicted})`);
                }
                return 0;
            }
            const stubs = buildDistillPlan(dir);
            if (json) {
                console.log(JSON.stringify({ dir, stubs }));
            }
            else if (stubs.length === 0) {
                console.log(`no lesson candidates found in ${dir}`);
            }
            else {
                for (const s of stubs) {
                    console.log(`=== ${s.filename} ===`);
                    console.log(`Index: ${s.indexLine}`);
                    console.log(s.markdown);
                }
            }
            return 0;
        }
        case "migrate": {
            const r = migrateLegacyHomes();
            for (const m of r.moved)
                console.log(`moved ${m.from} → ${m.to}`);
            for (const e of r.errors)
                console.error(e);
            return r.errors.length > 0 ? 1 : 0;
        }
        case "session-start": {
            // No process.env.PWD fallback: a stale/symlink-divergent PWD slugs
            // differently from the real cwd → silent no-memory sessions.
            const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
            const body = renderSessionMemory(cwd);
            if (body)
                console.log(body);
            debugTrace("session-start", {
                harness: "claude-code",
                cwd,
                note: body ? "emitted session memory" : "no memory home",
            });
            return 0;
        }
        case "session-start-codex": {
            try {
                const raw = await readStdin();
                const parsed = JSON.parse(raw);
                const input = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
                const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
                const body = renderSessionMemory(cwd);
                if (body) {
                    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: body } }));
                }
                debugTrace("session-start-codex", {
                    harness: "codex",
                    keys: objectKeys(parsed),
                    cwd,
                    note: body ? "emitted additionalContext" : "no memory home",
                });
            }
            catch (err) {
                debugTrace("session-start-codex", { harness: "codex", note: `error: ${err?.message ?? "unknown"}` });
            }
            return 0;
        }
        case "session-start-antigravity": {
            let out = "{}";
            try {
                const raw = await readStdin();
                const parsed = raw ? JSON.parse(raw) : {};
                const input = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
                const cwd = extractAntigravityCwd(input);
                const body = renderSessionMemory(cwd);
                if (body) {
                    out = JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: body } }] });
                }
                debugTrace("session-start-antigravity", {
                    harness: "antigravity",
                    keys: objectKeys(parsed),
                    cwd,
                    note: body ? "emitted injectSteps" : "no memory home",
                });
            }
            catch (err) {
                debugTrace("session-start-antigravity", { harness: "antigravity", note: `error: ${err?.message ?? "unknown"}` });
            }
            console.log(out);
            return 0;
        }
        case "pre-invocation-antigravity": {
            let out = "{}";
            try {
                const raw = await readStdin();
                const parsed = raw ? JSON.parse(raw) : {};
                const keys = objectKeys(parsed);
                const input = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
                const cwd = extractAntigravityCwd(input);
                const dir = existingMemoryHomeFor(cwd);
                if (!dir) {
                    debugTrace("pre-invocation-antigravity", { harness: "antigravity", keys, cwd, note: "no memory home" });
                }
                else {
                    const conversationId = typeof input.conversationId === "string" && input.conversationId
                        ? input.conversationId
                        : "unknown";
                    const msg = consumePendingRecall(dir, conversationId);
                    if (msg) {
                        out = JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: msg } }] });
                        debugTrace("pre-invocation-antigravity", { harness: "antigravity", keys, cwd, note: "injected pending recall" });
                    }
                    else {
                        debugTrace("pre-invocation-antigravity", { harness: "antigravity", keys, cwd, note: "no pending recall" });
                    }
                }
            }
            catch (err) {
                debugTrace("pre-invocation-antigravity", { harness: "antigravity", note: `error: ${err?.message ?? "unknown"}` });
            }
            console.log(out);
            return 0;
        }
        case "capture": {
            // Failure-shaped events only (spec §2.1): the filter runs before any I/O.
            const isAntigravity = args.includes("--harness=antigravity");
            const isClaudeCode = args.includes("--harness=claude-code");
            const harness = isClaudeCode ? "claude-code" : isAntigravity ? "antigravity" : "direct";
            try {
                const raw = await readStdin();
                if (!raw) {
                    debugTrace("capture", { harness, note: "empty stdin" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const parsed = JSON.parse(raw);
                const keys = objectKeys(parsed);
                let ev = parsed;
                if (isClaudeCode) {
                    const mapped = fromClaudePostToolUseFailure(parsed);
                    if (!mapped) {
                        debugTrace("capture", { harness, keys, mapped: null, note: "not failure-shaped" });
                        return 0; // not failure-shaped → nothing to capture
                    }
                    ev = mapped;
                }
                else if (isAntigravity) {
                    const succ = fromAntigravitySuccess(parsed);
                    if (succ) {
                        const dir = existingMemoryHomeFor(succ.cwd || process.cwd());
                        const resolved = dir ? markResolved(dir, succ.sessionId, succ.command, succ.ts) : false;
                        debugTrace("capture", {
                            harness: succ.harness,
                            keys,
                            cwd: succ.cwd,
                            mapped: {
                                harness: succ.harness,
                                sessionId: succ.sessionId,
                                command: succ.command,
                                cwd: succ.cwd,
                            },
                            note: !dir
                                ? "no memory home"
                                : resolved
                                    ? "resolved open failure"
                                    : "success (no matching open failure)",
                        });
                        console.log("{}");
                        return 0;
                    }
                    const mapped = fromAntigravityPostToolUse(parsed);
                    if (!mapped) {
                        debugTrace("capture", { harness, keys, mapped: null, note: "not failure-shaped" });
                        console.log("{}");
                        return 0;
                    }
                    ev = mapped;
                }
                const mappedSummary = summarizeFailure(ev);
                const evHarness = ev.harness || harness;
                if (!ev.isError && (ev.exitCode ?? 0) === 0) {
                    debugTrace("capture", { harness: evHarness, keys, cwd: ev.cwd, mapped: mappedSummary, note: "not failure-shaped" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const cwd = ev.cwd || process.cwd();
                const dir = existingMemoryHomeFor(cwd);
                if (!dir) {
                    debugTrace("capture", { harness: evHarness, keys, cwd: ev.cwd, mapped: mappedSummary, note: "no memory home" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const res = appendFailure(dir, ev);
                // REDACT FIRST: identical string to the stored scratchpad signature.
                let recallMsg = null;
                if (res.appended) {
                    const sig = normalizeSignature(redact(ev.outputTail));
                    recallMsg = renderRecall(findRecallAcross(memoryDirsFor(cwd), sig, { maxHits: RECALL_LIMIT }));
                }
                if (isAntigravity) {
                    if (recallMsg)
                        writePendingRecall(dir, ev.sessionId, recallMsg);
                    debugTrace("capture", {
                        harness: evHarness,
                        keys,
                        cwd: ev.cwd,
                        mapped: mappedSummary,
                        note: res.appended
                            ? (recallMsg ? "appended failure + queued recall" : "appended failure")
                            : `skipped append (${res.reason ?? "unknown"})`,
                    });
                    console.log("{}");
                    return 0;
                }
                if (recallMsg) {
                    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: isClaudeCode ? "PostToolUseFailure" : "PostToolUse", additionalContext: recallMsg } }));
                }
                const recalled = Boolean(recallMsg);
                debugTrace("capture", {
                    harness: evHarness,
                    keys,
                    cwd: ev.cwd,
                    mapped: mappedSummary,
                    note: res.appended
                        ? (recalled ? "appended failure + emitted recall" : "appended failure")
                        : `skipped append (${res.reason ?? "unknown"})`,
                });
            }
            catch (err) {
                debugTrace("capture", { harness, note: `error: ${err?.message ?? "unknown"}` });
                if (isAntigravity)
                    console.log("{}");
            }
            return 0;
        }
        case "handoff": {
            const isAntigravity = args.includes("--harness=antigravity");
            const isClaudeCode = args.includes("--harness=claude-code");
            const harness = isClaudeCode ? "claude-code" : isAntigravity ? "antigravity" : "direct";
            try {
                const raw = await readStdin();
                if (!raw) {
                    debugTrace("handoff", { harness, note: "empty stdin" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const parsed = JSON.parse(raw);
                const keys = objectKeys(parsed);
                const input = isClaudeCode
                    ? fromClaudeSessionEnd(parsed)
                    : isAntigravity
                        ? fromAntigravityStop(parsed)
                        : parsed;
                if (!input) {
                    debugTrace("handoff", { harness, keys, mapped: null, note: "mapped to null" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const inHarness = input.harness || harness;
                const dir = existingMemoryHomeFor(input.cwd || process.cwd());
                if (!dir) {
                    debugTrace("handoff", { harness: inHarness, keys, cwd: input.cwd, mapped: input, note: "no memory home" });
                    if (isAntigravity)
                        console.log("{}");
                    return 0;
                }
                const file = writeHandoff(dir, input);
                let consolidated = 0;
                if (file) {
                    try {
                        consolidated = consolidateLessons(dir, { respectEnv: true }).added.length;
                    }
                    catch { /* fail open */ }
                }
                debugTrace("handoff", {
                    harness: inHarness,
                    keys,
                    cwd: input.cwd,
                    mapped: input,
                    note: file
                        ? `wrote ${file}${consolidated > 0 ? ` (+${consolidated} consolidated)` : ""}`
                        : "no failures to hand off",
                });
                if (isAntigravity)
                    console.log("{}");
                else if (file)
                    console.log(file);
            }
            catch (err) {
                debugTrace("handoff", { harness, note: `error: ${err?.message ?? "unknown"}` });
                if (isAntigravity)
                    console.log("{}");
            }
            return 0;
        }
        case "init": {
            const harnessesFlag = args.find((a) => a.startsWith("--harnesses="));
            const harnesses = harnessesFlag
                ? harnessesFlag.slice("--harnesses=".length).split(",").map((s) => s.trim()).filter(Boolean)
                : undefined;
            return runInit({
                harnesses,
                yes: args.includes("--yes"),
                print: args.includes("--print"),
                adoptLegacy: args.includes("--adopt-legacy"),
                bootstrap: args.includes("--bootstrap"),
                mcp: args.includes("--mcp"),
            });
        }
        case "remove": {
            const harnessesFlag = args.find((a) => a.startsWith("--harnesses="));
            const harnesses = harnessesFlag
                ? harnessesFlag.slice("--harnesses=".length).split(",").map((s) => s.trim()).filter(Boolean)
                : undefined;
            return runRemove({ harnesses, purgeHome: args.includes("--purge-home"), iKnow: args.includes("--i-know") });
        }
        case "doctor": {
            return runDoctor({ json });
        }
        case "status": {
            // Text-only by design: status is the human one-liner.
            return runStatus();
        }
        case "now": {
            const text = args.filter((a) => !a.startsWith("--")).join(" ").trim();
            if (!text) {
                console.error('usage: agent-memory now "<text>" [--cwd=<path>] [--replace] [--json]');
                return 1;
            }
            const cwdFlag = args.find((a) => a.startsWith("--cwd="))?.slice(6);
            const cwd = cwdFlag ? resolve(cwdFlag) : process.cwd();
            const r = args.includes("--replace")
                ? writeMemoryFile(cwd, {
                    file: "NOW.md",
                    content: `---\nname: NOW\ndescription: "Current project state digest"\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n---\n\n# Current State\n\n${text}\n`,
                })
                : appendMemoryFile(cwd, { file: "NOW.md", content: `- ${text}\n` });
            console.log(json ? JSON.stringify({ dir: r.dir, file: r.file, bytes: r.bytes, modifiedDate: r.modifiedDate }) : join(r.dir, r.file));
            return 0;
        }
        case "remember": {
            const [rawTopic, ...rest] = args.filter((a) => !a.startsWith("--"));
            const text = rest.join(" ").trim();
            const slug = rawTopic?.replace(/\.md$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ?? "";
            if (!slug || !text) {
                console.error('usage: agent-memory remember <topic> "<text>" [--scope=project|global] [--cwd=<path>] [--json]');
                return 1;
            }
            const cwdFlag = args.find((a) => a.startsWith("--cwd="))?.slice(6);
            const cwd = cwdFlag ? resolve(cwdFlag) : process.cwd();
            const scope = args.find((a) => a.startsWith("--scope="))?.slice(8) === "global" ? "global" : "project";
            const file = `${slug}.md`;
            const title = slug.replace(/(^|-)([a-z0-9])/g, (_, s, c) => (s ? " " : "") + c.toUpperCase());
            const hook = text.replace(/\s+/g, " ").slice(0, 80);
            const r = readMemoryFile(cwd, file, scope)
                ? appendMemoryFile(cwd, { file, scope, content: `\n${text}\n` })
                : writeMemoryFile(cwd, {
                    file,
                    scope,
                    content: `---\nname: ${slug}\ndescription: ${JSON.stringify(hook)}\ntags:\n  - type/reference\nmetadata:\n  node_type: memory\n  type: reference\n---\n\n# ${title}\n\n${text}\n`,
                    indexLine: `- [${title}](${file}) — ${hook}. Read when: working on ${title.toLowerCase()}.`,
                });
            console.log(json ? JSON.stringify({ dir: r.dir, file: r.file, bytes: r.bytes, modifiedDate: r.modifiedDate }) : join(r.dir, r.file));
            return 0;
        }
        case "search": {
            const query = args.filter((a) => !a.startsWith("--")).join(" ");
            const dirs = memoryDirsFor(process.cwd());
            if (dirs.length === 0 || !query)
                return 0; // advisory: no home / no query → nothing, exit 0
            for (const h of searchTopicsAcross(dirs, query, { limit: SEARCH_LIMIT })) {
                console.log(`${h.file}: ${h.line}`);
            }
            return 0;
        }
        case "debug-tail": {
            const linesFlag = args.find((a) => a.startsWith("--lines="));
            const parsedLines = linesFlag ? Number.parseInt(linesFlag.slice("--lines=".length), 10) : 50;
            const count = Number.isFinite(parsedLines) && parsedLines >= 0 ? parsedLines : 50;
            const tail = readDebugTail(count);
            if (json)
                console.log(JSON.stringify(tail));
            else
                for (const line of tail)
                    console.log(line);
            return 0;
        }
        case "mcp": {
            if (args.includes("--print-config")) {
                console.log(JSON.stringify(printMcpConfig(homeRoot()), null, 2));
                return 0;
            }
            const cwdFlag = args.find((a) => a.startsWith("--cwd="));
            const defaultCwd = cwdFlag && cwdFlag.length > "--cwd=".length
                ? resolve(cwdFlag.slice("--cwd=".length))
                : process.cwd();
            return runMcpServer({ defaultCwd });
        }
        case "help":
        case "--help":
        case "-h": {
            console.log([
                "usage: agent-memory <command> [flags]",
                "",
                "commands:",
                "  init        Wire harnesses (--harnesses=a,b, --yes, --print, --bootstrap, --mcp)",
                "  doctor      Check memory hygiene and harness wiring (--json)",
                "  status      One-line health status",
                "  audit       Run standalone markdown hygiene audit [memory-home] (--json)",
                "  bootstrap   Scaffold MEMORY.md and NOW.md [cwd] (--json)",
                "  now         Append or replace NOW.md digest <text> [--cwd=<path>] [--replace] [--json]",
                "  remember    Save or append a topic note <topic> <text> [--scope=project|global] [--cwd=<path>] [--json]",
                "  search      Multi-term AND search across project and global topics <terms>",
                "  distill     Surface recurring failure signatures as topic stubs [cwd] (--json)",
                "  mcp         Start stdio MCP server (--cwd=<path>, --print-config)",
                "  migrate     Move legacy ~/.claude/projects/*/memory homes into shared root",
                "  debug-tail  Tail redacted hook traces (--lines=N, --json)",
                "  remove      Un-wire harnesses (--harnesses=a,b, --purge-home)",
                "",
                "flags:",
                "  -h, --help     Show this help message",
                "  -v, --version  Show package version",
            ].join("\n"));
            return 0;
        }
        case "--version":
        case "-v": {
            console.log(packageVersion());
            return 0;
        }
        default:
            console.error(`unknown command: ${cmd}`);
            return 2;
    }
}
// Set exitCode instead of calling process.exit(): process.exit can truncate
// piped stdout (the codex hook's JSON line is piped) because it does not wait
// for outstanding async writes to drain.
main().then((code) => { process.exitCode = code; }, (err) => { console.error(err.message); process.exitCode = 2; });
