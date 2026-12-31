import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStdin, renderSessionMemory } from "../src/cli.ts";
import { auditDir } from "../src/core/audit.ts";
import { globalMemoryHome, memoryHomeFor } from "../src/core/paths.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const DIST_CLI = join(import.meta.dirname, "..", "dist", "cli.js");
function envFor(root: string) {
	return { ...process.env, AGENT_MEMORY_HOME: root, HOME: root, USERPROFILE: root };
}
function seedMemory(root: string, modified = "2026-01-01") {
	const dir = join(root, "projects", "-p", "memory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "MEMORY.md"), "# Index\n");
	writeFileSync(join(dir, "NOW.md"), `---\nname: NOW\ndescription: d\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: ${modified}\n---\n# NOW\n`);
	return dir;
}

test("audit exits 1 on stale memory, 0 on healthy, printing a report", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const dir = seedMemory(root);
	const stale = spawnSync(process.execPath, [CLI, "audit", dir], { env: envFor(root), encoding: "utf-8" });
	assert.equal(stale.status, 1);
	assert.ok(stale.stdout.includes("stale"));
	writeFileSync(join(dir, "NOW.md"), `---\nname: NOW\ndescription: d\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: ${new Date().toISOString().slice(0, 10)}\n---\n# NOW\n`);
	const ok = spawnSync(process.execPath, [CLI, "audit", dir], { env: envFor(root), encoding: "utf-8" });
	assert.equal(ok.status, 0);
	assert.ok(ok.stdout.includes("all healthy"));
});

test("session-start is fail-open: exit 0, silent without a memory home", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const r = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...envFor(root), CLAUDE_PROJECT_DIR: join(root, "nope") }, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.trim(), "");
});

test("session-start prints the doctor report for an existing home", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const r = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...envFor(root), CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.ok(r.stdout.includes("Memory ("));
});

test("session-start puts the memory before the audit and stays within Claude Code's 10,000 characters", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const dir = seedMemory(root, new Date().toISOString().slice(0, 10));
	const run = () => spawnSync(process.execPath, [CLI, "session-start"], { env: { ...envFor(root), CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" }).stdout;
	const addStale = (n: number) => {
		for (let i = 0; i < n; i++) writeFileSync(join(dir, `topic-${i}.md`), "---\nmetadata:\n  modified: 2020-01-01\n---\nnote\n");
		writeFileSync(join(dir, "MEMORY.md"), `# Index\n\n${Array.from({ length: n }, (_, i) => `- [Topic ${i}](topic-${i}.md) — a hook of ordinary length for this topic. Read when: working on part ${i} of the project.`).join("\n")}\n`);
	};

	addStale(3); // few findings: the report is complete
	const small = run();
	assert.ok(small.indexOf("## MEMORY.md") < small.indexOf("🧠 Memory"));
	for (const i of [0, 1, 2]) assert.match(small, new RegExp(`⏳ topic-${i}\\.md — stale`));
	assert.ok(!small.includes("more line(s)"));

	addStale(80); // the report alone would be longer than the limit
	const large = run();
	assert.ok(large.length <= 10_000, `${large.length} characters`);
	assert.ok(large.includes("# NOW") && large.includes("[Topic 0](topic-0.md)"));
	assert.match(large, /80 stale/);
	assert.match(large, /… \d+ more line\(s\); run the memory audit for the full list\n?$/);
});

test("renderSessionMemory never goes over the limit by a character, whatever the line lengths", (t) => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const prev = process.env.AGENT_MEMORY_HOME;
	process.env.AGENT_MEMORY_HOME = root;
	t.after(() => { if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev; });
	const dir = seedMemory(root);
	writeFileSync(join(dir, "MEMORY.md"), `# Index\n${"- a line of the index that has some length to it\n".repeat(120)}`);
	for (let i = 0; i < 25; i++) writeFileSync(join(dir, `topic-${i}.md`), "no frontmatter\n");
	const lengths = new Set<number>();
	for (let i = 0; i < 100; i++) { // one character longer each time: every remainder comes up
		writeFileSync(join(dir, "NOW.md"), `# NOW\n${"x".repeat(i)}\n`);
		lengths.add(renderSessionMemory("/p")!.length + 1); // + the newline console.log adds
	}
	assert.ok(Math.max(...lengths) <= 10_000, `${Math.max(...lengths)} characters`);
	assert.ok(Math.min(...lengths) > 9_700, "the space is used"); // a line of the report is at most ~100 characters
});

test("session-start ignores a stale/divergent PWD (no PWD fallback)", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	// PWD points at the seeded home, but PWD must NOT be trusted — a stale or
	// symlink-divergent PWD slugs differently from the real cwd.
	const env: NodeJS.ProcessEnv = { ...envFor(root), PWD: "/p" };
	delete env.CLAUDE_PROJECT_DIR;
	const r = spawnSync(process.execPath, [CLI, "session-start"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.trim(), "", "PWD was used as a cwd fallback");
});

test("session-start is fail-open on an unreadable memory home: exit 0, empty stdout and stderr", { skip: process.platform === "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const dir = seedMemory(root);
	chmodSync(dir, 0o000);
	const r = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...envFor(root), CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	chmodSync(dir, 0o755); // restore so the temp dir stays removable
	assert.equal(r.status, 0);
	assert.equal(r.stdout, "");
	assert.equal(r.stderr, "");
});

test("session-start-codex emits hookSpecificOutput JSON from stdin cwd", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const r = spawnSync(process.execPath, [CLI, "session-start-codex"], { env: envFor(root), input: JSON.stringify({ cwd: "/p" }), encoding: "utf-8" });
	assert.equal(r.status, 0);
	const parsed = JSON.parse(r.stdout);
	assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
	assert.ok(parsed.hookSpecificOutput.additionalContext.includes("Memory ("));
});

test("session-start-codex is fail-open on garbage stdin", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const r = spawnSync(process.execPath, [CLI, "session-start-codex"], { env: envFor(root), input: "garbage", encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.trim(), "");
});

test("readStdin returns '' immediately on a TTY stdin (no hang, fail-open)", async () => {
	// A real TTY never delivers EOF — without the isTTY guard a manual
	// `agent-memory session-start-codex` hung forever. Faking isTTY on the
	// real stdin proves the guard short-circuits without spawning a pty
	// (pty-based tests hang in sandboxed environments).
	const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	try {
		const start = Date.now();
		const out = await readStdin();
		assert.equal(out, "");
		assert.ok(Date.now() - start < 1000, "isTTY guard did not short-circuit");
	} finally {
		if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
	}
});

test("capture: failure event writes a scratchpad entry; non-failure writes nothing", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root);
	const env = envFor(root);
	const ev = (over: Record<string, unknown> = {}) => JSON.stringify({
		harness: "test", sessionId: "s1", tool: "bash", command: "npm test",
		isError: true, exitCode: 1, outputTail: "FAIL x", cwd: "/p", branch: "",
		ts: "2026-10-07T14:00:00Z", ...over,
	});
	const scratch = join(root, "projects", "-p", "memory", "scratchpad", "s1.md");

	const ok = spawnSync(process.execPath, [CLI, "capture"], { env, input: ev({ exitCode: 0, isError: false }), encoding: "utf-8" });
	assert.equal(ok.status, 0);
	assert.ok(!existsSync(scratch), "non-failure event must not create a scratchpad");

	const bad = spawnSync(process.execPath, [CLI, "capture"], { env, input: ev(), encoding: "utf-8" });
	assert.equal(bad.status, 0);
	assert.ok(existsSync(scratch), "failure event must append a scratchpad entry");
});

