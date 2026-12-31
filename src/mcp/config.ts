import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../core/fsutil.ts";
import { exciseMarkedBlock, hasDanglingBegin, hasMarkedBlock, markerIndex, markers, upsertMarkedBlock } from "../core/marked.ts";
import { nodeBin } from "../core/nodebin.ts";

export interface McpCheck { name: string; ok: boolean; detail?: string; warn?: boolean; }
export interface McpServerEntry { command: string; args: string[]; env: Record<string, string>; }
export interface OpencodeMcpEntry { type: "local"; command: string[]; environment: Record<string, string>; enabled: boolean; }

const KEY = "agent-memory";
const CODEX_MARKER = markers("agent-memory-mcp", "hash");
const JSON_TARGETS: Record<string, { rel: string[]; key: "mcpServers" | "mcp" }> = {
	antigravity: { rel: [".gemini", "antigravity", "mcp_config.json"], key: "mcpServers" },
	"claude-code": { rel: [".claude.json"], key: "mcpServers" },
	opencode: { rel: [".config", "opencode", "opencode.json"], key: "mcp" },
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const readText = (p: string): string | null => { try { return readFileSync(p, "utf-8"); } catch { return null; } };
const writeIfChanged = (p: string, cur: string, next: string): { lines: string[] } => {
	if (next === cur) return { lines: [`ok: ${p} mcp already up to date`] };
	mkdirSync(dirname(p), { recursive: true });
	atomicWriteFileSync(p, next);
	return { lines: [`edit(mcp): ${p}`] };
};

export const mcpServerEntry = (root: string): McpServerEntry => ({ command: nodeBin(), args: [join(root, "bin", "cli.js"), "mcp"], env: { AGENT_MEMORY_HOME: root } });
export const opencodeMcpEntry = (root: string): OpencodeMcpEntry => ({ type: "local", command: [nodeBin(), join(root, "bin", "cli.js"), "mcp"], environment: { AGENT_MEMORY_HOME: root }, enabled: true });
export const printMcpConfig = (root: string): { mcpServers: Record<string, McpServerEntry> } => ({ mcpServers: { [KEY]: mcpServerEntry(root) } });
export const escapeTomlString = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
const unescapeToml = (v: string): string => v.replace(/\\(["\\nrt])/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
export const codexMcpBlock = (root: string): string => {
	const e = mcpServerEntry(root);
	return `[mcp_servers.${KEY}]\ncommand = "${escapeTomlString(e.command)}"\nargs = [${e.args.map((a) => `"${escapeTomlString(a)}"`).join(", ")}]\n\n[mcp_servers.${KEY}.env]\nAGENT_MEMORY_HOME = "${escapeTomlString(root)}"`;
};

/** Split at table headers; comment lines above a header are not part of the table before it. */
const splitTables = (toml: string): string[] => toml.split(/\n(?=(?:[ \t]*#[^\n]*\n)*[ \t]*\[)/);
const OUR_TABLE = /^\s*\[mcp_servers\.["']?agent-memory["']?(?:\.env)?\]/;
/** Including the per-tool settings Codex keeps under our name: without `command` they are an invalid server. */
const OUR_TABLE_TREE = /^\s*\[mcp_servers\.["']?agent-memory["']?[.\]]/;

/**
 * Move tables we did not write from between our markers to above the block.
 * Codex adds tables (`codex mcp add`, `codex features enable`, hook trust) after
 * the last one, which is before our END comment: replacing or removing the block
 * as it stands would delete the user's own settings.
 */
function freeForeignTables(text: string): string {
	const start = markerIndex(text, CODEX_MARKER.begin);
	const end = start === -1 ? -1 : markerIndex(text, CODEX_MARKER.end, start);
	if (end === -1) return text;
	const foreign = splitTables(text.slice(start + CODEX_MARKER.begin.length, end)).filter((t) => !OUR_TABLE.test(t)).join("\n").trim();
	return foreign ? `${text.slice(0, start)}${foreign}\n\n${CODEX_MARKER.begin}\n${text.slice(end)}` : text;
}

/** What 0.5.0 left of our markers: a "-mcp" line and a "-mcp" glued to the last line. Codex cannot parse either. */
const CUT_BLOCK = /^-mcp(\r?\n)([\s\S]*?[^\r\n])-mcp$/gm;

/** Put cut markers back and keep one block (0.5.0 added another on every init). */
export function repairCodexBlock(text: string): string {
	let out = text.replace(CUT_BLOCK, `${CODEX_MARKER.begin}$1$2$1${CODEX_MARKER.end}`);
	if (out === text) return text;
	while (out.split(CODEX_MARKER.begin).length > 2) {
		const fewer = exciseMarkedBlock(freeForeignTables(out), CODEX_MARKER);
		if (fewer === out) break; // markers in an order we never write
		out = fewer;
	}
	return out;
}

function readJson(p: string) {
	const raw = readText(p);
	if (raw === null) return existsSync(p) ? { ok: false as const, err: `cannot read ${p}` } : { ok: true as const, raw: "", obj: {} as Record<string, unknown> };
	if (!raw.trim()) return { ok: true as const, raw, obj: {} as Record<string, unknown> };
	try {
		const v = JSON.parse(raw);
		return isObj(v) ? { ok: true as const, raw, obj: v } : { ok: false as const, err: `${p} top-level JSON is not an object`, notObj: true };
	} catch (e) {
		return { ok: false as const, err: `unparseable ${p}`, raw, parseErr: (e as Error).message };
	}
}

function editJson(harness: string, root?: string): { lines: string[] } {
	const { rel, key } = JSON_TARGETS[harness];
	const p = join(homedir(), ...rel);
	if (!root && !existsSync(p)) return { lines: [] };
	const r = readJson(p);
	if (!r.ok) return !root && r.notObj ? { lines: [] } : { lines: [`warn: ${r.err} — leaving untouched`] };
	const cur = r.obj[key];
	if (!root) {
		if (!isObj(cur) || !(KEY in cur)) return { lines: [] };
		const { [KEY]: _, ...rest } = cur;
		const nextObj = Object.keys(rest).length ? { ...r.obj, [key]: rest } : (({ [key]: __, ...o }) => o)(r.obj);
		atomicWriteFileSync(p, `${JSON.stringify(nextObj, null, 2)}\n`);
		return { lines: [`unwired(mcp): ${p}`] };
	}
	if (cur !== undefined && !isObj(cur)) return { lines: [`warn: ${p} has non-object "${key}" — leaving untouched`] };
	const entry = harness === "opencode" ? opencodeMcpEntry(root) : mcpServerEntry(root);
	return writeIfChanged(p, r.raw, `${JSON.stringify({ ...r.obj, [key]: { ...(cur ?? {}), [KEY]: entry } }, null, 2)}\n`);
}

function checkJson(harness: string): McpCheck | null {
	const { rel, key } = JSON_TARGETS[harness];
	const p = join(homedir(), ...rel);
	if (!existsSync(p)) return null;
	const fail = (detail: string): McpCheck => ({ name: `${harness}-mcp`, ok: false, detail });
	const r = readJson(p);
	if (!r.ok) return r.parseErr && r.raw?.includes(`"${KEY}"`) ? fail(`unparseable ${p}: ${r.parseErr}`) : null;
	const c = r.obj[key];
	if (!isObj(c) || !(KEY in c)) return null;
	const e = c[KEY];
	if (!isObj(e)) return fail(`invalid "${KEY}" entry in ${p}`);
	const [node, args] = harness === "opencode" ? (Array.isArray(e.command) && e.command.length >= 2 ? [e.command[0], e.command] : [null, null]) : [e.command, e.args];
	if (typeof node !== "string" || !Array.isArray(args)) return fail(`invalid command/args in ${p}`);
	if (!existsSync(node)) return fail(`node binary ${node} no longer exists — re-run init --mcp`);
	return args.some((a) => typeof a === "string" && /cli\.js$/.test(a)) && args.includes("mcp") ? { name: `${harness}-mcp`, ok: true } : fail(`command in ${p} does not point to agent-memory mcp`);
}

function editCodex(root?: string): { lines: string[] } {
	const p = join(homedir(), ".codex", "config.toml");
	if (!root && !existsSync(p)) return { lines: [] };
	const cur = existsSync(p) ? readText(p) : "";
	if (cur === null) return { lines: [`warn: cannot read ${p} — leaving untouched`] };
	if (hasDanglingBegin(cur, CODEX_MARKER)) return { lines: [`warn: ${p} has dangling ${CODEX_MARKER.begin} without ${CODEX_MARKER.end} — leaving untouched`] };
	if (!root) {
		if (!hasMarkedBlock(cur, CODEX_MARKER)) return { lines: [] };
		const rest = splitTables(exciseMarkedBlock(freeForeignTables(cur), CODEX_MARKER)).filter((t) => !OUR_TABLE_TREE.test(t)).join("\n");
		atomicWriteFileSync(p, rest && !rest.endsWith("\n") ? `${rest}\n` : rest);
		return { lines: [`unwired(mcp): ${p}`] };
	}
	if (!hasMarkedBlock(cur, CODEX_MARKER) && splitTables(cur).some((t) => OUR_TABLE.test(t))) {
		return { lines: [`warn: ${p} already has its own [mcp_servers.${KEY}] — leaving untouched`] };
	}
	const next = upsertMarkedBlock(freeForeignTables(cur), CODEX_MARKER, codexMcpBlock(root));
	return writeIfChanged(p, cur, next.endsWith("\n") ? next : `${next}\n`);
}

function checkCodex(): McpCheck | null {
	const p = join(homedir(), ".codex", "config.toml");
	const cur = readText(p);
	if (cur === null) return null;
	const fail = (detail: string): McpCheck => ({ name: "codex-mcp", ok: false, detail });
	if (hasDanglingBegin(cur, CODEX_MARKER)) return fail(`dangling ${CODEX_MARKER.begin} in ${p}`);
	if (repairCodexBlock(cur) !== cur) return fail(`${p} was damaged by agent-memory 0.5.0 — re-run init`);
	if (!hasMarkedBlock(cur, CODEX_MARKER)) return null;
	const s = cur.indexOf(CODEX_MARKER.begin);
	const block = cur.slice(s + CODEX_MARKER.begin.length, cur.indexOf(CODEX_MARKER.end, s));
	if (!block.includes(`[mcp_servers.${KEY}]`)) return fail(`missing [mcp_servers.${KEY}] in ${p}`);
	const m = block.match(/^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m);
	if (!m) return fail(`missing command in ${p}`);
	const node = unescapeToml(m[1]);
	return existsSync(node) ? { name: "codex-mcp", ok: true } : fail(`node binary ${node} no longer exists — re-run init --mcp`);
}

export const wireMcp = (h: string, root: string): { lines: string[] } => h === "codex" ? editCodex(root) : JSON_TARGETS[h] ? editJson(h, root) : { lines: [] };
export const unwireMcp = (h: string, _root: string): { lines: string[] } => h === "codex" ? editCodex() : JSON_TARGETS[h] ? editJson(h) : { lines: [] };
export const checkMcp = (h: string, _root: string): McpCheck | null => h === "codex" ? checkCodex() : JSON_TARGETS[h] ? checkJson(h) : null;
export function previewMcpWiring(harness: string, root: string): string | null {
	const j = JSON_TARGETS[harness];
	if (j) return `~/${j.rel.join("/")} — upsert ${j.key}["${KEY}"]:\n${JSON.stringify(j.key === "mcp" ? { mcp: { [KEY]: opencodeMcpEntry(root) } } : printMcpConfig(root), null, 2)}`;
	return harness === "codex" ? `~/.codex/config.toml — upsert marked MCP block:\n${CODEX_MARKER.begin}\n${codexMcpBlock(root)}\n${CODEX_MARKER.end}` : null;
}
