import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, cpSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, remove, checks, detect, commandsIn, commandString, captureCommandString } from "../src/harnesses/claude-code.ts";
import { slug } from "../src/core/paths.ts";
import { nodeBin } from "../src/core/nodebin.ts";

const ORIG_USERPROFILE = process.env.USERPROFILE;
function t() {
	const root = mkdtempSync(join(tmpdir(), "hm-cc-"));
	const prev = process.env.HOME;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	return { root, prev };
}
function restore(prev: string | undefined) {
	if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
	if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE;
}

test("detect requires ~/.claude", () => {
	const { root, prev } = t();
	assert.equal(detect(), false);
	mkdirSync(join(root, ".claude"), { recursive: true });
	assert.equal(detect(), true);
	restore(prev);
});

test("install wires settings hook + command file + CLAUDE.md block, idempotently", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	writeFileSync(settings, JSON.stringify({ model: "sonnet", hooks: {} }, null, 2));
	const r1 = install({ root: join(root, ".agent-memory") });
	assert.ok(r1.lines.length > 0);
	const s1 = JSON.parse(readFileSync(settings, "utf-8"));
	assert.ok(commandsIn(s1.hooks.SessionStart).some((c: string) => c.includes(join(".agent-memory", "bin", "cli.js")) && c.includes("session-start")));
	assert.ok(existsSync(join(root, ".claude", "commands", "memory-audit.md")));
	const claudeMd = readFileSync(join(root, ".claude", "CLAUDE.md"), "utf-8");
	assert.ok(claudeMd.includes("<!-- BEGIN agent-memory -->"));
	// idempotent second run: still exactly one hook entry
	install({ root: join(root, ".agent-memory") });
	const s2 = JSON.parse(readFileSync(settings, "utf-8"));
	assert.equal(s2.hooks.SessionStart.length, 1);
	// pre-existing user hooks survive
	restore(prev);
});

test("install adopts over legacy pi cli.ts hook entries", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const legacy = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'd="$HOME/.claude/projects/$(printf \'%s\' \"${CLAUDE_PROJECT_DIR:-$PWD}\" | sed \'s/[^a-zA-Z0-9]/-/g\')/memory"; [ -d "$d" ] && node "$HOME/.pi/agent/extensions/memory/cli.ts" "$d" || true' }] }] } };
	writeFileSync(settings, JSON.stringify(legacy, null, 2));
	install({ root: join(root, ".agent-memory") });
	const s = JSON.parse(readFileSync(settings, "utf-8"));
	const all = commandsIn(JSON.parse(readFileSync(settings, "utf-8")).hooks.SessionStart).join("\n");
	assert.ok(!all.includes("extensions/memory/cli.ts"));
	assert.ok(all.includes(join(".agent-memory", "bin", "cli.js")) && all.includes("session-start"));
	restore(prev);
});

test("install OVERWRITES a pre-existing user memory-audit.md (backup first)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude", "commands"), { recursive: true });
	const cmdFile = join(root, ".claude", "commands", "memory-audit.md");
	writeFileSync(cmdFile, "# my own hand-written audit command\n", "utf-8");
	install({ root: join(root, ".agent-memory") });
	// overwritten with our ported text
	assert.ok(readFileSync(cmdFile, "utf-8").includes("health audit"));
	// and the user content is backed up next to it
	const backup = readdirSync(join(root, ".claude", "commands")).find((f) => f.startsWith("memory-audit.md.bak-"));
	assert.ok(backup, "no backup file created for the pre-existing command");
	assert.equal(readFileSync(join(root, ".claude", "commands", backup!), "utf-8"), "# my own hand-written audit command\n");
	restore(prev);
});

