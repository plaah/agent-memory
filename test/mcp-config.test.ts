import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	checkMcp,
	codexMcpBlock,
	escapeTomlString,
	mcpServerEntry,
	printMcpConfig,
	repairCodexBlock,
	unwireMcp,
	wireMcp,
} from "../src/mcp/config.ts";
import { nodeBin } from "../src/core/nodebin.ts";
import * as codex from "../src/harnesses/codex.ts";

const CLI_DIST = resolve("dist/cli.js");

function withFakeHome(t: test.TestContext): { home: string; root: string } {
	const home = mkdtempSync(join(tmpdir(), "am-mcp-home-"));
	const root = join(home, ".agent-memory");
	const prevHome = process.env.HOME;
	const prevUserProfile = process.env.USERPROFILE;
	const prevAmHome = process.env.AGENT_MEMORY_HOME;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.AGENT_MEMORY_HOME = root;
	t.after(() => {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = prevUserProfile;
		if (prevAmHome === undefined) delete process.env.AGENT_MEMORY_HOME;
		else process.env.AGENT_MEMORY_HOME = prevAmHome;
		rmSync(home, { recursive: true, force: true });
	});
	return { home, root };
}

test("mcpServerEntry and printMcpConfig return expected structure", () => {
	const root = "/tmp/test-am-root";
	const entry = mcpServerEntry(root);
	assert.equal(entry.command, nodeBin());
	assert.deepEqual(entry.args, [join(root, "bin", "cli.js"), "mcp"]);
	assert.deepEqual(entry.env, { AGENT_MEMORY_HOME: root });

	const printed = printMcpConfig(root);
	assert.deepEqual(printed, { mcpServers: { "agent-memory": entry } });
});

test("escapeTomlString and codexMcpBlock escape Windows backslashes and quotes", () => {
	assert.equal(escapeTomlString('C:\\Users\\alice\\"dev"'), 'C:\\\\Users\\\\alice\\\\\\"dev\\"');
	const winRoot = "C:\\Users\\alice\\.agent-memory";
	const block = codexMcpBlock(winRoot);
	assert.match(block, /\[mcp_servers\.agent-memory\]/);
	assert.match(block, /\[mcp_servers\.agent-memory\.env\]/);
	assert.ok(block.includes('AGENT_MEMORY_HOME = "C:\\\\Users\\\\alice\\\\.agent-memory"'));
});

test("antigravity: wireMcp, checkMcp, idempotency, preserve existing servers, and unwireMcp", (t) => {
	const { home, root } = withFakeHome(t);
	const cfgPath = join(home, ".gemini", "antigravity", "mcp_config.json");

	// Hook-only user: not wired -> checkMcp returns null
	assert.equal(checkMcp("antigravity", root), null);

	// Pre-populate with existing server + extra key
	mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
	writeFileSync(
		cfgPath,
		JSON.stringify({ theme: "dark", mcpServers: { other: { command: "npx", args: ["-y", "other"] } } }, null, 2) + "\n",
	);

	// Wire
	const res1 = wireMcp("antigravity", root);
	assert.ok(res1.lines.some((l) => l.includes("edit(mcp)")));
	const parsed = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(parsed.theme, "dark");
	assert.deepEqual(parsed.mcpServers.other, { command: "npx", args: ["-y", "other"] });
	assert.deepEqual(parsed.mcpServers["agent-memory"], mcpServerEntry(root));

	// Idempotent second call
	const res2 = wireMcp("antigravity", root);
	assert.ok(res2.lines.some((l) => l.includes("already up to date")));

	// checkMcp ok
	const chk = checkMcp("antigravity", root);
	assert.deepEqual(chk, { name: "antigravity-mcp", ok: true });

	// Unwire removes only agent-memory
	const unwire = unwireMcp("antigravity", root);
	assert.ok(unwire.lines.some((l) => l.includes("unwired(mcp)")));
	const after = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(after.theme, "dark");
	assert.deepEqual(after.mcpServers.other, { command: "npx", args: ["-y", "other"] });
	assert.equal(after.mcpServers["agent-memory"], undefined);
	assert.equal(checkMcp("antigravity", root), null);
});