test("capture is fail-open: garbage stdin and no memory home exit 0 writing nothing", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	const env = envFor(root);
	const ev = JSON.stringify({ harness: "test", sessionId: "s1", tool: "bash", isError: true, exitCode: 1, outputTail: "FAIL x", cwd: "/p", branch: "", ts: "2026-10-07T14:00:00Z" });

	const garbage = spawnSync(process.execPath, [CLI, "capture"], { env, input: "not json", encoding: "utf-8" });
	assert.equal(garbage.status, 0);
	assert.equal(garbage.stdout.trim(), "");
	assert.ok(!existsSync(join(root, "projects", "-p", "memory", "scratchpad")), "garbage stdin must not create a scratchpad");

	const noHome = mkdtempSync(join(tmpdir(), "hm-cli-empty-"));
	const r = spawnSync(process.execPath, [CLI, "capture"], { env: { ...env, AGENT_MEMORY_HOME: noHome, HOME: noHome }, input: ev, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.trim(), "");
});

test("handoff: writes artifact from the session scratchpad, prints path", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root);
	const env = envFor(root);
	const ev = JSON.stringify({ harness: "test", sessionId: "s1", tool: "bash", command: "npm test", isError: true, exitCode: 1, outputTail: "FAIL x", cwd: "/p", branch: "", ts: "2026-10-07T14:00:00Z" });
	const captured = spawnSync(process.execPath, [CLI, "capture"], { env, input: ev, encoding: "utf-8" });
	assert.equal(captured.status, 0);

	const r = spawnSync(process.execPath, [CLI, "handoff"], { env, input: JSON.stringify({ harness: "test", sessionId: "s1", cwd: "/p", reason: "quit" }), encoding: "utf-8" });
	assert.equal(r.status, 0);
	const out = r.stdout.trim();
	assert.ok(out.endsWith(".md"), out);
	assert.match(readFileSync(out, "utf-8"), /# Session handoff/);
});

test("session-start prints the kick-off pointer when a fresh handoff has unresolved items", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root);
	const env = envFor(root);
	const ev = JSON.stringify({ harness: "test", sessionId: "s1", tool: "bash", command: "npm test", isError: true, exitCode: 1, outputTail: "FAIL x", cwd: "/p", branch: "", ts: new Date().toISOString() });
	spawnSync(process.execPath, [CLI, "capture"], { env, input: ev, encoding: "utf-8" });
	spawnSync(process.execPath, [CLI, "handoff"], { env, input: JSON.stringify({ harness: "test", sessionId: "s1", cwd: "/p", reason: "quit" }), encoding: "utf-8" });
	const r = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...env, CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.match(r.stdout, /unresolved failure/);
});

test("search prints file: line hits and exits 0 (advisory)", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	process.env.AGENT_MEMORY_HOME = root;
	const workdir = join(root, "p");
	mkdirSync(workdir, { recursive: true });
	// realpath: process.cwd() in the spawned CLI resolves /tmp → /private/tmp on macOS
	const dir = memoryHomeFor(realpathSync.native(workdir));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "tools.md"), "raise ulimit -n before the bundler runs\n", "utf-8");
	const r = spawnSync(process.execPath, [CLI, "search", "ulimit"], { cwd: workdir, env: envFor(root), encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.match(r.stdout, /tools\.md: raise ulimit/);
});

test("session-start-codex prints the kick-off pointer when a fresh handoff has unresolved items", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root);
	const env = envFor(root);
	const ev = JSON.stringify({ harness: "test", sessionId: "s1", tool: "bash", command: "npm test", isError: true, exitCode: 1, outputTail: "FAIL x", cwd: "/p", branch: "", ts: new Date().toISOString() });
	spawnSync(process.execPath, [CLI, "capture"], { env, input: ev, encoding: "utf-8" });
	spawnSync(process.execPath, [CLI, "handoff"], { env, input: JSON.stringify({ harness: "test", sessionId: "s1", cwd: "/p", reason: "quit" }), encoding: "utf-8" });
	const r = spawnSync(process.execPath, [CLI, "session-start-codex"], { env, input: JSON.stringify({ cwd: "/p" }), encoding: "utf-8" });
	assert.equal(r.status, 0);
	const parsed = JSON.parse(r.stdout);
	assert.match(parsed.hookSpecificOutput.additionalContext, /unresolved failure/);
});

test("bare invocation prints usage (agent-memory) and exits 0", () => {
	const r = spawnSync(process.execPath, [CLI], { encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.ok(r.stdout.includes("usage:"));
	assert.ok(r.stdout.includes("agent-memory"), `usage line not renamed:\n${r.stdout}`);
	assert.ok(!r.stdout.includes("usage: harness-memory"));
});

test("package.json: @plaah/agent-memory 0.5.0, engines >=20, typebox optional peer", () => {
	const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf-8"));
	assert.equal(pkg.name, "@plaah/agent-memory");
	assert.equal(pkg.version, "0.5.0");
	assert.equal(pkg.mcpName, "io.github.plaah/agent-memory");
	assert.deepEqual(pkg.bin, { "agent-memory": "dist/cli.js" });
	assert.equal(pkg.engines.node, ">=20");
	assert.deepEqual(pkg.peerDependenciesMeta, { typebox: { optional: true } });
});

test("capture/handoff --harness=claude-code map the raw hook payload; null maps to exit 0", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-"));
	seedMemory(root);
	const env = envFor(root);
	const ccPayload = JSON.stringify({
		session_id: "s1", cwd: "/p", hook_event_name: "PostToolUse",
		tool_name: "Bash", tool_input: { command: "npm test" },
		tool_response: { stdout: "", stderr: "FAIL a\nAssertionError", exitCode: 1 },
	});
	const scratch = join(root, "projects", "-p", "memory", "scratchpad", "s1.md");

	const bad = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], { env, input: ccPayload, encoding: "utf-8" });
	assert.equal(bad.status, 0);
	assert.ok(existsSync(scratch), "mapped failure must append a scratchpad entry");

	// non-failure-shaped CC payload → mapped to null → exit 0, nothing written
	const ok = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], {
		env,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "x", stderr: "", exitCode: 0 } }),
		encoding: "utf-8",
	});
	assert.equal(ok.status, 0);

	const r = spawnSync(process.execPath, [CLI, "handoff", "--harness=claude-code"], {
		env,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", reason: "exit" }),
		encoding: "utf-8",
	});
	assert.equal(r.status, 0);
	assert.match(readFileSync(r.stdout.trim(), "utf-8"), /# Session handoff/);
});

