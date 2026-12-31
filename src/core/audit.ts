/**
 * Pure audit logic for the memory-doctor extension. No pi imports — unit
 * tested with `node --test extensions/memory/core.test.ts`.
 *
 * Health model (from memory-hygiene.md + the 2026-09-14 consolidation):
 *  - every topic file has frontmatter with metadata.modified (ISO date)
 *  - stale: NOW.md older than 7 days, type/project older than 14, else 30
 *  - MEMORY.md must index every topic file and vice versa (the index and
 *    NOW.md themselves are exempt)
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/;
/** A date, or the ISO timestamp Claude Code stamps on its own memory files (the day is what counts). */
const MODIFIED = /^\s*modified:\s*["']?(\d{4}-\d{2}-\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?["']?\s*$/m;
const VALID_UNTIL = /^\s*valid_until:\s*["']?(\d{4}-\d{2}-\d{2})["']?\s*$/m;
/** A MEMORY.md index POINTER: a markdown link like `- [Title](file.md) — ...`. */
const INDEX_ENTRY = /\]\(([\w.-]+\.md)\)/g;
const TYPE_TAG = /type\/(project|reference|feedback|user)/;

/** The text between the --- lines, or null. A BOM and CRLF line endings are what Windows editors write. */
function frontmatter(content: string): string | null {
	return content.match(FRONTMATTER)?.[1].replace(/\r\n/g, "\n") ?? null;
}

/** The memory type from frontmatter tags (type/project|reference|feedback|user), or null. */
export function parseType(content: string): string | null {
	return frontmatter(content)?.match(TYPE_TAG)?.[1] ?? null;
}

export function parseModified(content: string): string | null {
	return frontmatter(content)?.match(MODIFIED)?.[1] ?? null;
}

export function parseValidUntil(content: string): string | null {
	return frontmatter(content)?.match(VALID_UNTIL)?.[1] ?? null;
}

export function parseSupersedes(content: string): string[] {
	const fm = frontmatter(content);
	const m = fm?.match(/^[ \t]*supersedes:[ \t]*(.*)$/m);
	if (!fm || !m) return [];
	const inline = m[1].trim();
	if (inline) return inline.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
	const out: string[] = [];
	for (const line of fm.slice(m.index! + m[0].length).split("\n").slice(1)) {
		const item = line.match(/^[ \t]*-[ \t]+(.+?)\s*$/);
		if (!item) break;
		out.push(item[1].replace(/^["']|["']$/g, ""));
	}
	return out;
}

export function inactiveTopics(files: Record<string, string>, today: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const [name, content] of Object.entries(files)) {
		const until = parseValidUntil(content);
		if (until && until < today) out.set(name, `expired (valid_until ${until})`);
	}
	for (const [name, content] of Object.entries(files)) {
		for (const target of parseSupersedes(content)) {
			if (target !== name && target in files && !out.has(target)) out.set(target, `superseded by ${name}`);
		}
	}
	return out;
}

/** Whole days from `modified` to `today` (ISO dates). Negative = future. */
export function ageDays(modified: string, today: string): number | null {
	const a = Date.parse(modified);
	const b = Date.parse(today);
	if (Number.isNaN(a) || Number.isNaN(b)) return null;
	return Math.round((b - a) / 86_400_000);
}

/** Staleness threshold in days for a memory file. */
export function staleThreshold(name: string, type: string | null): number {
	if (name === "NOW.md") return 7;
	return type === "project" ? 14 : 30;
}

export interface FileAudit {
	name: string;
	lines: number;
	modified: string | null;
	age: number | null;
	stale: boolean;
	issues: string[];
}

export interface MemoryAudit {
	report: FileAudit[];
	/** Cross-check problems between MEMORY.md and the file list. */
	indexProblems: string[];
}

/** Human-readable report (pi /memory command, memory-doctor CLI, opencode tool). */
export function renderReport(dir: string, a: MemoryAudit, fileCount: number): string {
	const lines: string[] = [];
	const problemFiles = a.report.filter((f) => f.issues.length > 0);
	const stale = a.report.filter((f) => f.stale);
	lines.push(
		`🧠 Memory (${dir}):`,
		`   ${fileCount} files · ${fileCount - problemFiles.length} healthy · ${stale.length} stale · ${a.indexProblems.length} index problems`,
	);
	const fmt = (f: FileAudit, prefix: string) =>
		lines.push(`   ${prefix} ${f.name} — ${f.issues.join("; ")} (modified: ${f.modified ?? "?"})`);
	for (const f of problemFiles) fmt(f, f.stale ? "⏳" : "⚠️");
	for (const p of a.indexProblems) lines.push(`   ⚠️ index: ${p}`);
	if (problemFiles.length === 0 && a.indexProblems.length === 0) lines.push("   ✓ all healthy");
	return lines.join("\n");
}

/**
 * Audit a snapshot of the memory directory.
 * @param files map of file name → full content (only .md files)
 * @param indexContent full content of MEMORY.md ("" if missing)
 * @param today ISO date, e.g. "2026-09-14"
 */
export function auditMemory(files: Record<string, string>, indexContent: string, today: string): MemoryAudit {
	const report: FileAudit[] = [];
	const indexProblems: string[] = [];

	const names = Object.keys(files).filter((n) => n.endsWith(".md"));
	const indexed = new Set<string>(
		[...indexContent.matchAll(INDEX_ENTRY)].map((m) => m[1]),
	);
	const inactive = inactiveTopics(files, today);

	for (const name of names) {
		if (name === "MEMORY.md") continue; // the index itself
		const content = files[name];
		const lines = content.split("\n").length;
		const modified = parseModified(content);
		const age = modified ? ageDays(modified, today) : null;
		const issues: string[] = [];

		if (name === "NOW.md" && !parseModified(content)) {
			issues.push("NOW.md without frontmatter modified date");
		} else if (name !== "NOW.md" && !modified) {
			issues.push("frontmatter metadata.modified missing or malformed");
		}

		if (modified !== null && age !== null && age < 0) {
			issues.push(`modified date is in the future (${modified})`);
		}

		const threshold = staleThreshold(name, parseType(content));
		const stale = age !== null && age > threshold;
		if (stale && name !== "MEMORY.md") {
			issues.push(`stale: not updated for ${age} days (threshold ${threshold})`);
		}

		const inactiveReason = inactive.get(name);
		if (inactiveReason) issues.push(inactiveReason);

		// NOW.md is a digest, not an index topic: don't demand an entry.
		if (name !== "NOW.md" && !indexed.has(name)) {
			issues.push("not in MEMORY.md index");
			indexProblems.push(`${name}: present on disk but not in index`);
		}

		report.push({ name, lines, modified, age, stale, issues });
	}

	for (const entry of indexed) {
		if (entry === "NOW.md") continue;
		if (!files[entry]) indexProblems.push(`${entry}: indexed but missing on disk`);
	}

	return { report, indexProblems };
}

/** Audit every top-level .md file in a memory home (backup-* skipped); null when the dir is unreadable. */
export function auditDir(dir: string) {
	const files: Record<string, string> = {};
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".md") || name.startsWith("backup-")) continue;
			try { files[name] = readFileSync(join(dir, name), "utf-8"); } catch { /* skip */ }
		}
	} catch { return null; }
	const today = new Date().toISOString().slice(0, 10);
	return { report: auditMemory(files, files["MEMORY.md"] ?? "", today), fileCount: Object.keys(files).length };
}