test("claude-code: wireMcp, checkMcp, preserve ~/.claude.json state, and unwireMcp", (t) => {
	const { home, root } = withFakeHome(t);
	const cfgPath = join(home, ".claude.json");

	assert.equal(checkMcp("claude-code", root), null);

	writeFileSync(
		cfgPath,
		JSON.stringify({ numStartups: 42, mcpServers: { github: { command: "gh-mcp", args: [] } } }, null, 2) + "\n",
	);

	const res1 = wireMcp("claude-code", root);
	assert.ok(res1.lines.some((l) => l.includes("edit(mcp)")));
	const parsed = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(parsed.numStartups, 42);
	assert.deepEqual(parsed.mcpServers.github, { command: "gh-mcp", args: [] });
	assert.deepEqual(parsed.mcpServers["agent-memory"], mcpServerEntry(root));

	assert.deepEqual(checkMcp("claude-code", root), { name: "claude-code-mcp", ok: true });

	// Broken node binary fails checkMcp
	parsed.mcpServers["agent-memory"].command = "/nonexistent/path/to/node-bin";
	writeFileSync(cfgPath, JSON.stringify(parsed, null, 2) + "\n");
	const broken = checkMcp("claude-code", root);
	assert.equal(broken?.ok, false);
	assert.match(broken?.detail ?? "", /no longer exists/);

	// Re-wire fixes it
	wireMcp("claude-code", root);
	assert.equal(checkMcp("claude-code", root)?.ok, true);

	// Unwire preserves numStartups + github server
	unwireMcp("claude-code", root);
	const after = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(after.numStartups, 42);
	assert.deepEqual(after.mcpServers.github, { command: "gh-mcp", args: [] });
	assert.equal(after.mcpServers["agent-memory"], undefined);
	assert.equal(checkMcp("claude-code", root), null);
});

test("codex: wireMcp, checkMcp, idempotency, preserve existing TOML, and unwireMcp", (t) => {
	const { home, root } = withFakeHome(t);
	const cfgPath = join(home, ".codex", "config.toml");

	assert.equal(checkMcp("codex", root), null);

	mkdirSync(join(home, ".codex"), { recursive: true });
	const originalToml = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n';
	writeFileSync(cfgPath, originalToml);

	// Still null when other servers exist without our marked block
	assert.equal(checkMcp("codex", root), null);

	const res1 = wireMcp("codex", root);
	assert.ok(res1.lines.some((l) => l.includes("edit(mcp)")));
	const wiredText = readFileSync(cfgPath, "utf-8");
	assert.ok(wiredText.includes('model = "o3"'));
	assert.ok(wiredText.includes("[mcp_servers.other]"));
	assert.ok(wiredText.includes("# BEGIN agent-memory-mcp"));
	assert.ok(wiredText.includes("[mcp_servers.agent-memory]"));
	assert.ok(wiredText.includes("[mcp_servers.agent-memory.env]"));
	assert.ok(wiredText.includes("# END agent-memory-mcp"));

	// Idempotent
	const res2 = wireMcp("codex", root);
	assert.ok(res2.lines.some((l) => l.includes("already up to date")));

	// checkMcp ok
	assert.deepEqual(checkMcp("codex", root), { name: "codex-mcp", ok: true });

	// Unwire excises only our block
	const unwire = unwireMcp("codex", root);
	assert.ok(unwire.lines.some((l) => l.includes("unwired(mcp)")));
	const after = readFileSync(cfgPath, "utf-8");
	assert.ok(after.includes('model = "o3"'));
	assert.ok(after.includes("[mcp_servers.other]"));
	assert.ok(!after.includes("agent-memory-mcp"));
	assert.ok(!after.includes("[mcp_servers.agent-memory]"));
	assert.equal(checkMcp("codex", root), null);
});

const USER_TOML = 'model = "x"\n\n[tui]\ntheme = "dark"\n';