test("capture --harness=claude-code prints PostToolUse recall JSON on signature hit", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-recall-"));
	seedMemory(root);
	// memory home seeded via seedMemory lives at <root>/projects/-p/memory
	writeFileSync(join(root, "projects", "-p", "memory", "tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n before the bundler.\n", "utf-8");
	const payload = JSON.stringify({
		session_id: "s1", tool_name: "Bash", cwd: "/p",
		tool_input: { command: "node build.js" },
		tool_response: { stdout: "", stderr: "error: EMFILE: too many open files at 1", exitCode: 1 },
	});
	const r = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"],
		{ env: envFor(root), input: payload, encoding: "utf-8" });
	assert.equal(r.status, 0);
	const out = JSON.parse(r.stdout);
	assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
	assert.ok(out.hookSpecificOutput.additionalContext.startsWith("Known fix"));
	// The failure was still captured:
	assert.ok(readFileSync(join(root, "projects", "-p", "memory", "scratchpad", "s1.md"), "utf-8").includes("emfile"));
});

test("capture --harness=claude-code prints NOTHING when recall has no hit", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-recall2-"));
	seedMemory(root);
	const payload = JSON.stringify({
		session_id: "s1", tool_name: "Bash", cwd: "/p",
		tool_input: { command: "x" },
		tool_response: { stdout: "", stderr: "error: something novel entirely", exitCode: 1 },
	});
	const r = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"],
		{ env: envFor(root), input: payload, encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout, "");
});

test("session-start-antigravity emits injectSteps JSON when memory home exists, {} otherwise", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-cli-"));
	const empty = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env: envFor(root),
		input: JSON.stringify({ cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(empty.status, 0);
	assert.deepEqual(JSON.parse(empty.stdout), {});

	seedMemory(root, new Date().toISOString().slice(0, 10));
	const ok = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env: envFor(root),
		input: JSON.stringify({ cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(ok.status, 0);
	const parsed = JSON.parse(ok.stdout);
	assert.equal(parsed.injectSteps.length, 1);
	assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes("Memory ("));

	const garbage = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env: envFor(root),
		input: "garbage",
		encoding: "utf-8",
	});
	assert.equal(garbage.status, 0);
	assert.deepEqual(JSON.parse(garbage.stdout), {});
});

test("capture/handoff --harness=antigravity capture failures, write handoff, and emit {}", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-loop-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const env = envFor(root);
	const scratch = join(root, "projects", "-p", "memory", "scratchpad", "ag1.md");

	const ok = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag1", cwd: "/p", toolCall: { name: "run_command", args: { CommandLine: "ls" } } }),
		encoding: "utf-8",
	});
	assert.equal(ok.status, 0);
	assert.deepEqual(JSON.parse(ok.stdout), {});
	assert.ok(!existsSync(scratch));

	const bad = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
			error: "exit status 1",
		}),
		encoding: "utf-8",
	});
	assert.equal(bad.status, 0);
	assert.deepEqual(JSON.parse(bad.stdout), {});
	assert.ok(existsSync(scratch));

	const stop = spawnSync(process.execPath, [CLI, "handoff", "--harness=antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag1", cwd: "/p", terminationReason: "NO_TOOL_CALL" }),
		encoding: "utf-8",
	});
	assert.equal(stop.status, 0);
	assert.deepEqual(JSON.parse(stop.stdout), {});

	const ss = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env,
		input: JSON.stringify({ cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(ss.status, 0);
	const ssOut = JSON.parse(ss.stdout);
	assert.match(ssOut.injectSteps[0].systemMessage.systemMessage, /unresolved failure/);
});

test("dist/cli.js bootstrap creates healthy MEMORY.md and NOW.md idempotently, and audit passes", () => {
	const root = mkdtempSync(join(tmpdir(), "am-cli-boot-"));
	const workdir = join(root, "proj");
	mkdirSync(workdir, { recursive: true });
	const env = envFor(root);

	const r1 = spawnSync(process.execPath, [DIST_CLI, "bootstrap", workdir, "--json"], { env, encoding: "utf-8" });
	assert.equal(r1.status, 0, r1.stderr);
	const out1 = JSON.parse(r1.stdout);
	assert.deepEqual(out1.created, ["MEMORY.md", "NOW.md"]);
	assert.deepEqual(out1.skipped, []);

	const aud = spawnSync(process.execPath, [DIST_CLI, "audit", out1.dir], { env, encoding: "utf-8" });
	assert.equal(aud.status, 0, aud.stdout);
	assert.ok(aud.stdout.includes("all healthy"));

	const r2 = spawnSync(process.execPath, [DIST_CLI, "bootstrap", workdir, "--json"], { env, encoding: "utf-8" });
	assert.equal(r2.status, 0, r2.stderr);
	const out2 = JSON.parse(r2.stdout);
	assert.deepEqual(out2.created, []);
	assert.deepEqual(out2.skipped, ["MEMORY.md", "NOW.md"]);
});

test("dist/cli.js distill --json emits actionable lesson stubs from captured failures", () => {
	const root = mkdtempSync(join(tmpdir(), "am-cli-distill-"));
	const workdir = join(root, "proj");
	mkdirSync(workdir, { recursive: true });
	const env = envFor(root);

	const boot = spawnSync(process.execPath, [DIST_CLI, "bootstrap", workdir], { env, encoding: "utf-8" });
	assert.equal(boot.status, 0, boot.stderr);

	for (const sessionId of ["s1", "s2"]) {
		const ev = JSON.stringify({
			harness: "test",
			sessionId,
			tool: "bash",
			command: "npm run build",
			isError: true,
			exitCode: 1,
			outputTail: "error: EMFILE: too many open files at 12",
			cwd: workdir,
			branch: "main",
			ts: new Date().toISOString(),
		});
		const cap = spawnSync(process.execPath, [DIST_CLI, "capture"], { env, input: ev, encoding: "utf-8" });
		assert.equal(cap.status, 0, cap.stderr);
	}

	const res = spawnSync(process.execPath, [DIST_CLI, "distill", workdir, "--json"], { env, encoding: "utf-8" });
	assert.equal(res.status, 0, res.stderr);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.stubs.length, 1);
	assert.match(parsed.stubs[0].filename, /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/);
	assert.match(parsed.stubs[0].indexLine, /^- \[.+\]\(.+\.md\) — /);
	assert.match(parsed.stubs[0].markdown, /^source: scratchpad\/s[12]\.md$/m);

	const human = spawnSync(process.execPath, [DIST_CLI, "distill", workdir], { env, encoding: "utf-8" });
	assert.equal(human.status, 0, human.stderr);
	assert.ok(human.stdout.includes(parsed.stubs[0].filename));
	assert.ok(human.stdout.includes(parsed.stubs[0].indexLine));
});