test("remove RESTORES a pre-existing user memory-audit.md from its backup (round-trip)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude", "commands"), { recursive: true });
	const cmdFile = join(root, ".claude", "commands", "memory-audit.md");
	const userContent = "# my own hand-written audit command\n";
	writeFileSync(cmdFile, userContent, "utf-8");
	install({ root: join(root, ".agent-memory") });
	remove({ root: join(root, ".agent-memory") });
	assert.equal(readFileSync(cmdFile, "utf-8"), userContent, "user content not restored");
	restore(prev);
});

test("remove deletes an install-created memory-audit.md (no backup) and never touches an unlisted file", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	install({ root: join(root, ".agent-memory") });
	remove({ root: join(root, ".agent-memory") });
	assert.equal(existsSync(join(root, ".claude", "commands", "memory-audit.md")), false);
	// a user file we never installed must survive a bare remove untouched
	mkdirSync(join(root, ".claude", "commands"), { recursive: true });
	const foreign = join(root, ".claude", "commands", "memory-audit.md");
	writeFileSync(foreign, "# user made this after remove\n", "utf-8");
	remove({ root: join(root, ".agent-memory") });
	assert.equal(readFileSync(foreign, "utf-8"), "# user made this after remove\n");
	restore(prev);
});

test("remove unwires everything the manifest recorded", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	install({ root: join(root, ".agent-memory") });
	remove({ root: join(root, ".agent-memory") });
	const s = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf-8"));
	assert.equal(JSON.stringify(s.hooks.SessionStart ?? []).includes(".agent-memory"), false);
	assert.equal(existsSync(join(root, ".claude", "commands", "memory-audit.md")), false);
	assert.ok(!readFileSync(join(root, ".claude", "CLAUDE.md"), "utf-8").includes("BEGIN agent-memory"));
	restore(prev);
});

test("install preserves string/null/hooks-less group entries verbatim", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const weird = { hooks: { SessionStart: ["just-a-string", null, { matcher: "x" }, { hooks: [{ type: "command", command: 'node "$HOME/.pi/agent/extensions/memory/cli.ts" memory' }] }] } };
	writeFileSync(settings, JSON.stringify(weird, null, 2));
	install({ root: join(root, ".agent-memory") });
	const s = JSON.parse(readFileSync(settings, "utf-8"));
	const ss = s.hooks.SessionStart;
	assert.ok(ss.includes("just-a-string"));
	assert.ok(ss.includes(null));
	assert.deepEqual(ss.find((g: { matcher?: string } | null) => g && g.matcher === "x"), { matcher: "x" });
	assert.ok(commandsIn(ss).some((c: string) => c.includes(join(".agent-memory", "bin", "cli.js")) && c.includes("session-start")));
	assert.ok(!JSON.stringify(ss).includes("extensions/memory/cli.ts"));
	restore(prev);
});

test("bare remove() with only a legacy entry + user hook leaves settings byte-identical", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const legacy = { hooks: { SessionStart: [
		{ hooks: [{ type: "command", command: 'node "$HOME/.pi/agent/extensions/memory/cli.ts" memory' }] },
		{ matcher: "user", hooks: [{ type: "command", command: "echo hi" }] },
	] } };
	writeFileSync(settings, JSON.stringify(legacy, null, 2) + "\n");
	const before = readFileSync(settings, "utf-8");
	remove({ root: join(root, ".agent-memory") }); // no install first
	assert.equal(readFileSync(settings, "utf-8"), before);
	restore(prev);
});

test("remove keeps user hooks in a shared matcher group and drops only ours", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const ours = `AGENT_MEMORY_HOME="${join(root, ".agent-memory")}" node "${join(root, ".agent-memory", "bin", "cli.js")}" session-start`;
	const shared = { hooks: { SessionStart: [
		{ matcher: "user", hooks: [
			{ type: "command", command: "echo hi" },
			{ type: "command", command: ours },
		] },
	] } };
	writeFileSync(settings, JSON.stringify(shared, null, 2));
	remove({ root: join(root, ".agent-memory") });
	const s = JSON.parse(readFileSync(settings, "utf-8"));
	assert.equal(s.hooks.SessionStart.length, 1);
	assert.deepEqual(s.hooks.SessionStart[0], { matcher: "user", hooks: [{ type: "command", command: "echo hi" }] });
	restore(prev);
});