/** config.toml driven the way the CLI does it: the Codex adapter first, then the MCP wiring. */
function codexBox(t: test.TestContext, config = USER_TOML) {
	const { home, root } = withFakeHome(t);
	const cfg = join(home, ".codex", "config.toml");
	mkdirSync(join(home, ".codex"), { recursive: true });
	writeFileSync(cfg, config);
	return {
		root,
		read: () => readFileSync(cfg, "utf-8"),
		write: (text: string) => writeFileSync(cfg, text),
		/** Add tables where Codex 0.180.0 puts them: after the last table, before our END comment. */
		codexAdds: (tables: string) => writeFileSync(cfg, readFileSync(cfg, "utf-8").replace("\n# END", `\n\n${tables}\n# END`)),
		init: (o = { mcp: true }) => { codex.install({ root }); return o.mcp ? wireMcp("codex", root) : { lines: [] }; },
		remove: () => { codex.remove({ root }); unwireMcp("codex", root); },
	};
}

test("codex: init again and remove leave config.toml intact once the MCP block is in it", (t) => {
	const box = codexBox(t);
	box.init();
	const wired = box.read();
	box.init();
	assert.equal(box.read(), wired);
	box.init({ mcp: false });
	assert.equal(box.read(), wired);
	const check = codex.checks({ root: box.root }).find((c) => c.name === "codex-config")!;
	assert.equal(check.detail, undefined, "doctor must not take the MCP block for the old hook block");
	box.remove();
	assert.equal(box.read(), USER_TOML);
});

test("codex: tables Codex wrote between our markers survive init and remove", (t) => {
	const box = codexBox(t);
	box.init();
	// `codex mcp add mytool -- echo hi`, then `codex features enable x`
	const theirs = '[mcp_servers.mytool]\ncommand = "echo"\nargs = ["hi"]\n\n# mine\n[features]\nx = true';
	box.codexAdds(theirs);
	box.init();
	const again = box.read();
	assert.ok(again.includes(theirs));
	assert.equal(again.split("[mcp_servers.agent-memory]").length, 2);
	box.init();
	assert.equal(box.read(), again);
	assert.deepEqual(checkMcp("codex", box.root), { name: "codex-mcp", ok: true });
	box.remove();
	assert.equal(box.read(), `${USER_TOML}\n${theirs}\n`);
});

test("codex: a table the user adds right below our block stays on its own line", (t) => {
	const box = codexBox(t);
	const theirs = '[mcp_servers.below]\ncommand = "echo"\n';
	box.init();
	box.write(box.read() + theirs);
	const before = box.read();
	box.init();
	assert.equal(box.read(), before);
	box.write(before.replace(/^command = .*$/m, 'command = "/old/node"')); // our block has to be rewritten
	box.init();
	assert.equal(box.read(), before);
	box.remove();
	assert.equal(box.read(), USER_TOML + theirs);
});

test("codex: per-tool settings under our name survive init and go with remove", (t) => {
	const box = codexBox(t);
	box.init();
	const approval = '[mcp_servers.agent-memory.tools.memory_search]\napproval_mode = "approve"';
	box.codexAdds(approval);
	box.init();
	assert.ok(box.read().includes(approval));
	box.remove(); // left behind, it would be a server without a command: Codex refuses to start
	assert.equal(box.read(), USER_TOML);
});

test("codex: init and remove repair a config.toml damaged by 0.5.0", (t) => {
	const box = codexBox(t);
	box.init();
	const wired = box.read();
	const block = wired.slice(USER_TOML.length + 1);
	const cut = (text: string) => text.replace("# BEGIN agent-memory-mcp", "-mcp").replace("\n# END agent-memory-mcp", "-mcp");
	const theirs = '[mcp_servers.mytool]\ncommand = "echo"';
	const cutWithTheirs = cut(block.replace("\n# END", `\n\n${theirs}\n# END`));
	for (const [name, damaged, kept] of [
		["after remove", `${USER_TOML}\n${cut(block)}`, ""],
		["after a second init", `${USER_TOML}\n${cut(block)}\n${block}`, ""],
		["after a third init", `${USER_TOML}\n${cut(block)}\n${cut(block)}\n${block}`, ""],
		["with a table of the user's inside", `${USER_TOML}\n${cutWithTheirs}\n${block}`, `${theirs}\n\n`],
	] as const) {
		box.write(damaged);
		assert.match(checkMcp("codex", box.root)?.detail ?? "", /damaged by agent-memory 0\.5\.0/, name);
		box.init();
		assert.equal(box.read(), `${USER_TOML}\n${kept}${block}`, `init ${name}`);
		box.write(damaged);
		box.init({ mcp: false });
		assert.equal(checkMcp("codex", box.root)?.ok, true, `init without --mcp ${name}`);
		box.write(damaged);
		box.remove();
		assert.equal(box.read(), kept ? `${USER_TOML}\n${theirs}\n` : USER_TOML, `remove ${name}`);

		// saved in between by an editor that turns the whole file into CRLF
		const lf = () => box.read().replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trimEnd();
		box.write(damaged.replace(/\n/g, "\r\n"));
		box.init();
		assert.equal(lf(), `${USER_TOML}\n${kept}${block}`.trimEnd(), `init with CRLF ${name}`);
		assert.deepEqual(checkMcp("codex", box.root), { name: "codex-mcp", ok: true });
		box.write(damaged.replace(/\n/g, "\r\n"));
		box.remove();
		assert.equal(lf(), (kept ? `${USER_TOML}\n${theirs}` : USER_TOML).trimEnd(), `remove with CRLF ${name}`);
	}
});