test("dist/cli.js init --bootstrap scaffolds MEMORY.md and NOW.md in the project memory home", () => {
	const home = mkdtempSync(join(tmpdir(), "am-cli-init-boot-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const workdir = join(home, "repo");
	mkdirSync(workdir, { recursive: true });
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };

	const res = spawnSync(process.execPath, [DIST_CLI, "init", "--harnesses=claude-code", "--yes", "--bootstrap"], {
		cwd: workdir,
		env,
		encoding: "utf-8",
	});
	assert.equal(res.status, 0, res.stderr);

	const memDir = join(root, "projects", realpathSync.native(workdir).replace(/[^a-zA-Z0-9]/g, "-"), "memory");
	assert.equal(existsSync(join(memDir, "MEMORY.md")), true);
	assert.equal(existsSync(join(memDir, "NOW.md")), true);

	const aud = spawnSync(process.execPath, [DIST_CLI, "audit", memDir], { env, encoding: "utf-8" });
	assert.equal(aud.status, 0, aud.stdout);
	assert.ok(aud.stdout.includes("all healthy"));
});

test("usage string includes debug-tail and --lines=N", () => {
	const r = spawnSync(process.execPath, [CLI, "help"], { encoding: "utf-8" });
	assert.equal(r.status, 0);
	assert.ok(r.stdout.includes("debug-tail"));
	assert.ok(r.stdout.includes("--lines=N"));
});

test("debug-tail exits 0 with empty output (or [] with --json) when debug.log is missing", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-dbgtail-empty-"));
	const plain = spawnSync(process.execPath, [CLI, "debug-tail"], { env: envFor(root), encoding: "utf-8" });
	assert.equal(plain.status, 0);
	assert.equal(plain.stdout, "");

	const json = spawnSync(process.execPath, [CLI, "debug-tail", "--json"], { env: envFor(root), encoding: "utf-8" });
	assert.equal(json.status, 0);
	assert.deepEqual(JSON.parse(json.stdout), []);
});

test("hooks do not create debug.log when AGENT_MEMORY_DEBUG is unset or '0'", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-dbg-off-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const logPath = join(root, "debug.log");

	const envUnset = envFor(root);
	delete envUnset.AGENT_MEMORY_DEBUG;
	spawnSync(process.execPath, [CLI, "session-start"], { env: { ...envUnset, CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], {
		env: envUnset,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", tool_name: "Bash", tool_response: { exitCode: 1, stderr: "FAIL" } }),
		encoding: "utf-8",
	});
	assert.equal(existsSync(logPath), false);

	const envZero = { ...envUnset, AGENT_MEMORY_DEBUG: "0" };
	spawnSync(process.execPath, [CLI, "handoff", "--harness=claude-code"], {
		env: envZero,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", reason: "quit" }),
		encoding: "utf-8",
	});
	assert.equal(existsSync(logPath), false);
});

test("AGENT_MEMORY_DEBUG=1 traces hooks (redacted) and debug-tail --lines=2/--json returns tail", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-dbg-on-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const env = { ...envFor(root), AGENT_MEMORY_DEBUG: "1" };

	// 1. session-start (Claude Code)
	const ss = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...env, CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	assert.equal(ss.status, 0);

	// 2. session-start-codex
	const ssc = spawnSync(process.execPath, [CLI, "session-start-codex"], {
		env,
		input: JSON.stringify({ cwd: "/p", extraKey: 1 }),
		encoding: "utf-8",
	});
	assert.equal(ssc.status, 0);

	// 3. session-start-antigravity
	const ssa = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env,
		input: JSON.stringify({ cwd: "/p", workspacePaths: ["/p"] }),
		encoding: "utf-8",
	});
	assert.equal(ssa.status, 0);

	// 4. capture (non-failure mapped to null)
	const capOk = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], {
		env,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", tool_name: "Bash", tool_response: { exitCode: 0, stdout: "ok" } }),
		encoding: "utf-8",
	});
	assert.equal(capOk.status, 0);

	// 5. capture (failure with secrets in output/command)
	const capFail = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], {
		env,
		input: JSON.stringify({
			session_id: "s1",
			cwd: "/p",
			tool_name: "Bash",
			tool_input: { command: "curl -H 'Bearer secretBearer123' token=secretTok456" },
			tool_response: { exitCode: 1, stderr: "FAIL sk-proj-secretKey987654" },
		}),
		encoding: "utf-8",
	});
	assert.equal(capFail.status, 0);

	// 6. handoff
	const ho = spawnSync(process.execPath, [CLI, "handoff", "--harness=claude-code"], {
		env,
		input: JSON.stringify({ session_id: "s1", cwd: "/p", reason: "exit" }),
		encoding: "utf-8",
	});
	assert.equal(ho.status, 0);

	const logPath = join(root, "debug.log");
	assert.equal(existsSync(logPath), true);
	const logRaw = readFileSync(logPath, "utf-8");
	for (const secret of ["secretBearer123", "secretTok456", "sk-proj-secretKey987654"]) {
		assert.ok(!logRaw.includes(secret), `secret leaked in debug.log: ${secret}`);
	}

	const entries = logRaw.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	assert.equal(entries.length, 6);
	assert.deepEqual(entries.map((e) => e.event), [
		"session-start",
		"session-start-codex",
		"session-start-antigravity",
		"capture",
		"capture",
		"handoff",
	]);
	assert.deepEqual(entries[1].keys, ["cwd", "extraKey"]);
	assert.equal(entries[3].mapped, null);
	assert.equal((entries[4].mapped as { exitCode: number }).exitCode, 1);

	const tail2 = spawnSync(process.execPath, [CLI, "debug-tail", "--lines=2"], { env, encoding: "utf-8" });
	assert.equal(tail2.status, 0);
	const tailLines = tail2.stdout.trim().split("\n");
	assert.equal(tailLines.length, 2);
	assert.equal((JSON.parse(tailLines[0]) as { event: string }).event, "capture");
	assert.equal((JSON.parse(tailLines[1]) as { event: string }).event, "handoff");

	const tailJson = spawnSync(process.execPath, [CLI, "debug-tail", "--lines=2", "--json"], { env, encoding: "utf-8" });
	assert.equal(tailJson.status, 0);
	const tailArr = JSON.parse(tailJson.stdout) as string[];
	assert.equal(tailArr.length, 2);
	assert.equal((JSON.parse(tailArr[1]) as { event: string }).event, "handoff");
});