test("re-init REPLACES a stale old-shape (no-env) hook command with the current env-baked one, exactly once", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const memRoot = join(root, ".agent-memory");
	// Pre-wired OLD shape: correct signature, but no AGENT_MEMORY_HOME baked in.
	const oldShape = `node "${join(memRoot, "bin", "cli.js")}" session-start`;
	writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [
		{ matcher: "user", hooks: [
			{ type: "command", command: "echo hi" },
			{ type: "command", command: oldShape },
		] },
	] } }, null, 2));
	install({ root: memRoot });
	const s = JSON.parse(readFileSync(settings, "utf-8"));
	const cmds = commandsIn(s.hooks.SessionStart).filter((c: string) => /bin[/\\]cli\.js".*session-start/.test(c));
	assert.equal(cmds.length, 1, `expected exactly one of our entries, got ${cmds.length}: ${JSON.stringify(cmds)}`);
	assert.equal(cmds[0], `"${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" --home="${memRoot}" session-start`);
	// the user hook in the shared group survives, in the same group position
	assert.deepEqual(s.hooks.SessionStart[0].hooks[0], { type: "command", command: "echo hi" });
	// idempotent: a second init does not add or duplicate anything
	install({ root: memRoot });
	const s2 = JSON.parse(readFileSync(settings, "utf-8"));
	assert.equal(commandsIn(s2.hooks.SessionStart).filter((c: string) => /bin[/\\]cli\.js".*session-start/.test(c)).length, 1);
	restore(prev);
});

test("re-init with a DIFFERENT AGENT_MEMORY_HOME re-bakes the wired command to the new root, exactly once", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const rootA = join(root, "mem-a");
	const rootB = join(root, "mem-b");
	// First install wired to root A.
	install({ root: rootA });
	// Re-init with the home moved to root B (same hook signature, different cmd).
	install({ root: rootB });
	const s = JSON.parse(readFileSync(settings, "utf-8"));
	const cmds = commandsIn(s.hooks.SessionStart).filter((c: string) => /bin[/\\]cli\.js".*session-start/.test(c));
	assert.equal(cmds.length, 1, `expected exactly one of our entries, got ${cmds.length}: ${JSON.stringify(cmds)}`);
	assert.equal(cmds[0], `"${nodeBin()}" "${join(rootB, "bin", "cli.js")}" --home="${rootB}" session-start`);
	assert.ok(!JSON.stringify(s.hooks).includes(rootA), "stale root-A command survived the re-init");
	restore(prev);
});

test("memory-audit.md ends the command at bare audit (no root argument)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	install({ root: join(root, ".agent-memory") });
	const text = readFileSync(join(root, ".claude", "commands", "memory-audit.md"), "utf-8");
	assert.match(text, /cli\.js" audit(\s|$)/);
	assert.ok(!text.includes(`audit ${root}`));
	restore(prev);
});

test("install fails loudly on primitive hooks value", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	writeFileSync(settings, JSON.stringify({ hooks: 42 }, null, 2));
	assert.throws(() => install({ root: join(root, ".agent-memory") }), /non-object "hooks" value/);
	assert.equal(JSON.parse(readFileSync(settings, "utf-8")).hooks, 42); // untouched
	restore(prev);
});

test("checks report wiring health", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const before = checks({ root: join(root, ".agent-memory") });
	assert.equal(before.find((c) => c.name === "settings-hook")!.ok, false);
	install({ root: join(root, ".agent-memory") });
	const after = checks({ root: join(root, ".agent-memory") });
	assert.equal(after.find((c) => c.name === "settings-hook")!.ok, true);
	restore(prev);
});