test("codex: repair gives up on markers in an order we never write", () => {
	const odd = "# END agent-memory-mcp\n# BEGIN agent-memory-mcp\n-mcp\n[mcp_servers.agent-memory]\ncommand = \"x\"-mcp\n";
	assert.equal(typeof repairCodexBlock(odd), "string"); // returns at all
	assert.equal(repairCodexBlock(USER_TOML), USER_TOML);
});

test("codex: an agent-memory server the user added is left alone", (t) => {
	const box = codexBox(t);
	for (const name of ["agent-memory", '"agent-memory"']) { // the same table to TOML
		const own = `${USER_TOML}\n[mcp_servers.${name}]\ncommand = "npx"\nargs = ["@plaah/agent-memory", "mcp"]\n`;
		box.write(own);
		assert.ok(box.init().lines.some((l) => l.startsWith("warn:")));
		assert.equal(box.read(), own);
		box.remove();
		assert.equal(box.read(), own);
	}
});

test("codex: comments directly above our tables do not hide them", (t) => {
	const box = codexBox(t);
	for (const comment of ["# mine\n", "# a\n  # b\n#\n"]) {
		const own = `${USER_TOML}\n${comment}[mcp_servers.agent-memory]\ncommand = "npx"\n`;
		for (const text of [own, own.replace(/\n/g, "\r\n")]) {
			box.write(text);
			assert.ok(box.init().lines.some((l) => l.startsWith("warn:")));
			assert.equal(box.read(), text); // no second table
		}
		const tools = `${comment}[mcp_servers.agent-memory.tools.memory_search]\napproval_mode = "approve"\n`;
		box.write(USER_TOML);
		box.init();
		box.write(box.read() + tools);
		box.remove();
		assert.equal(box.read(), USER_TOML + comment); // only the user's comment is left
	}
});

test("opencode: wireMcp, checkMcp, idempotency, preserve existing servers, and unwireMcp", (t) => {
	const { home, root } = withFakeHome(t);
	const cfgPath = join(home, ".config", "opencode", "opencode.json");

	assert.equal(checkMcp("opencode", root), null);

	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	writeFileSync(
		cfgPath,
		JSON.stringify({ model: "claude-sonnet", mcp: { custom: { type: "local", command: ["custom"], enabled: true } } }, null, 2) + "\n",
	);

	const res1 = wireMcp("opencode", root);
	assert.ok(res1.lines.some((l) => l.includes("edit(mcp)")));
	const parsed = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(parsed.model, "claude-sonnet");
	assert.deepEqual(parsed.mcp.custom, { type: "local", command: ["custom"], enabled: true });
	assert.deepEqual(parsed.mcp["agent-memory"], {
		type: "local",
		command: [nodeBin(), join(root, "bin", "cli.js"), "mcp"],
		environment: { AGENT_MEMORY_HOME: root },
		enabled: true,
	});

	// Idempotent
	const res2 = wireMcp("opencode", root);
	assert.ok(res2.lines.some((l) => l.includes("already up to date")));

	// checkMcp ok
	assert.deepEqual(checkMcp("opencode", root), { name: "opencode-mcp", ok: true });

	// Unwire removes only agent-memory
	unwireMcp("opencode", root);
	const after = JSON.parse(readFileSync(cfgPath, "utf-8"));
	assert.equal(after.model, "claude-sonnet");
	assert.deepEqual(after.mcp.custom, { type: "local", command: ["custom"], enabled: true });
	assert.equal(after.mcp["agent-memory"], undefined);
	assert.equal(checkMcp("opencode", root), null);
});

