import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeBin } from "../src/core/nodebin.ts";
import { canonicalProjectDir, slug } from "../src/core/paths.ts";
import { commandString } from "../src/harnesses/claude-code.ts";

/** Spawn the BUILT CLI (dist), never src — copyBin must run in a real dist context. */
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const CODEX_HOOK = process.platform === "win32" ? "session-start-codex.cmd" : "session-start-codex.sh";

function t() {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	// Seed all three harness homes so detect() finds them.
	mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	return { home, root, env };
}

/** Full recursive snapshot of path → bytes, for before/after comparisons. */
function snapshot(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string, prefix: string) => {
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			const key = `${prefix}/${name}`;
			const s = statSync(p);
			if (s.isDirectory()) walk(p, key);
			else out.set(key, readFileSync(p, "utf-8"));
		}
	};
	if (existsSync(dir)) walk(dir, "");
	return out;
}

test("init wires all three harnesses + bin + manifest, idempotently", () => {
	const { home, root, env } = t();
	const r1 = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r1.status, 0, `first init failed: ${r1.stderr}`);

	// bin copied from dist
	assert.equal(existsSync(join(root, "bin", "cli.js")), true);

	// claude-code
	const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf-8")) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
	assert.ok(settings.hooks.SessionStart.some((g) => g.hooks.some((h) => /bin[/\\]cli\.js".*session-start/.test(h.command))));
	assert.ok(existsSync(join(home, ".claude", "commands", "memory-audit.md")));
	assert.ok(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf-8").includes("<!-- BEGIN agent-memory -->"));

	// codex
	assert.ok(readFileSync(join(home, ".codex", "hooks.json"), "utf-8").includes(CODEX_HOOK));
	assert.ok(existsSync(join(root, "bin", CODEX_HOOK)));
	const agentsMd = readFileSync(join(home, ".codex", "AGENTS.md"), "utf-8");
	assert.ok(agentsMd.includes("# BEGIN agent-memory"));
	assert.ok(existsSync(join(home, ".codex", "prompts", "memory.md")));

	// opencode
	assert.ok(existsSync(join(home, ".config", "opencode", "plugins", "agent-memory.ts")));

	// manifest written with all three harness records
	const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf-8"));
	for (const k of ["claude-code", "codex", "opencode"]) assert.ok(manifest.harnesses[k], `manifest missing ${k}`);

	// idempotency: re-run changes no file bytes (settings/config/AGENTS.md snapshot)
	const files = {
		settings: join(home, ".claude", "settings.json"),
		hooks: join(home, ".codex", "hooks.json"),
		agentsMd: join(home, ".codex", "AGENTS.md"),
	};
	const before = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf-8")]));
	const r2 = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r2.status, 0, `second init failed: ${r2.stderr}`);
	for (const [k, p] of Object.entries(files)) assert.equal(readFileSync(p, "utf-8"), before[k], `${k} changed on re-run`);
});

test("init --print emits snippets, writes nothing, exits 0", () => {
	const { home, root, env } = t();
	const before = snapshot(home);
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--print"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `print mode failed: ${r.stderr}`);
	assert.ok(r.stdout.includes("session-start"));
	for (const event of ["SessionStart", "PostToolUseFailure", "SessionEnd"]) assert.ok(r.stdout.includes(`"${event}"`), `${event} missing from the preview`);
	assert.deepEqual(snapshot(home), before); // nothing written
	assert.equal(existsSync(join(root, "bin")), false);
	assert.equal(existsSync(join(root, "install-manifest.json")), false);
});

test("init --print emits the EXACT commandString (--home=-baked) for a custom root", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const customRoot = join(home, "custom-mem");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: customRoot };
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--print"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `print mode failed: ${r.stderr}`);
	// The printed command must be the single-source-of-truth commandString.
	assert.ok(
		r.stdout.includes(JSON.stringify(commandString(customRoot))),
		`--print output does not contain commandString(customRoot):\n${r.stdout}`,
	);
});

test("init --yes accepts all detected harnesses without --harnesses", () => {
	const { home, root, env } = t();
	const r = spawnSync(process.execPath, [CLI, "init", "--yes"], { env, encoding: "utf-8", input: "" });
	assert.equal(r.status, 0, `init --yes failed: ${r.stderr}`);
	const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf-8"));
	assert.deepEqual(Object.keys(manifest.harnesses).sort(), ["claude-code", "codex", "opencode"]);
});