test("install refuses on a dangling BEGIN marker in CLAUDE.md (no data loss)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const mdPath = join(root, ".claude", "CLAUDE.md");
	const dangling = "user notes\n\n<!-- BEGIN agent-memory -->\nprecious user content\n";
	writeFileSync(mdPath, dangling, "utf-8");
	assert.throws(() => install({ root: join(root, ".agent-memory") }), /without its matching/);
	assert.equal(readFileSync(mdPath, "utf-8"), dangling); // nothing appended, nothing destroyed
	restore(prev);
});

test("remove refuses on a dangling BEGIN marker — user content after it survives", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	// The original data-loss shape: our hook wired + a stray BEGIN in CLAUDE.md
	// with no END — the old upsert "helpfully" appended a full block and the
	// old excise then deleted EVERYTHING from the stray BEGIN to our END.
	const settings = join(root, ".claude", "settings.json");
	const memRoot = join(root, ".agent-memory");
	const ours = `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" session-start`;
	writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: ours }] }] } }, null, 2));
	const mdPath = join(root, ".claude", "CLAUDE.md");
	const dangling = "user notes\n\n<!-- BEGIN agent-memory -->\nprecious user content\nlots more user content\n";
	writeFileSync(mdPath, dangling, "utf-8");
	assert.throws(() => remove({ root: memRoot }), /without its matching/);
	assert.equal(readFileSync(mdPath, "utf-8"), dangling); // user content NOT deleted
	restore(prev);
});

test("re-init migrates a legacy harness-memory CLAUDE.md block to the agent-memory tag", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const mdPath = join(root, ".claude", "CLAUDE.md");
	writeFileSync(mdPath, "user notes\n\n<!-- BEGIN harness-memory -->\nold instruction text\n<!-- END harness-memory -->\n", "utf-8");
	install({ root: join(root, ".agent-memory") });
	const after = readFileSync(mdPath, "utf-8");
	assert.ok(after.includes("<!-- BEGIN agent-memory -->"));
	assert.ok(!after.includes("BEGIN harness-memory"));
	assert.ok(!after.includes("old instruction text")); // replaced, not duplicated
	assert.ok(after.includes("user notes"));
	restore(prev);
});

test("remove excises a legacy harness-memory block (old-install revert)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const mdPath = join(root, ".claude", "CLAUDE.md");
	writeFileSync(mdPath, "user notes\n\n<!-- BEGIN harness-memory -->\nold instruction text\n<!-- END harness-memory -->\n", "utf-8");
	remove({ root: join(root, ".agent-memory") });
	const after = readFileSync(mdPath, "utf-8");
	assert.ok(!after.includes("BEGIN harness-memory"));
	assert.ok(after.includes("user notes"));
	restore(prev);
});

test("partial install (CLAUDE.md as a DIRECTORY) is recorded so remove fully reverts it", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const memRoot = join(root, ".agent-memory");
	// ~/.claude/CLAUDE.md exists as a directory → install fails AFTER the
	// settings hook + command file were already written.
	mkdirSync(join(root, ".claude", "CLAUDE.md"));
	assert.throws(() => install({ root: memRoot }), /cannot read .*CLAUDE\.md/);
	// the partial record WAS persisted despite the abort...
	const manifest = JSON.parse(readFileSync(join(memRoot, "install-manifest.json"), "utf-8"));
	assert.ok(manifest.harnesses["claude-code"], "no manifest record for the partial install");
	// ...so remove can revert the partially-completed init
	remove({ root: memRoot });
	const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf-8"));
	assert.equal(JSON.stringify(settings.hooks?.SessionStart ?? []).includes("session-start"), false, "settings hook still wired");
	assert.equal(existsSync(join(root, ".claude", "commands", "memory-audit.md")), false, "memory-audit.md not reverted");
	restore(prev);
});