test("corrupt JSON and dangling codex markers are handled safely without overwriting", (t) => {
	const { home, root } = withFakeHome(t);

	// Corrupt JSON for antigravity
	const agPath = join(home, ".gemini", "antigravity", "mcp_config.json");
	mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
	writeFileSync(agPath, "{not valid json");
	const agWire = wireMcp("antigravity", root);
	assert.ok(agWire.lines.some((l) => l.includes("warn:")));
	assert.equal(readFileSync(agPath, "utf-8"), "{not valid json");
	assert.equal(checkMcp("antigravity", root), null);

	// Dangling BEGIN in codex config.toml
	const cxPath = join(home, ".codex", "config.toml");
	mkdirSync(join(home, ".codex"), { recursive: true });
	const dangling = "# BEGIN agent-memory-mcp\n[mcp_servers.agent-memory]\n";
	writeFileSync(cxPath, dangling);
	const cxWire = wireMcp("codex", root);
	assert.ok(cxWire.lines.some((l) => l.includes("warn:")));
	assert.equal(readFileSync(cxPath, "utf-8"), dangling);
	assert.equal(checkMcp("codex", root)?.ok, false);
});

test("CLI init --print --mcp previews MCP config for all 4 harnesses without writing", (t) => {
	const { home, root } = withFakeHome(t);
	const res = spawnSync(
		process.execPath,
		[CLI_DIST, "init", "--print", "--mcp", "--harnesses=claude-code,codex,opencode,antigravity"],
		{
			env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root },
			encoding: "utf-8",
		},
	);
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stdout, /~\/\.claude\.json/);
	assert.match(res.stdout, /~\/\.codex\/config\.toml/);
	assert.match(res.stdout, /~\/\.config\/opencode\/opencode\.json/);
	assert.match(res.stdout, /~\/\.gemini\/antigravity\/mcp_config\.json/);
	assert.match(res.stdout, /\[mcp_servers\.agent-memory\]/);
});

test("CLI e2e: init --yes --mcp -> doctor --json -> remove unwires MCP", (t) => {
	const { home, root } = withFakeHome(t);
	const project = mkdtempSync(join(tmpdir(), "am-mcp-proj-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));

	// Pre-create harness dirs so detect() finds them
	mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	mkdirSync(join(home, ".gemini", "config"), { recursive: true });

	const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_MEMORY_HOME: root };

	const initRes = spawnSync(
		process.execPath,
		[CLI_DIST, "init", "--harnesses=claude-code,codex,opencode,antigravity", "--yes", "--mcp"],
		{ cwd: project, env, encoding: "utf-8" },
	);
	assert.equal(initRes.status, 0, `init stderr: ${initRes.stderr}\nstdout: ${initRes.stdout}`);

	const docRes = spawnSync(process.execPath, [CLI_DIST, "doctor", "--json"], { cwd: project, env, encoding: "utf-8" });
	assert.equal(docRes.status, 0, `doctor stderr: ${docRes.stderr}\nstdout: ${docRes.stdout}`);
	const doc = JSON.parse(docRes.stdout) as { checks: { harness: string; checks: { name: string; ok: boolean }[] }[] };
	for (const h of ["claude-code", "codex", "opencode", "antigravity"]) {
		const group = doc.checks.find((c) => c.harness === h);
		assert.ok(group, `missing doctor group for ${h}`);
		const mcpCheck = group.checks.find((c) => c.name === `${h}-mcp`);
		assert.deepEqual(mcpCheck, { name: `${h}-mcp`, ok: true });
	}

	const remRes = spawnSync(process.execPath, [CLI_DIST, "remove"], { cwd: project, env, encoding: "utf-8" });
	assert.equal(remRes.status, 0, `remove stderr: ${remRes.stderr}\nstdout: ${remRes.stdout}`);

	// All MCP entries should now be unwired
	assert.equal(checkMcp("claude-code", root), null);
	assert.equal(checkMcp("codex", root), null);
	assert.equal(checkMcp("opencode", root), null);
	assert.equal(checkMcp("antigravity", root), null);
});