test("pre-invocation-antigravity is fail-open and consumes pending recall once; success capture clears resolved failures", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-recall-"));
	const memDir = seedMemory(root, new Date().toISOString().slice(0, 10));
	writeFileSync(
		join(memDir, "tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n before the bundler.\n",
		"utf-8",
	);
	const env = envFor(root);

	// 1. No pending recall yet → {}
	const empty = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-rec-1", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(empty.status, 0);
	assert.deepEqual(JSON.parse(empty.stdout), {});

	// 2. Failing capture with recall hit writes pending recall & emits {}
	const failCap = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-rec-1",
			workspacePaths: ["/p"],
			toolCall: { name: "run_command", args: { CommandLine: "node build.js" } },
			error: "error: EMFILE: too many open files at 1",
		}),
		encoding: "utf-8",
	});
	assert.equal(failCap.status, 0);
	assert.deepEqual(JSON.parse(failCap.stdout), {});

	// 3. PreInvocation consumes pending recall once and injects systemMessage
	const pre1 = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-rec-1", workspacePaths: ["/p"] }),
		encoding: "utf-8",
	});
	assert.equal(pre1.status, 0);
	const parsed1 = JSON.parse(pre1.stdout);
	assert.equal(parsed1.injectSteps.length, 1);
	assert.ok(parsed1.injectSteps[0].systemMessage.systemMessage.startsWith("Known fix"));

	// 4. Second PreInvocation sees nothing left → {}
	const pre2 = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-rec-1", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(pre2.status, 0);
	assert.deepEqual(JSON.parse(pre2.stdout), {});

	// 5. Garbage stdin & missing home are fail-open → {}
	const garbage = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: "not json",
		encoding: "utf-8",
	});
	assert.equal(garbage.status, 0);
	assert.deepEqual(JSON.parse(garbage.stdout), {});

	// 6. Succeeding capture for same command resolves the open failure → handoff has unresolved: 0
	const okCap = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-rec-1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "node build.js" } },
			toolResponse: { exitCode: 0 },
		}),
		encoding: "utf-8",
	});
	assert.equal(okCap.status, 0);
	assert.deepEqual(JSON.parse(okCap.stdout), {});

	const stop = spawnSync(process.execPath, [CLI, "handoff", "--harness=antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-rec-1", cwd: "/p", terminationReason: "NO_TOOL_CALL" }),
		encoding: "utf-8",
	});
	assert.equal(stop.status, 0);
	assert.deepEqual(JSON.parse(stop.stdout), {});

	const ss = spawnSync(process.execPath, [CLI, "session-start-antigravity"], {
		env,
		input: JSON.stringify({ cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(ss.status, 0);
	const ssMsg = JSON.parse(ss.stdout).injectSteps[0].systemMessage.systemMessage as string;
	assert.ok(!ssMsg.includes("unresolved failure"), `expected resolved failure not to trigger pointer, got:\n${ssMsg}`);
});

function seedGlobalMemory(root: string, modified = new Date().toISOString().slice(0, 10)) {
	const dir = join(root, "global", "memory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "MEMORY.md"), "# Global Index\n- [prefs](prefs.md) — user prefs. Read when: always.\n");
	writeFileSync(
		join(dir, "prefs.md"),
		`---\nname: prefs\ndescription: user prefs\ntags:\n  - type/user\nmetadata:\n  node_type: memory\n  type: user\n  modified: ${modified}\n---\n# Prefs\n`,
	);
	return dir;
}

test("renderSessionMemory combines project + global memory cleanly and returns null when neither exists", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-render-session-"));
	const prev = process.env.AGENT_MEMORY_HOME;
	process.env.AGENT_MEMORY_HOME = root;
	try {
		assert.equal(renderSessionMemory("/no-such-project"), null);

		const gDir = seedGlobalMemory(root);
		const globalOnly = renderSessionMemory("/no-such-project");
		assert.ok(globalOnly);
		assert.ok(globalOnly.includes(gDir));

		const pDir = seedMemory(root, new Date().toISOString().slice(0, 10));
		const both = renderSessionMemory("/p");
		assert.ok(both);
		assert.ok(both.includes(pDir));
		assert.ok(both.includes(gDir));
		assert.ok(both.indexOf(pDir) < both.indexOf(gDir), "project memory should precede global memory");
		assert.ok(both.includes("## NOW.md (current state digest)"), "NOW.md content should be injected");
		assert.ok(both.includes("## MEMORY.md (memory index)"), "MEMORY.md content should be injected");
	} finally {
		if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
	}
});

test("session-start, session-start-codex, and session-start-antigravity include global memory alongside project memory", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-ss-global-"));
	const today = new Date().toISOString().slice(0, 10);
	const pDir = seedMemory(root, today);
	const gDir = seedGlobalMemory(root, today);
	const env = envFor(root);

	const claude = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...env, CLAUDE_PROJECT_DIR: "/p" }, encoding: "utf-8" });
	assert.equal(claude.status, 0);
	assert.ok(claude.stdout.includes(pDir));
	assert.ok(claude.stdout.includes(gDir));

	const codex = spawnSync(process.execPath, [CLI, "session-start-codex"], { env, input: JSON.stringify({ cwd: "/p" }), encoding: "utf-8" });
	assert.equal(codex.status, 0);
	const codexCtx = JSON.parse(codex.stdout).hookSpecificOutput.additionalContext as string;
	assert.ok(codexCtx.includes(pDir) && codexCtx.includes(gDir));

	const agy = spawnSync(process.execPath, [CLI, "session-start-antigravity"], { env, input: JSON.stringify({ cwd: "/p" }), encoding: "utf-8" });
	assert.equal(agy.status, 0);
	const agyMsg = JSON.parse(agy.stdout).injectSteps[0].systemMessage.systemMessage as string;
	assert.ok(agyMsg.includes(pDir) && agyMsg.includes(gDir));

	// Global-only (no project memory for /unseeded): still emits global memory
	const gOnly = spawnSync(process.execPath, [CLI, "session-start"], { env: { ...env, CLAUDE_PROJECT_DIR: "/unseeded" }, encoding: "utf-8" });
	assert.equal(gOnly.status, 0);
	assert.ok(gOnly.stdout.includes(gDir));
});

test("search queries project first, then global, deduplicates, caps, and works with global-only", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-search-global-"));
	const prev = process.env.AGENT_MEMORY_HOME;
	process.env.AGENT_MEMORY_HOME = root;
	try {
		const workdir = join(root, "proj");
		mkdirSync(workdir, { recursive: true });
		const gDir = globalMemoryHome();
		mkdirSync(gDir, { recursive: true });
		writeFileSync(join(gDir, "common.md"), "## Shared\nshared ulimit advice\n\n## Global\nglobal ulimit advice\n", "utf-8");

		// Global-only search (no project memory dir yet)
		const globalOnly = spawnSync(process.execPath, [CLI, "search", "ulimit"], { cwd: workdir, env: envFor(root), encoding: "utf-8" });
		assert.equal(globalOnly.status, 0);
		assert.match(globalOnly.stdout, /common\.md: shared ulimit advice/);
		assert.match(globalOnly.stdout, /common\.md: global ulimit advice/);

		// Now add project memory with one duplicate section and one unique section
		const pDir = memoryHomeFor(realpathSync.native(workdir));
		mkdirSync(pDir, { recursive: true });
		writeFileSync(join(pDir, "common.md"), "## Shared\nshared ulimit advice\n\n## Project\nproject ulimit advice\n", "utf-8");

		const combined = spawnSync(process.execPath, [CLI, "search", "ulimit"], { cwd: workdir, env: envFor(root), encoding: "utf-8" });
		assert.equal(combined.status, 0);
		const lines = combined.stdout.trim().split("\n");
		assert.deepEqual(lines, [
			"common.md: shared ulimit advice",
			"common.md: project ulimit advice",
			"common.md: global ulimit advice",
		]);
	} finally {
		if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
	}
});

test("capture recall searches global memory after project memory, deduplicates, and caps hits", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-recall-global-"));
	seedMemory(root);
	const gDir = seedGlobalMemory(root);
	writeFileSync(
		join(gDir, "global-tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n globally.\n",
		"utf-8",
	);
	const payload = JSON.stringify({
		session_id: "s1",
		tool_name: "Bash",
		cwd: "/p",
		tool_input: { command: "node build.js" },
		tool_response: { stdout: "", stderr: "error: EMFILE: too many open files at 1", exitCode: 1 },
	});

	// Global-only hit (no project match)
	const r1 = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], { env: envFor(root), input: payload, encoding: "utf-8" });
	assert.equal(r1.status, 0);
	const out1 = JSON.parse(r1.stdout);
	assert.equal(out1.hookSpecificOutput.hookEventName, "PostToolUse");
	assert.ok(out1.hookSpecificOutput.additionalContext.includes("global-tools.md"));

	// Add identical hit in project memory + second distinct project hit -> deduped, capped at 2 (project wins)
	const pDir = join(root, "projects", "-p", "memory");
	writeFileSync(
		join(pDir, "global-tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n globally.\n",
		"utf-8",
	);
	writeFileSync(
		join(pDir, "proj-tools.md"),
		"error: emfile: too many open files at # — fix: reduce concurrency.\n",
		"utf-8",
	);
	const r2 = spawnSync(process.execPath, [CLI, "capture", "--harness=claude-code"], { env: envFor(root), input: payload, encoding: "utf-8" });
	assert.equal(r2.status, 0);
	const ctx2 = JSON.parse(r2.stdout).hookSpecificOutput.additionalContext as string;
	assert.equal(ctx2.split("\n").filter((l) => l.startsWith("- ")).length, 2);
});