test("install refuses a non-array (object) hooks.SessionStart and leaves it intact", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	const userValue = { hooks: { SessionStart: { matcher: "user", hooks: [{ type: "command", command: "echo hi" }] } } };
	writeFileSync(settings, JSON.stringify(userValue, null, 2));
	assert.throws(() => install({ root: join(root, ".agent-memory") }), /non-array "hooks.SessionStart"/);
	assert.deepEqual(JSON.parse(readFileSync(settings, "utf-8")), userValue); // untouched
	restore(prev);
});

test("install refuses a top-level non-object settings.json ([1,2,3]) and records no phantom edit", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settings = join(root, ".claude", "settings.json");
	writeFileSync(settings, "[1, 2, 3]\n", "utf-8");
	assert.throws(() => install({ root: join(root, ".agent-memory") }), /does not contain a JSON object/);
	assert.equal(readFileSync(settings, "utf-8"), "[1, 2, 3]\n"); // untouched
	restore(prev);
});

test("commandString bakes the node binary (nodeBin()), not a bare 'node'", () => {
	const { root, prev } = t();
	const memRoot = join(root, ".agent-memory");
	const cmd = commandString(memRoot);
	assert.ok(cmd.includes(`"${nodeBin()}"`), `command does not bake the node binary: ${cmd}`);
	assert.ok(!cmd.includes(` node "`), `command still uses a bare node: ${cmd}`);
	restore(prev);
});

test("installed CLAUDE.md block bakes the concrete home root + audit command and the new session-end wording", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot });
	const text = readFileSync(join(root, ".claude", "CLAUDE.md"), "utf-8");
	assert.ok(text.includes(memRoot), "block does not bake the concrete home root");
	assert.ok(text.includes(`"${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" audit`), "audit command not baked with the node binary");
	assert.ok(text.includes("before you write your final answer to the user"));
	assert.ok(!text.includes("before you finish)"));
	restore(prev);
});

test("init wires PostToolUseFailure + SessionEnd hook entries; re-init is idempotent; remove reverts", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const memRoot = join(root, ".agent-memory");
	install({ root: memRoot });
	const settingsPath = join(root, ".claude", "settings.json");
	const hooks1 = JSON.parse(readFileSync(settingsPath, "utf-8")).hooks;
	// match against PARSED command strings (JSON.stringify escapes the quote in the signature)
	const post = commandsIn(hooks1.PostToolUseFailure).find((c: string) => /bin[/\\]cli\.js".*capture/.test(c));
	assert.ok(post, "no PostToolUseFailure capture entry wired");
	assert.equal(hooks1.PostToolUseFailure[0].matcher, "Bash|PowerShell");
	assert.equal(hooks1.PostToolUse, undefined); // never sees a failure
	const end = commandsIn(hooks1.SessionEnd).find((c: string) => /bin[/\\]cli\.js".*handoff/.test(c));
	assert.ok(end, "no SessionEnd handoff entry wired");
	// both commands bake --home= + the node binary, mirroring commandString()
	assert.ok(post.includes(`--home="${memRoot}"`));
	assert.ok(post.includes(`"${nodeBin()}"`));
	// re-init → still exactly one capture entry
	install({ root: memRoot });
	const hooks = JSON.parse(readFileSync(settingsPath, "utf-8")).hooks;
	assert.equal(hooks.PostToolUseFailure.length, 1);
	assert.equal(hooks.SessionEnd.length, 1);
	assert.equal(hooks.SessionStart.length, 1); // SessionStart intact
	// remove → both new entries gone, SessionStart intact
	remove({ root: memRoot });
	const after = JSON.parse(readFileSync(settingsPath, "utf-8")).hooks;
	assert.equal(JSON.stringify(after.PostToolUseFailure ?? []).includes("capture"), false);
	assert.equal(JSON.stringify(after.SessionEnd ?? []).includes("handoff"), false);
	assert.equal(commandsIn(after.SessionStart).some((c: string) => c.includes("session-start")), false); // remove reverts all of ours
	restore(prev);
});

test("re-init moves the 0.5.0 capture hook off PostToolUse and keeps the user's own hooks; remove drops either", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settingsPath = join(root, ".claude", "settings.json");
	const memRoot = join(root, ".agent-memory");
	const read = () => JSON.parse(readFileSync(settingsPath, "utf-8")).hooks;
	const old = { type: "command", command: captureCommandString(memRoot) };
	const mine = { type: "command", command: "my-linter" };
	const captureCheck = () => checks({ root: memRoot }).find((c) => c.name === "settings-hook-capture")!;

	writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [old] }] } }));
	assert.equal(captureCheck().ok, false);
	assert.match(captureCheck().detail!, /re-run init/);
	install({ root: memRoot });
	assert.equal(read().PostToolUse, undefined);
	assert.equal(commandsIn(read().PostToolUseFailure).length, 1);
	assert.equal(captureCheck().ok, true);

	const shared = { matcher: "Bash", hooks: [mine, old] };
	const own = { matcher: "Edit", hooks: [mine] };
	writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [shared, own], PostToolUseFailure: [own] } }));
	install({ root: memRoot });
	assert.deepEqual(read().PostToolUse, [{ matcher: "Bash", hooks: [mine] }, own]);
	assert.deepEqual(read().PostToolUseFailure[0], own);
	assert.equal(read().PostToolUseFailure.length, 2);
	remove({ root: memRoot });
	assert.deepEqual(read().PostToolUse, [{ matcher: "Bash", hooks: [mine] }, own]);
	assert.deepEqual(read().PostToolUseFailure, [own]);

	writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [shared] } })); // remove straight from 0.5.0
	remove({ root: memRoot });
	assert.deepEqual(read().PostToolUse, [{ matcher: "Bash", hooks: [mine] }]);
	restore(prev);
});

