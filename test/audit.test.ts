import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ageDays,
	auditDir,
	auditMemory,
	inactiveTopics,
	parseModified,
	parseSupersedes,
	parseType,
	parseValidUntil,
	renderReport,
	staleThreshold,
} from "../src/core/audit.ts";

const FM = (modified: string, type = "project") =>
	`---\nname: x\ndescription: "d"\ntags:\n  - type/${type}\nmetadata:\n  type: ${type}\n  modified: ${modified}\n---\n\n# Body\n`;

test("parseModified reads the frontmatter modified date, null when absent", () => {
	assert.equal(parseModified(FM("2026-09-14")), "2026-09-14");
	assert.equal(parseModified("---\nname: x\n---\nbody"), null);
	assert.equal(parseModified("no frontmatter at all"), null);
	assert.equal(parseModified(FM("not-a-date")), null);
	assert.equal(parseModified(FM("2026-9-1")), null);
	assert.equal(parseModified(FM("2026-09-14x")), null);
});

test("parseModified takes the day of a timestamp: Claude Code stamps its own memory files that way", () => {
	for (const v of ["2026-09-14T09:53:12.105Z", "2026-09-14T09:53:12+08:00", '"2026-09-14"', "2026-09-14 09:53"]) {
		assert.equal(parseModified(FM(v)), "2026-09-14", v);
	}
	// written by Claude Code 2.1.358: no tags, a session id, a full timestamp
	const own = '---\nname: staging-db\ndescription: "The staging database"\nmetadata:\n  node_type: memory\n  type: project\n  originSessionId: 0000\n  modified: 2026-09-14T09:53:12.105Z\n---\n\nIt is called orchid-2.\n';
	assert.deepEqual(auditMemory({ "staging-db.md": own }, "- [Staging DB](staging-db.md)", "2026-09-15").report[0].issues, []);
});

test("frontmatter is read with CRLF line endings and with a BOM", () => {
	const lf = '---\nname: old\ntags:\n  - type/project\nmetadata:\n  modified: 2026-09-10\n  valid_until: "2026-09-12"\n  supersedes:\n    - older.md\n---\nbody\n';
	for (const [how, text] of [["LF", lf], ["CRLF", lf.replaceAll("\n", "\r\n")], ["BOM", `\uFEFF${lf}`], ["BOM + CRLF", `\uFEFF${lf.replaceAll("\n", "\r\n")}`]]) {
		assert.equal(parseType(text), "project", how);
		assert.equal(parseModified(text), "2026-09-10", how);
		assert.equal(parseValidUntil(text), "2026-09-12", how);
		assert.deepEqual(parseSupersedes(text), ["older.md"], how);
		assert.deepEqual([...inactiveTopics({ "old.md": text, "older.md": "x" }, "2026-09-14").keys()], ["old.md", "older.md"], how);
	}
});

test("ageDays computes today-minus-modified; future dates are negative", () => {
	assert.equal(ageDays("2026-09-12", "2026-09-14"), 2);
	assert.equal(ageDays("2026-09-14", "2026-09-14"), 0);
	assert.ok(ageDays("2026-09-20", "2026-09-14") < 0);
	assert.equal(ageDays("garbage", "2026-09-14"), null);
});

test("staleThreshold: NOW.md 7 days, project topics 14, reference 30", () => {
	assert.equal(staleThreshold("NOW.md", null), 7);
	assert.equal(staleThreshold("pi-subagent-setup.md", "project"), 14);
	assert.equal(staleThreshold("gws-cli.md", "reference"), 30);
	assert.equal(staleThreshold("x.md", null), 30);
});