test("AGENT_MEMORY_HOME=<custom>: codex wrapper embeds the absolute root + baked env and injects WITHOUT the env var", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".codex"), { recursive: true });
	const customRoot = join(home, "custom-mem");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: customRoot };
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=codex", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `init failed: ${r.stderr}`);

	const wrapperPath = join(customRoot, "bin", CODEX_HOOK);
	const wrapper = readFileSync(wrapperPath, "utf-8");
	assert.ok(!wrapper.includes("__HARNESS_MEMORY_ROOT__"), "placeholder not rendered");
	if (process.platform === "win32") {
		assert.ok(wrapper.includes(`"${nodeBin()}" "${join(customRoot, "bin", "cli.js")}" --home="${customRoot}" session-start-codex`),
			`wrapper does not embed the custom absolute root + node binary:\n${wrapper}`);
	} else {
		assert.ok(wrapper.includes(`AGENT_MEMORY_HOME="${customRoot}"`),
			`wrapper does not bake AGENT_MEMORY_HOME:\n${wrapper}`);
		assert.ok(wrapper.includes(`exec "${nodeBin()}" "${join(customRoot, "bin", "cli.js")}" session-start-codex`),
			`wrapper does not embed the custom absolute root + node binary:\n${wrapper}`);
	}

	// Seed the memory home for cwd under the CUSTOM root, then invoke the
	// wired wrapper WITHOUT AGENT_MEMORY_HOME in its environment.
	const projDir = join(home, "proj-codex");
	mkdirSync(projDir, { recursive: true });
	const memDir = join(customRoot, "projects", slug(canonicalProjectDir(projDir)), "memory");
	mkdirSync(memDir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(memDir, "MEMORY.md"), "# Memory\n\n- [NOW.md](NOW.md)\n", "utf-8");
	writeFileSync(join(memDir, "NOW.md"), `---\nmetadata:\n  modified: ${today}\n---\n\n# NOW\n`, "utf-8");
	const cleanEnv = { ...process.env, HOME: home, USERPROFILE: home };
	delete cleanEnv.AGENT_MEMORY_HOME;
	const hook = process.platform === "win32"
		? spawnSync("cmd.exe", ["/c", wrapperPath], { env: cleanEnv, input: JSON.stringify({ cwd: projDir }), encoding: "utf-8" })
		: spawnSync("sh", [wrapperPath], { env: cleanEnv, input: JSON.stringify({ cwd: projDir }), encoding: "utf-8" });
	assert.equal(hook.status, 0, `wrapper failed without the env var: ${hook.stderr}`);
	const parsed = JSON.parse(hook.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
	assert.equal(parsed.hookSpecificOutput?.hookEventName, "SessionStart");
	assert.ok(parsed.hookSpecificOutput?.additionalContext?.includes("Memory ("),
		`injected context does not contain the report:\n${hook.stdout}`);
	assert.ok(parsed.hookSpecificOutput?.additionalContext?.includes(customRoot),
		`injected context does not reference the CUSTOM root:\n${hook.stdout}`);
});

test("AGENT_MEMORY_HOME=<custom>: claude-code hook command bakes --home= and injects WITHOUT the env var", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const customRoot = join(home, "custom-mem");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: customRoot };
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `init failed: ${r.stderr}`);

	// The wired command must carry --home= and nodeBin() baked at install time.
	const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf-8")) as {
		hooks?: { SessionStart?: Array<{ hooks?: Array<{ command?: string }> }> };
	};
	const cmd = settings.hooks?.SessionStart?.flatMap((g) => g.hooks ?? []).map((h) => h.command ?? "").find((c) => /bin[/\\]cli\.js".*session-start/.test(c));
	assert.ok(cmd, "session-start hook not wired");
	assert.ok(cmd.includes(`--home="${customRoot}"`), `command does not bake --home=: ${cmd}`);
	assert.ok(cmd.includes(`"${nodeBin()}"`), `command does not bake the node binary: ${cmd}`);

	// Invoke the EXACT wired command WITHOUT AGENT_MEMORY_HOME in the environment.
	const projDir = join(home, "proj");
	mkdirSync(projDir, { recursive: true });
	const memDir = join(customRoot, "projects", slug(canonicalProjectDir(projDir)), "memory");
	mkdirSync(memDir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(memDir, "MEMORY.md"), "# Memory\n\n- [NOW.md](NOW.md)\n", "utf-8");
	writeFileSync(join(memDir, "NOW.md"), `---\nmetadata:\n  modified: ${today}\n---\n\n# NOW\n`, "utf-8");
	const cleanEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: projDir };
	delete cleanEnv.AGENT_MEMORY_HOME;
	const hook = spawnSync(cmd, { shell: true, env: cleanEnv, encoding: "utf-8" });
	assert.equal(hook.status, 0, `hook failed without the env var: ${hook.stderr}`);
	assert.ok(hook.stdout.trim().length > 0, "hook stdout is EMPTY (silent no-op injection)");
	assert.ok(hook.stdout.includes("Memory ("), `hook stdout lacks the report header:\n${hook.stdout}`);
});