test("checks report capture + handoff wiring health and stay read-only", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settingsPath = join(root, ".claude", "settings.json");
	const memRoot = join(root, ".agent-memory");
	const before = checks({ root: memRoot });
	assert.equal(before.find((c) => c.name === "settings-hook-capture")!.ok, false);
	assert.equal(before.find((c) => c.name === "settings-hook-handoff")!.ok, false);
	install({ root: memRoot });
	const after = checks({ root: memRoot });
	assert.equal(after.find((c) => c.name === "settings-hook-capture")!.ok, true);
	assert.equal(after.find((c) => c.name === "settings-hook-handoff")!.ok, true);
	const beforeText = readFileSync(settingsPath, "utf-8");
	checks({ root: memRoot });
	assert.equal(readFileSync(settingsPath, "utf-8"), beforeText, "checks must not modify settings.json");
	restore(prev);
});

test("re-init with a different root re-bakes capture/handoff commands exactly once", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const settingsPath = join(root, ".claude", "settings.json");
	const rootA = join(root, "mem-a");
	const rootB = join(root, "mem-b");
	install({ root: rootA });
	install({ root: rootB });
	const hooks = JSON.parse(readFileSync(settingsPath, "utf-8")).hooks;
	for (const [key, sig] of [["PostToolUseFailure", "capture"], ["SessionEnd", "handoff"]] as const) {
		const cmds = commandsIn(hooks[key]).filter((c: string) => new RegExp(`bin[/\\\\]cli\\.js".*\\b${sig}`).test(c));
		assert.equal(cmds.length, 1, `${key}: expected exactly one ${sig} entry`);
		assert.ok(cmds[0].includes(`--home="${rootB}"`), `${key} command not re-baked to the new root`);
		assert.ok(!JSON.stringify(hooks[key]).includes(rootA), `${key}: stale root-A command survived`);
	}
	restore(prev);
});