test("cross-plan (Plan 1 + Plan 4): Antigravity capture recalls from global memory via pending recall + PreInvocation", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-global-"));
	seedMemory(root);
	const gDir = seedGlobalMemory(root);
	writeFileSync(
		join(gDir, "global-tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n globally.\n",
		"utf-8",
	);
	const env = envFor(root);

	const cap = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-glob-1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "node build.js" } },
			error: "error: EMFILE: too many open files at 1",
		}),
		encoding: "utf-8",
	});
	assert.equal(cap.status, 0);
	assert.deepEqual(JSON.parse(cap.stdout), {});

	const pre = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-glob-1", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(pre.status, 0);
	const msg = JSON.parse(pre.stdout).injectSteps[0].systemMessage.systemMessage as string;
	assert.ok(msg.startsWith("Known fix"));
	assert.ok(msg.includes("global-tools.md"));
});

test("cross-plan (Plan 1 + Plan 6): AGENT_MEMORY_DEBUG=1 traces pre-invocation-antigravity and Antigravity success resolution (redacted)", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-dbg-"));
	const memDir = seedMemory(root, new Date().toISOString().slice(0, 10));
	writeFileSync(
		join(memDir, "tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n.\n",
		"utf-8",
	);
	const env = { ...envFor(root), AGENT_MEMORY_DEBUG: "1" };

	// 1. PreInvocation with no pending recall
	const preEmpty = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-dbg-1", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(preEmpty.status, 0);

	// 2. Failing capture queues pending recall
	const failCap = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-dbg-1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "TOKEN=\"cmdSecret123\" node build.js" } },
			error: "error: EMFILE: too many open files at 1",
		}),
		encoding: "utf-8",
	});
	assert.equal(failCap.status, 0);

	// 3. PreInvocation injects pending recall
	const preHit = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "ag-dbg-1", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(preHit.status, 0);

	// 4. Success capture resolves open failure
	const okCap = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-dbg-1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "TOKEN=\"cmdSecret123\" node build.js" } },
			toolResponse: { exitCode: 0 },
		}),
		encoding: "utf-8",
	});
	assert.equal(okCap.status, 0);

	// 5. Success capture with no matching open failure
	const okUnmatched = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "ag-dbg-1",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
			toolResponse: { exitCode: 0 },
		}),
		encoding: "utf-8",
	});
	assert.equal(okUnmatched.status, 0);

	const logRaw = readFileSync(join(root, "debug.log"), "utf-8");
	assert.ok(!logRaw.includes("cmdSecret123"), "quoted command secret leaked into debug.log");
	const entries = logRaw.trim().split("\n").map((l) => JSON.parse(l) as { event: string; note?: string; keys?: string[] });
	assert.equal(entries.length, 5);
	assert.equal(entries[0].event, "pre-invocation-antigravity");
	assert.equal(entries[0].note, "no pending recall");
	assert.equal(entries[1].note, "appended failure + queued recall");
	assert.equal(entries[2].event, "pre-invocation-antigravity");
	assert.equal(entries[2].note, "injected pending recall");
	assert.deepEqual(entries[2].keys, ["conversationId", "cwd"]);
	assert.equal(entries[3].event, "capture");
	assert.equal(entries[3].note, "resolved open failure");
	assert.equal(entries[4].event, "capture");
	assert.equal(entries[4].note, "success (no matching open failure)");
});

test("cross-plan (Plan 3 + Plan 5): bootstrap canonicalizes git worktrees and subdirectories to repo memory home", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-boot-canon-"));
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-boot-git-")));
	const repo = join(base, "repo");
	mkdirSync(repo, { recursive: true });
	assert.equal(spawnSync("git", ["init"], { cwd: repo, encoding: "utf-8" }).status, 0);
	assert.equal(
		spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"], { cwd: repo, encoding: "utf-8" }).status,
		0,
	);
	const subdir = join(repo, "packages", "web");
	mkdirSync(subdir, { recursive: true });
	const wt = join(base, "wt");
	assert.equal(spawnSync("git", ["worktree", "add", wt, "-b", "wt-boot"], { cwd: repo, encoding: "utf-8" }).status, 0);

	const env = envFor(root);
	const expectedDir = join(root, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"), "memory");

	const rSub = spawnSync(process.execPath, [CLI, "bootstrap", subdir, "--json"], { env, encoding: "utf-8" });
	assert.equal(rSub.status, 0, rSub.stderr);
	const subOut = JSON.parse(rSub.stdout);
	assert.equal(subOut.dir, expectedDir);
	assert.deepEqual(subOut.created, ["MEMORY.md", "NOW.md"]);

	const rWt = spawnSync(process.execPath, [CLI, "bootstrap", wt, "--json"], { env, encoding: "utf-8" });
	assert.equal(rWt.status, 0, rWt.stderr);
	const wtOut = JSON.parse(rWt.stdout);
	assert.equal(wtOut.dir, expectedDir);
	assert.deepEqual(wtOut.created, []);
	assert.deepEqual(wtOut.skipped, ["MEMORY.md", "NOW.md"]);
});