test("auditMemory: healthy recent indexed file has no issues", () => {
	const files = { "topic.md": FM("2026-09-10") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	const f = a.report[0];
	assert.equal(f.stale, false);
	assert.deepEqual(f.issues, []);
	assert.deepEqual(a.indexProblems, []);
});

test("auditMemory flags stale project files beyond threshold with age", () => {
	const files = { "topic.md": FM("2026-08-20") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.ok(a.report[0].stale);
	assert.equal(a.report[0].age, 25);
});

test("auditMemory flags future-dated and missing-modified frontmatter", () => {
	const files = {
		"future.md": FM("2027-01-01"),
		"nodate.md": "---\nname: x\n---\nbody",
	};
	const idx = "- [future](future.md) — a. Read when: x.\n- [nodate](nodate.md) — b. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	const future = a.report.find((f) => f.name === "future.md");
	const nodate = a.report.find((f) => f.name === "nodate.md");
	assert.ok(future!.issues.some((i) => /future/i.test(i)));
	assert.ok(nodate!.issues.some((i) => /modified/i.test(i)));
});

test("auditMemory cross-checks index and files both ways", () => {
	const files = {
		"present.md": FM("2026-09-14"),
		"orphan.md": FM("2026-09-14"),
	};
	const idx = "- [present](present.md) — ok. Read when: x.\n- [ghost](ghost.md) — missing. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.ok(a.indexProblems.some((p) => /ghost\.md/.test(p) && /indexed but missing/i.test(p)));
	assert.ok(a.indexProblems.some((p) => /orphan\.md/.test(p) && /not in index/i.test(p)));
});

test("auditMemory does not mistake a parenthesized prose mention of *.md for an index pointer", () => {
	// Prose like "(the notes live in notes.md)" is NOT a MEMORY.md pointer —
	// the old bare-paren regex flagged notes.md as "indexed but missing".
	const files = { "topic.md": FM("2026-09-14") };
	const idx = "- [topic](topic.md) — ok. Read when: x.\n\nThe topic file is good (the raw dump also lives in dump-notes.md on some other disk).";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.deepEqual(a.indexProblems, []);
	assert.deepEqual(a.report[0].issues, []);
});

test("auditMemory exempts MEMORY.md and NOW.md from index requirements", () => {
	const files = { "MEMORY.md": "# index", "NOW.md": "---\nname: NOW\n---\ndigest" };
	const a = auditMemory(files, "", "2026-09-14");
	assert.deepEqual(a.indexProblems, []);
});

test("renderReport: healthy directory shows counts and all-healthy line", () => {
	const files = { "topic.md": FM("2026-09-14") };
	const idx = "- [topic](topic.md) — thing. Read when: doing things.";
	const a = auditMemory(files, idx, "2026-09-14");
	const out = renderReport("/mem", a, 2);
	assert.match(out, /\/mem/);
	assert.match(out, /2 files · 2 healthy · 0 stale · 0 index problems/);
	assert.match(out, /✓ all healthy/);
});

test("renderReport: problem files get ⚠️/⏳ lines with reasons and dates", () => {
	const files = {
		"old.md": FM("2026-07-01"),
		"future.md": FM("2027-01-01", "reference"),
	};
	const idx = "- [old](old.md) — a. Read when: x.\n- [future](future.md) — b. Read when: y.";
	const a = auditMemory(files, idx, "2026-09-14");
	const out = renderReport("/mem", a, 2);
	assert.match(out, /⏳ old\.md — stale: not updated for \d+ days \(threshold 14\) \(modified: 2026-07-01\)/);
	assert.match(out, /⚠️ future\.md — modified date is in the future/);
	assert.doesNotMatch(out, /all healthy/);
});

test("renderReport: index problems are listed separately", () => {
	const files = { "orphan.md": FM("2026-09-14") };
	const a = auditMemory(files, "", "2026-09-14");
	const out = renderReport("/mem", a, 1);
	assert.match(out, /index: orphan\.md: present on disk but not in index/);
});

test("auditMemory accepts a topic with source: frontmatter (no issue)", () => {
	const body = "---\nname: lesson\ndescription: d\ntags:\n  - type/project\nmetadata:\n  type: project\n  modified: 2026-09-14\nsource: handoffs/2026-10-08-1000-ab12cd34.md\n---\n\n# Body\n";
	const a = auditMemory({ "lesson.md": body }, "- [lesson](lesson.md) — thing. Read when: doing things.", "2026-09-14");
	assert.deepEqual(a.report[0].issues, []);
});

test("parseType extracts type tag from frontmatter and returns null otherwise", () => {
	assert.equal(parseType(FM("2026-09-14", "project")), "project");
	assert.equal(parseType(FM("2026-09-14", "reference")), "reference");
	assert.equal(parseType(FM("2026-09-14", "feedback")), "feedback");
	assert.equal(parseType(FM("2026-09-14", "user")), "user");
	assert.equal(parseType("---\nname: x\n---\nbody"), null);
	assert.equal(parseType("no frontmatter"), null);
});

test("auditDir reads top-level .md files, skips backup-*, and returns null when dir is unreadable", () => {
	assert.equal(auditDir(join(tmpdir(), "am-missing-audit-dir")), null);
	const dir = mkdtempSync(join(tmpdir(), "am-audit-dir-"));
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(dir, "MEMORY.md"), "- [a](a.md) — ok\n", "utf-8");
	writeFileSync(join(dir, "a.md"), FM(today, "reference"), "utf-8");
	writeFileSync(join(dir, "backup-2026.md"), "unindexed backup", "utf-8");
	mkdirSync(join(dir, "scratchpad"), { recursive: true });
	writeFileSync(join(dir, "scratchpad", "s1.md"), "ignored", "utf-8");
	const res = auditDir(dir)!;
	assert.equal(res.fileCount, 2);
	assert.deepEqual(res.report.indexProblems, []);
	assert.deepEqual(res.report.report[0].issues, []);
});

test("parseValidUntil reads ISO valid_until from frontmatter and ignores malformed/absent", () => {
	assert.equal(parseValidUntil("---\nvalid_until: 2026-09-01\n---\nbody"), "2026-09-01");
	assert.equal(parseValidUntil("---\nmetadata:\n  valid_until: \"2026-10-15\"\n---\nbody"), "2026-10-15");
	assert.equal(parseValidUntil("---\nvalid_until: not-a-date\n---\nbody"), null);
	assert.equal(parseValidUntil("no frontmatter"), null);
});

test("parseSupersedes reads single scalar, inline list, and YAML block list without bleeding into next keys", () => {
	assert.deepEqual(parseSupersedes("---\nsupersedes: old.md\n---\nbody"), ["old.md"]);
	assert.deepEqual(parseSupersedes("---\nsupersedes: [a.md, \"b.md\"]\n---\nbody"), ["a.md", "b.md"]);
	assert.deepEqual(
		parseSupersedes("---\nsupersedes:\n  - old-1.md\n  - 'old-2.md'\ntags:\n  - type/project\n---\nbody"),
		["old-1.md", "old-2.md"],
	);
	assert.deepEqual(parseSupersedes("---\nname: x\n---\nbody"), []);
	assert.deepEqual(parseSupersedes("no frontmatter"), []);
});

test("inactiveTopics identifies expired and superseded files and respects boundary dates", () => {
	const files = {
		"expired.md": "---\nvalid_until: 2026-09-13\n---\n",
		"last-day.md": "---\nvalid_until: 2026-09-14\n---\n",
		"old-a.md": "---\nname: old-a\n---\n",
		"old-b.md": "---\nname: old-b\n---\n",
		"new.md": "---\nsupersedes:\n  - old-a.md\n  - old-b.md\n  - missing.md\n  - new.md\n---\n",
	};
	const inactive = inactiveTopics(files, "2026-09-14");
	assert.equal(inactive.get("expired.md"), "expired (valid_until 2026-09-13)");
	assert.equal(inactive.has("last-day.md"), false);
	assert.equal(inactive.get("old-a.md"), "superseded by new.md");
	assert.equal(inactive.get("old-b.md"), "superseded by new.md");
	assert.equal(inactive.has("missing.md"), false);
	assert.equal(inactive.has("new.md"), false);
});

test("auditMemory flags expired and superseded files in issues", () => {
	const files = {
		"expired.md": `---\nname: expired\ntags:\n  - type/project\nmetadata:\n  modified: 2026-09-10\nvalid_until: 2026-09-12\n---\n`,
		"old.md": FM("2026-09-10"),
		"new.md": `---\nname: new\ntags:\n  - type/project\nmetadata:\n  modified: 2026-09-14\nsupersedes: old.md\n---\n`,
	};
	const idx = "- [e](expired.md)\n- [o](old.md)\n- [n](new.md)\n";
	const a = auditMemory(files, idx, "2026-09-14");
	assert.deepEqual(a.report.find((f) => f.name === "expired.md")!.issues, ["expired (valid_until 2026-09-12)"]);
	assert.deepEqual(a.report.find((f) => f.name === "old.md")!.issues, ["superseded by new.md"]);
	assert.deepEqual(a.report.find((f) => f.name === "new.md")!.issues, []);
});