test("e2e: the WIRED PostToolUseFailure/SessionEnd commands actually capture + hand off (dist cli.js, sh -c)", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const memRoot = join(root, ".agent-memory");
	// A real install's root IS the package root: copy the freshly built dist in
	// so the wired command (which bakes bin/cli.js) executes production code.
	cpSync("dist", join(memRoot, "bin"), { recursive: true });
	install({ root: memRoot });
	// The CLI only writes into an EXISTING memory home for the payload cwd.
	const cwd = join(root, "proj");
	mkdirSync(join(memRoot, "projects", slug(cwd), "memory"), { recursive: true });
	const hooks = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf-8")).hooks;
	const captureCmd = commandsIn(hooks.PostToolUseFailure).find((c: string) => /bin[/\\]cli\.js".*capture/.test(c));
	const handoffCmd = commandsIn(hooks.SessionEnd).find((c: string) => /bin[/\\]cli\.js".*handoff/.test(c));
	assert.ok(captureCmd && handoffCmd, "capture/handoff commands not wired");
	const run = (cmd: string, input: string) =>
		spawnSync(cmd, { shell: true, input, encoding: "utf-8", timeout: 10_000 });

	// PostToolUseFailure: failing-Bash payload → scratchpad entry.
	const payload = JSON.stringify({
		session_id: "e2e-sess", tool_name: "Bash", cwd,
		tool_input: { command: "make test" },
		error: "Exit code 2\nboom",
	});
	const r = run(captureCmd, payload);
	assert.equal(r.status, 0, `wired capture command failed: ${r.stderr}`);
	const scratch = join(memRoot, "projects", slug(cwd), "memory", "scratchpad", "e2e-sess.md");
	assert.ok(existsSync(scratch), `no scratchpad entry from the wired command (stderr: ${r.stderr})`);
	assert.ok(readFileSync(scratch, "utf-8").includes("make test"));

	// SessionEnd: matching session → handoff file.
	const rh = run(handoffCmd, JSON.stringify({ session_id: "e2e-sess", cwd, reason: "clear" }));
	assert.equal(rh.status, 0, `wired handoff command failed: ${rh.stderr}`);
	const handoffs = readdirSync(join(memRoot, "projects", slug(cwd), "memory", "handoffs"));
	assert.equal(handoffs.length, 1, `expected one handoff file, got: ${JSON.stringify(handoffs)}`);
	restore(prev);
});

test("checks recognize legacy AGENT_MEMORY_HOME= format and flag missing node binary in both formats", () => {
	const { root, prev } = t();
	mkdirSync(join(root, ".claude"), { recursive: true });
	const memRoot = join(root, ".agent-memory");
	const settings = join(root, ".claude", "settings.json");
	// Legacy format with valid node
	const legacyValid = `AGENT_MEMORY_HOME="${memRoot}" "${nodeBin()}" "${join(memRoot, "bin", "cli.js")}" session-start`;
	writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: legacyValid }] }] } }));
	assert.equal(checks({ root: memRoot }).find((c) => c.name === "settings-hook")!.ok, true);
	// Legacy format with missing node
	const legacyMissing = `AGENT_MEMORY_HOME="${memRoot}" "/gone/node" "${join(memRoot, "bin", "cli.js")}" session-start`;
	writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: legacyMissing }] }] } }));
	const c1 = checks({ root: memRoot }).find((c) => c.name === "settings-hook")!;
	assert.equal(c1.ok, false);
	assert.match(c1.detail ?? "", /node binary \/gone\/node no longer exists/);
	// New --home= format with missing node
	const newMissing = `"/gone/node2" "${join(memRoot, "bin", "cli.js")}" --home="${memRoot}" session-start`;
	writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: newMissing }] }] } }));
	const c2 = checks({ root: memRoot }).find((c) => c.name === "settings-hook")!;
	assert.equal(c2.ok, false);
	assert.match(c2.detail ?? "", /node binary \/gone\/node2 no longer exists/);
	restore(prev);
});