test("audit with no dir arg falls back to legacy non-canonical home when canonical does not exist", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-audit-fb-"));
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-audit-git-")));
	const repo = join(base, "repo");
	mkdirSync(repo, { recursive: true });
	assert.equal(spawnSync("git", ["init"], { cwd: repo, encoding: "utf-8" }).status, 0);
	const subdir = join(repo, "sub");
	mkdirSync(subdir, { recursive: true });
	const legacyDir = join(root, "projects", subdir.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
	mkdirSync(legacyDir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(legacyDir, "MEMORY.md"), "# Index\n");
	writeFileSync(join(legacyDir, "NOW.md"), `---\nname: NOW\ndescription: d\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: ${today}\n---\n# NOW\n`);

	const r = spawnSync(process.execPath, [CLI, "audit"], { cwd: subdir, env: envFor(root), encoding: "utf-8" });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.ok(r.stdout.includes(legacyDir));

	// When canonical dir also exists, no-arg audit prefers canonical over legacy raw
	const canonicalDir = join(root, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
	mkdirSync(canonicalDir, { recursive: true });
	writeFileSync(join(canonicalDir, "MEMORY.md"), "# Canonical Index\n");
	writeFileSync(join(canonicalDir, "NOW.md"), `---\nname: NOW\ndescription: d\ntags:\n  - type/project\nmetadata:\n  node_type: memory\n  type: project\n  modified: ${today}\n---\n# Canonical NOW\n`);

	const rCanon = spawnSync(process.execPath, [CLI, "audit"], { cwd: subdir, env: envFor(root), encoding: "utf-8" });
	assert.equal(rCanon.status, 0, rCanon.stdout + rCanon.stderr);
	assert.ok(rCanon.stdout.includes(canonicalDir));
	assert.ok(!rCanon.stdout.includes(legacyDir));

	// When neither exists, no-arg audit exits 2 (cannot read canonical path)
	const emptyRoot = mkdtempSync(join(tmpdir(), "hm-audit-none-"));
	const rNone = spawnSync(process.execPath, [CLI, "audit"], { cwd: subdir, env: envFor(emptyRoot), encoding: "utf-8" });
	assert.equal(rNone.status, 2);
	assert.match(rNone.stderr, /cannot read/);
});

test("debug-tail handles --lines=0, invalid --lines=abc fallback, and negative --lines=-5 fallback", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-dbgtail-flags-"));
	const env = { ...envFor(root), AGENT_MEMORY_DEBUG: "1" };
	seedMemory(root, new Date().toISOString().slice(0, 10));

	for (const idx of [1, 2, 3]) {
		const r = spawnSync(process.execPath, [CLI, "session-start"], {
			env: { ...env, CLAUDE_PROJECT_DIR: `/p-${idx}` },
			encoding: "utf-8",
		});
		assert.equal(r.status, 0);
	}

	const zeroPlain = spawnSync(process.execPath, [CLI, "debug-tail", "--lines=0"], { env, encoding: "utf-8" });
	assert.equal(zeroPlain.status, 0);
	assert.equal(zeroPlain.stdout, "");

	const zeroJson = spawnSync(process.execPath, [CLI, "debug-tail", "--lines=0", "--json"], { env, encoding: "utf-8" });
	assert.equal(zeroJson.status, 0);
	assert.deepEqual(JSON.parse(zeroJson.stdout), []);

	// Invalid or negative --lines falls back to default 50
	for (const flag of ["--lines=abc", "--lines=-5"]) {
		const r = spawnSync(process.execPath, [CLI, "debug-tail", flag, "--json"], { env, encoding: "utf-8" });
		assert.equal(r.status, 0);
		assert.equal(JSON.parse(r.stdout).length, 3, `expected default 50 fallback for ${flag}`);
	}
});

test("pre-invocation-antigravity traces empty stdin, missing-home, hit, parse-error, and normalizes empty conversationId", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-agy-pre-dbg-"));
	const env = { ...envFor(root), AGENT_MEMORY_DEBUG: "1" };

	// 1. Empty stdin with no memory home for cwd
	const missingCwd = mkdtempSync(join(tmpdir(), "hm-agy-missing-"));
	const emptyNoHome = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		cwd: missingCwd,
		env,
		input: "",
		encoding: "utf-8",
	});
	assert.equal(emptyNoHome.status, 0);
	assert.deepEqual(JSON.parse(emptyNoHome.stdout), {});

	// 2. Valid JSON with missing home
	const missingHome = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "c1", cwd: "/nope-dir" }),
		encoding: "utf-8",
	});
	assert.equal(missingHome.status, 0);
	assert.deepEqual(JSON.parse(missingHome.stdout), {});

	// 3. Parse error on malformed JSON
	const parseErr = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: "{bad-json",
		encoding: "utf-8",
	});
	assert.equal(parseErr.status, 0);
	assert.deepEqual(JSON.parse(parseErr.stdout), {});

	// 4. Empty conversationId in capture queues under 'unknown' and PreInvocation with '' consumes it
	const memDir = seedMemory(root, new Date().toISOString().slice(0, 10));
	writeFileSync(
		join(memDir, "tools.md"),
		"error: emfile: too many open files at # — fix: raise ulimit -n.\n",
		"utf-8",
	);
	const capEmptyId = spawnSync(process.execPath, [CLI, "capture", "--harness=antigravity"], {
		env,
		input: JSON.stringify({
			conversationId: "",
			cwd: "/p",
			toolCall: { name: "run_command", args: { CommandLine: "node build.js" } },
			error: "error: EMFILE: too many open files at 1",
		}),
		encoding: "utf-8",
	});
	assert.equal(capEmptyId.status, 0);

	const preHit = spawnSync(process.execPath, [CLI, "pre-invocation-antigravity"], {
		env,
		input: JSON.stringify({ conversationId: "", cwd: "/p" }),
		encoding: "utf-8",
	});
	assert.equal(preHit.status, 0);
	assert.match(JSON.parse(preHit.stdout).injectSteps[0].systemMessage.systemMessage, /Known fix/);

	const entries = readFileSync(join(root, "debug.log"), "utf-8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as { event: string; note?: string });
	assert.equal(entries.length, 5);
	assert.equal(entries[0].event, "pre-invocation-antigravity");
	assert.equal(entries[0].note, "no memory home");
	assert.equal(entries[1].event, "pre-invocation-antigravity");
	assert.equal(entries[1].note, "no memory home");
	assert.equal(entries[2].event, "pre-invocation-antigravity");
	assert.match(entries[2].note ?? "", /^error:/);
	assert.equal(entries[3].event, "capture");
	assert.equal(entries[3].note, "appended failure + queued recall");
	assert.equal(entries[4].event, "pre-invocation-antigravity");
	assert.equal(entries[4].note, "injected pending recall");
});

test("bootstrap and distill human-readable output and no-arg cwd resolution", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-boot-human-"));
	const workdir = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-cli-boot-cwd-")));
	const env = envFor(root);

	const b1 = spawnSync(process.execPath, [CLI, "bootstrap"], { cwd: workdir, env, encoding: "utf-8" });
	assert.equal(b1.status, 0, b1.stderr);
	assert.match(b1.stdout, /memory home:/);
	assert.match(b1.stdout, /created: MEMORY\.md, NOW\.md/);

	const b2 = spawnSync(process.execPath, [CLI, "bootstrap"], { cwd: workdir, env, encoding: "utf-8" });
	assert.equal(b2.status, 0, b2.stderr);
	assert.match(b2.stdout, /skipped: MEMORY\.md, NOW\.md/);

	const dEmpty = spawnSync(process.execPath, [CLI, "distill"], { cwd: workdir, env, encoding: "utf-8" });
	assert.equal(dEmpty.status, 0, dEmpty.stderr);
	assert.match(dEmpty.stdout, /no lesson candidates found in/);
});

test("CLI supports --help, -h, --version, and -v", () => {
	for (const flag of ["help", "--help", "-h"]) {
		const res = spawnSync(process.execPath, [CLI, flag], { encoding: "utf-8" });
		assert.equal(res.status, 0, `${flag} failed: ${res.stderr}`);
		assert.match(res.stdout, /usage: agent-memory/);
	}
	for (const flag of ["--version", "-v"]) {
		const res = spawnSync(process.execPath, [CLI, flag], { encoding: "utf-8" });
		assert.equal(res.status, 0, `${flag} failed: ${res.stderr}`);
		assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
	}
});