test("the installed CLI runs on Node versions that do not detect ES modules (20.0–20.18, 22.0–22.6)", () => {
	const { root, env } = t();
	assert.equal(spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" }).status, 0);
	const r = spawnSync(process.execPath, ["--no-experimental-detect-module", join(root, "bin", "cli.js"), "--version"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf-8")).version);

	// installing another home from the installed copy, which has no package.json one level up
	const other = join(root, "..", "other-home");
	const again = spawnSync(process.execPath, [join(root, "bin", "cli.js"), `--home=${other}`, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
	assert.equal(again.status, 0, again.stderr);
	assert.equal(readFileSync(join(other, "bin", "package.json"), "utf-8"), readFileSync(join(root, "bin", "package.json"), "utf-8"));
});

test("re-running init from the INSTALLED CLI is a clean no-op rewire (self-copy guard)", () => {
	const { home, root, env } = t();
	const r1 = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r1.status, 0, `first init failed: ${r1.stderr}`);

	// Re-run init via the installed bin — buildRoot === dest would crash cpSync
	// without the realpath guard.
	const installed = join(root, "bin", "cli.js");
	const r2 = spawnSync(process.execPath, [installed, "init", "--harnesses=claude-code,codex,opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r2.status, 0, `re-init from installed CLI failed: ${r2.stderr}`);
	assert.equal(existsSync(installed), true, "installed cli.js vanished");
});

test("opencode-plugin smoke: the CLI audit subcommand the plugin spawns exits 0 with a report", () => {
	// The plugin calls: node <MEMORY_DOCTOR_CLI> audit <memoryDir>. Probe the
	// same thing against a seeded temp home.
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
	const memDir = join(home, ".agent-memory", "projects", slug, "memory");
	mkdirSync(memDir, { recursive: true });
	const today = new Date().toISOString().slice(0, 10);
	writeFileSync(join(memDir, "MEMORY.md"), "# Memory\n\n- [NOW.md](NOW.md)\n- [notes.md](notes.md)\n", "utf-8");
	writeFileSync(join(memDir, "NOW.md"), `---\nmetadata:\n  modified: ${today}\n---\n\n# NOW\n`, "utf-8");
	writeFileSync(join(memDir, "notes.md"), `---\nmetadata:\n  modified: ${today}\n  tags:\n    - type/project\n---\n\nnotes\n`, "utf-8");

	const r = spawnSync(process.execPath, [CLI, "audit", memDir], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf-8" });
	assert.equal(r.status, 0, `audit probe failed (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
	assert.ok(r.stdout.includes("all healthy"), `expected healthy report, got: ${r.stdout}`);
});

test("init rejects unknown harness names with a non-zero exit", () => {
	const { env } = t();
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=nonsense"], { env, encoding: "utf-8" });
	assert.notEqual(r.status, 0);
	assert.ok(r.stderr.includes("nonsense"));
});

test("init --print with a seeded legacy home PREVIEWS the migration and writes nothing", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	// a legacy memory home under ~/.claude/projects/<slug>/memory
	const legacyMem = join(home, ".claude", "projects", "-p1", "memory");
	mkdirSync(legacyMem, { recursive: true });
	writeFileSync(join(legacyMem, "MEMORY.md"), "# legacy\n", "utf-8");
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	const before = snapshot(home);

	const r = spawnSync(process.execPath, [CLI, "init", "--print"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `print mode failed: ${r.stderr}`);
	// the preview reports what WOULD move...
	assert.ok(r.stdout.includes("would move"), `no migration preview in output:\n${r.stdout}`);
	assert.ok(r.stdout.includes(legacyMem), `preview missing the legacy home:\n${r.stdout}`);
	// ...but migrates NOTHING and writes NOTHING
	assert.deepEqual(snapshot(home), before, "print mode touched the filesystem");
	assert.equal(existsSync(join(root, "bin")), false);
	assert.equal(existsSync(join(root, "install-manifest.json")), false);
});

test("init --print auto-detects harnesses without prompting (non-TTY stdin selects all detected)", () => {
	const { home, root, env } = t();
	const r = spawnSync(process.execPath, [CLI, "init", "--print"], { env, encoding: "utf-8", input: "" });
	assert.equal(r.status, 0, `print mode failed: ${r.stderr}`);
	// all three detected harnesses appear in the plan — a prompt on non-TTY
	// stdin used to answer "no" to everything and print nothing.
	for (const h of ["claude-code", "codex", "opencode"]) {
		assert.ok(r.stdout.includes(`== ${h} ==`), `plan missing ${h}:\n${r.stdout}`);
	}
	assert.equal(existsSync(join(root, "bin")), false);
});

test("init with a CORRUPT manifest aborts before moving any legacy home (no side effects)", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const legacyMem = join(home, ".claude", "projects", "-p1", "memory");
	mkdirSync(legacyMem, { recursive: true });
	writeFileSync(join(legacyMem, "MEMORY.md"), "# legacy\n", "utf-8");
	const root = join(home, ".agent-memory");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "install-manifest.json"), "{ not valid json", "utf-8");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	const before = snapshot(home);

	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r.status, 1, `init should abort on a corrupt manifest: ${r.stdout}`);
	assert.ok(r.stderr.includes("corrupt"), `no corrupt-manifest error: ${r.stderr}`);
	// NO migration happened, nothing was wired, the corrupt file is untouched
	assert.deepEqual(snapshot(home), before, "aborted init applied side effects");
	assert.equal(readFileSync(join(root, "install-manifest.json"), "utf-8"), "{ not valid json");
});

/** A home where Claude Code has saved auto memory for one project. */
function withClaudeMemory() {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	const memory = join(home, ".claude", "projects", "-p1", "memory");
	mkdirSync(memory, { recursive: true });
	writeFileSync(join(memory, "MEMORY.md"), "# mine\n", "utf-8");
	const root = join(home, ".agent-memory");
	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
	const init = (args: string[], input = "") => spawnSync(process.execPath, [CLI, "init", ...args], { env, encoding: "utf-8", input });
	return { home, memory, moved: join(root, "projects", "-p1", "memory"), init };
}

test("init that installs nothing moves nothing: unknown harness, or no harness picked", () => {
	const { home, init } = withClaudeMemory();
	const before = snapshot(home);
	assert.equal(init(["--harnesses=claude", "--yes"]).status, 2); // typo for claude-code
	assert.deepEqual(snapshot(home), before);
	const none = init([], "n\n");
	assert.equal(none.status, 0);
	assert.match(none.stdout, /nothing to do/);
	assert.deepEqual(snapshot(home), before);
});

test("init moves Claude Code's memory only when it wires Claude Code", () => {
	const { memory, moved, init } = withClaudeMemory();
	assert.equal(init(["--harnesses=codex", "--print"]).stdout.includes("would move"), false);
	assert.equal(init(["--harnesses=codex", "--yes"]).status, 0);
	assert.ok(existsSync(join(memory, "MEMORY.md")), "Claude Code is not wired, so its memory has to stay");
	assert.equal(init(["--harnesses=claude-code", "--yes"]).status, 0);
	assert.ok(existsSync(join(moved, "MEMORY.md")));
	assert.equal(existsSync(memory), false);
});

test("init can be re-run after Claude Code recreated its memory folder; both homes stay as they are", () => {
	const { memory, moved, init } = withClaudeMemory();
	assert.equal(init(["--harnesses=claude-code", "--yes"]).status, 0);
	mkdirSync(memory, { recursive: true });
	writeFileSync(join(memory, "MEMORY.md"), "# saved later\n", "utf-8");
	const again = init(["--harnesses=claude-code", "--yes"]);
	assert.equal(again.status, 0, again.stderr);
	assert.match(again.stderr, /both homes exist/);
	assert.match(again.stdout, /agent-memory installed for: claude-code/);
	assert.equal(readFileSync(join(memory, "MEMORY.md"), "utf-8"), "# saved later\n");
	assert.equal(readFileSync(join(moved, "MEMORY.md"), "utf-8"), "# mine\n");
});

test("init creates the memory home for the cwd (loop tools guard on its existence); --print creates nothing", () => {
	const { home, root, env } = t();
	const slugOfCwd = slug(canonicalProjectDir(process.cwd()));
	const expected = join(root, "projects", slugOfCwd, "memory");

	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `init failed: ${r.stderr}`);
	assert.equal(existsSync(expected), true, `memory home for the cwd not created: ${expected}`);
	assert.ok(r.stdout.includes(expected), `init output does not list the memory home:\n${r.stdout}`);
	// The memory home is data, not wiring — never in the manifest (remove() must not touch it).
	assert.ok(!readFileSync(join(root, "install-manifest.json"), "utf-8").includes(expected), "manifest records the memory home");

	// --print is a dry run: creating the memory home is a write, so it must not happen.
	const { root: root2, env: env2 } = t();
	const expected2 = join(root2, "projects", slugOfCwd, "memory");
	const p = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--print"], { env: env2, encoding: "utf-8" });
	assert.equal(p.status, 0, `print run failed: ${p.stderr}`);
	assert.equal(existsSync(expected2), false, "--print created the memory home");
});

test("init refuses an AGENT_MEMORY_HOME containing $, backticks, or double quotes", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	for (const bad of ['mem"root', "mem$HOME", "mem`root`"]) {
		const root = join(home, bad);
		const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };
		const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
		assert.notEqual(r.status, 0, `unsafe root accepted: ${bad}`);
		assert.ok(r.stderr.includes("unsafe"), `no unsafe-root error for ${bad}: ${r.stderr}`);
		assert.equal(existsSync(join(home, ".claude", "settings.json")), false, `wired despite unsafe root: ${bad}`);
	}
});

test("init refuses an AGENT_MEMORY_HOME containing a backslash (POSIX) or a control character", () => {
	const home = mkdtempSync(join(tmpdir(), "hm-init-"));
	mkdirSync(join(home, ".claude"), { recursive: true });
	const cases = process.platform === "win32" ? ["mem\x01root", "mem\nroot"] : ["mem\\root", "mem\x01root", "mem\nroot"];
	for (const bad of cases) {
		const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: join(home, bad) };
		const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=claude-code", "--yes"], { env, encoding: "utf-8" });
		assert.notEqual(r.status, 0, `unsafe root accepted: ${JSON.stringify(bad)}`);
		assert.ok(r.stderr.includes("unsafe"), `no unsafe-root error for ${JSON.stringify(bad)}: ${r.stderr}`);
		assert.equal(existsSync(join(home, ".claude", "settings.json")), false, `wired despite unsafe root: ${JSON.stringify(bad)}`);
	}
});

test("init --yes keeps the legacy opencode plugin; --adopt-legacy moves it aside and remove restores it", () => {
	const { home, env } = t();
	const plugins = join(home, ".config", "opencode", "plugins");
	const legacy = join(plugins, "claude-memory.ts");
	mkdirSync(plugins, { recursive: true });
	writeFileSync(legacy, "// legacy plugin\n");

	const y = spawnSync(process.execPath, [CLI, "init", "--harnesses=opencode", "--yes"], { env, encoding: "utf-8" });
	assert.equal(y.status, 0, `init --yes failed: ${y.stderr}`);
	assert.equal(existsSync(legacy), true, "--yes deleted the legacy plugin");

	const a = spawnSync(process.execPath, [CLI, "init", "--harnesses=opencode", "--yes", "--adopt-legacy"], { env, encoding: "utf-8" });
	assert.equal(a.status, 0, `init --adopt-legacy failed: ${a.stderr}`);
	assert.equal(existsSync(legacy), false, "--adopt-legacy left the legacy plugin in place");

	const r = spawnSync(process.execPath, [CLI, "remove"], { env, encoding: "utf-8" });
	assert.equal(r.status, 0, `remove failed: ${r.stderr}`);
	assert.equal(readFileSync(legacy, "utf-8"), "// legacy plugin\n", "remove did not restore the legacy plugin");
});

test("codex /memory prompt names the configured home root, not a hardcoded ~/.agent-memory", () => {
	const { home, env } = t();
	const custom = join(home, "custom-mem");
	const r = spawnSync(process.execPath, [CLI, "init", "--harnesses=codex", "--yes"], { env: { ...env, AGENT_MEMORY_HOME: custom }, encoding: "utf-8" });
	assert.equal(r.status, 0, `init failed: ${r.stderr}`);
	const prompt = readFileSync(join(home, ".codex", "prompts", "memory.md"), "utf-8");
	assert.ok(prompt.includes(`${custom}/projects/<slug>/memory`), `prompt does not name the configured root:\n${prompt}`);
	assert.ok(!prompt.includes("~/.agent-memory"), "prompt still hardcodes ~/.agent-memory");
});