test("now: append, --replace, --json, auto-bootstrap, and missing-arg exit 1", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-now-"));
	const workdir = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-cli-now-cwd-")));
	const env = envFor(root);
	const today = new Date().toISOString().slice(0, 10);

	// Missing <text> -> exit 1 with usage
	const missing = spawnSync(process.execPath, [CLI, "now", `--cwd=${workdir}`], { env, encoding: "utf-8" });
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /usage: agent-memory now/);

	// First append auto-bootstraps home and prints file path
	const r1 = spawnSync(process.execPath, [CLI, "now", "Working on auth", `--cwd=${workdir}`], { env, encoding: "utf-8" });
	assert.equal(r1.status, 0, r1.stderr);
	const nowPath = r1.stdout.trim();
	assert.ok(nowPath.endsWith("NOW.md"), nowPath);
	const c1 = readFileSync(nowPath, "utf-8");
	assert.ok(c1.includes("- Working on auth\n"));
	assert.ok(c1.includes(`modified: ${today}`));

	// Second append with --json returns { dir, file, bytes, modifiedDate }
	const r2 = spawnSync(process.execPath, [CLI, "now", "Added tests", `--cwd=${workdir}`, "--json"], { env, encoding: "utf-8" });
	assert.equal(r2.status, 0, r2.stderr);
	const j2 = JSON.parse(r2.stdout) as { dir: string; file: string; bytes: number; modifiedDate: string };
	assert.deepEqual(Object.keys(j2).sort(), ["bytes", "dir", "file", "modifiedDate"]);
	assert.equal(j2.file, "NOW.md");
	assert.equal(j2.modifiedDate, today);
	assert.ok(j2.bytes > 0);
	const c2 = readFileSync(nowPath, "utf-8");
	assert.ok(c2.includes("- Working on auth\n"));
	assert.ok(c2.includes("- Added tests\n"));

	// --replace replaces body while preserving valid frontmatter and stamping modified
	const r3 = spawnSync(process.execPath, [CLI, "now", "Fresh focus", `--cwd=${workdir}`, "--replace", "--json"], { env, encoding: "utf-8" });
	assert.equal(r3.status, 0, r3.stderr);
	const j3 = JSON.parse(r3.stdout) as { dir: string; file: string; bytes: number; modifiedDate: string };
	assert.equal(j3.modifiedDate, today);
	const c3 = readFileSync(nowPath, "utf-8");
	assert.ok(c3.includes("Fresh focus"));
	assert.ok(!c3.includes("Working on auth"));
	assert.ok(!c3.includes("Added tests"));

	const aud = auditDir(j3.dir);
	assert.ok(aud);
	assert.equal(aud.report.indexProblems.length, 0);
	assert.equal(aud.report.report.filter((f) => f.issues.length > 0).length, 0);
});

test("remember: create, append, kebab normalization, --scope=global, auditDir 0 issues, and missing-arg exit 1", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-rem-"));
	const workdir = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-cli-rem-cwd-")));
	const env = envFor(root);
	const today = new Date().toISOString().slice(0, 10);

	// Missing args -> exit 1 with usage
	for (const argv of [["remember"], ["remember", "redis-cache"], ["remember", "---", "note"]]) {
		const bad = spawnSync(process.execPath, [CLI, ...argv, `--cwd=${workdir}`], { env, encoding: "utf-8" });
		assert.equal(bad.status, 1, `expected exit 1 for ${argv.join(" ")}`);
		assert.match(bad.stderr, /usage: agent-memory remember/);
	}

	// Create new topic (normalized to kebab-case .md)
	const c1 = spawnSync(process.execPath, [CLI, "remember", "Redis Cache", "Use TTL 300s for sessions", `--cwd=${workdir}`], { env, encoding: "utf-8" });
	assert.equal(c1.status, 0, c1.stderr);
	const topicPath = c1.stdout.trim();
	assert.ok(topicPath.endsWith("redis-cache.md"), topicPath);
	const body1 = readFileSync(topicPath, "utf-8");
	assert.ok(body1.includes("type/reference"));
	assert.ok(body1.includes(`modified: ${today}`));
	assert.ok(body1.includes("# Redis Cache\n\nUse TTL 300s for sessions\n"));

	// Append to existing topic (accepting .md suffix) with --json
	const c2 = spawnSync(process.execPath, [CLI, "remember", "redis-cache.md", "Prefix keys with v2:", `--cwd=${workdir}`, "--json"], { env, encoding: "utf-8" });
	assert.equal(c2.status, 0, c2.stderr);
	const j2 = JSON.parse(c2.stdout) as { dir: string; file: string; bytes: number; modifiedDate: string };
	assert.equal(j2.file, "redis-cache.md");
	assert.equal(j2.modifiedDate, today);
	const body2 = readFileSync(topicPath, "utf-8");
	assert.ok(body2.includes("Use TTL 300s for sessions"));
	assert.ok(body2.includes("\nPrefix keys with v2:\n"));
	const memIdx = readFileSync(join(j2.dir, "MEMORY.md"), "utf-8");
	assert.equal(memIdx.match(/\]\(redis-cache\.md\)/g)?.length, 1);

	const pAud = auditDir(j2.dir);
	assert.ok(pAud);
	assert.equal(pAud.report.indexProblems.length, 0);
	assert.equal(pAud.report.report.filter((f) => f.issues.length > 0).length, 0);

	// --scope=global creates topic in global memory home and passes auditDir
	const g1 = spawnSync(process.execPath, [CLI, "remember", "git-style", "Always squash-merge", "--scope=global", "--json"], { env, encoding: "utf-8" });
	assert.equal(g1.status, 0, g1.stderr);
	const gj = JSON.parse(g1.stdout) as { dir: string; file: string; bytes: number; modifiedDate: string };
	assert.equal(gj.dir, join(root, "global", "memory"));
	assert.equal(gj.file, "git-style.md");
	assert.equal(gj.modifiedDate, today);
	const gAud = auditDir(gj.dir);
	assert.ok(gAud);
	assert.equal(gAud.report.indexProblems.length, 0);
	assert.equal(gAud.report.report.filter((f) => f.issues.length > 0).length, 0);

	// --help lists now and remember
	const help = spawnSync(process.execPath, [CLI, "--help"], { env, encoding: "utf-8" });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /\bnow\b/);
	assert.match(help.stdout, /\bremember\b/);
});

test("universal --home=<path> flag sets AGENT_MEMORY_HOME before or after the subcommand", () => {
	const root = mkdtempSync(join(tmpdir(), "hm-cli-homeflag-"));
	seedMemory(root, new Date().toISOString().slice(0, 10));
	const cleanEnv: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: "/p" };
	delete cleanEnv.AGENT_MEMORY_HOME;

	// --home= before subcommand
	const before = spawnSync(process.execPath, [CLI, `--home=${root}`, "session-start"], { env: cleanEnv, encoding: "utf-8" });
	assert.equal(before.status, 0, before.stderr);
	assert.ok(before.stdout.includes("Memory ("), `expected memory report:\n${before.stdout}`);
	assert.ok(before.stdout.includes(root), `expected root in report:\n${before.stdout}`);

	// --home= after subcommand (overrides a wrong AGENT_MEMORY_HOME)
	const after = spawnSync(process.execPath, [CLI, "session-start", `--home=${root}`], {
		env: { ...cleanEnv, AGENT_MEMORY_HOME: join(root, "wrong") },
		encoding: "utf-8",
	});
	assert.equal(after.status, 0, after.stderr);
	assert.ok(after.stdout.includes("Memory ("), `expected memory report:\n${after.stdout}`);
	assert.ok(after.stdout.includes(root), `expected root in report:\n${after.stdout}`);
});
