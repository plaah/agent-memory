import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSignature } from "../src/core/classify.ts";
import { fromAntigravityPostToolUse, fromAntigravityStop, fromAntigravitySuccess, fromClaudePostToolUseFailure, fromClaudeSessionEnd } from "../src/core/payloads.ts";

// Recorded from Claude Code 2.1.358 (`claude -p … --settings hooks.json`); paths and ids replaced.
const CC_PAYLOAD = {
	session_id: "ccs1",
	transcript_path: "/home/u/.claude/projects/-proj/ccs1.jsonl",
	cwd: "/proj",
	permission_mode: "default",
	hook_event_name: "PostToolUseFailure",
	tool_name: "Bash",
	tool_input: { command: "npm test", description: "Run the tests" },
	tool_use_id: "toolu_01",
	error: "Exit code 1\nwarning first\nTypeError: Cannot read properties of undefined (reading 'map')",
	is_interrupt: false,
	duration_ms: 223,
};

test("fromClaudePostToolUseFailure maps a failing Bash call to a FailureEvent", () => {
	const ev = fromClaudePostToolUseFailure(CC_PAYLOAD)!;
	assert.equal(ev.exitCode, 1);
	assert.equal(ev.command, "npm test");
	assert.equal(ev.isError, true);
	assert.equal(ev.outputTail, "warning first\nTypeError: Cannot read properties of undefined (reading 'map')");
	assert.equal(ev.harness, "claude-code");
	assert.equal(ev.sessionId, "ccs1");
	assert.equal(ev.tool, "bash");
	assert.equal(ev.cwd, "/proj");
});

test("fromClaudePostToolUseFailure maps PowerShell, and an error without an exit code", () => {
	const ps = fromClaudePostToolUseFailure({ ...CC_PAYLOAD, tool_name: "PowerShell", error: "Exit code 4\nps-fail" })!;
	assert.equal(ps.tool, "powershell");
	assert.equal(ps.exitCode, 4);
	const noShell = fromClaudePostToolUseFailure({ ...CC_PAYLOAD, error: "spawn bash ENOENT" })!;
	assert.equal(noShell.exitCode, undefined);
	assert.equal(noShell.outputTail, "spawn bash ENOENT");
});

test("fromClaudePostToolUseFailure: a timeout is recognizable by its command", () => {
	const ev = fromClaudePostToolUseFailure({ ...CC_PAYLOAD, error: "Exit code 143\nCommand timed out after 2m 0s\nstarted" })!;
	assert.equal(ev.exitCode, 143);
	assert.equal(normalizeSignature(ev.outputTail), "command timed out after 2m 0s: npm test");
	const withError = fromClaudePostToolUseFailure({ ...CC_PAYLOAD, error: "Exit code 143\nCommand timed out after 2m 0s\nError: port 3000 in use" })!;
	assert.equal(normalizeSignature(withError.outputTail), "error: port # in use");
});

test("fromClaudePostToolUseFailure returns null when there is nothing to learn from", () => {
	for (const [why, p] of [
		["silent failure", { ...CC_PAYLOAD, error: "Exit code 5" }],
		["silent failure, as Claude Code words it", { ...CC_PAYLOAD, error: "Exit code 3\n\n\n(Bash returned no output)" }],
		["interrupted by the user", { ...CC_PAYLOAD, is_interrupt: true }],
		["another tool", { ...CC_PAYLOAD, tool_name: "Edit" }],
		["a PostToolUse payload (the command succeeded)", { ...CC_PAYLOAD, hook_event_name: "PostToolUse", error: undefined, tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false } }],
	] as const) {
		assert.equal(fromClaudePostToolUseFailure(p), null, why);
	}
});

test("fromClaudePostToolUseFailure is fail-open on junk shapes", () => {
	assert.equal(fromClaudePostToolUseFailure(null), null);
	assert.equal(fromClaudePostToolUseFailure(42), null);
	assert.equal(fromClaudePostToolUseFailure({}), null);
	assert.equal(fromClaudePostToolUseFailure({ tool_name: "Bash" }), null);
});

test("fromClaudeSessionEnd maps id/cwd/reason", () => {
	const h = fromClaudeSessionEnd({ session_id: "ccs1", cwd: "/proj", reason: "exit" })!;
	assert.deepEqual(h, { harness: "claude-code", sessionId: "ccs1", cwd: "/proj", reason: "exit" });
});

test("fromClaudeSessionEnd returns null without a session_id and fills missing fields", () => {
	assert.equal(fromClaudeSessionEnd({}), null);
	assert.equal(fromClaudeSessionEnd(null), null);
	assert.deepEqual(fromClaudeSessionEnd({ session_id: "s" }), { harness: "claude-code", sessionId: "s", cwd: "", reason: "" });
});

const AGY_PAYLOAD = {
	conversationId: "ag1",
	cwd: "/proj",
	workspacePaths: ["/proj"],
	hookEventName: "PostToolUse",
	toolCall: {
		id: "toolu_01",
		name: "run_command",
		args: { CommandLine: "npm test" },
	},
	error: "exit status 1",
};

test("fromAntigravityPostToolUse maps failing run_command to FailureEvent and extracts exitCode", () => {
	const ev = fromAntigravityPostToolUse(AGY_PAYLOAD)!;
	assert.equal(ev.harness, "antigravity");
	assert.equal(ev.sessionId, "ag1");
	assert.equal(ev.tool, "run_command");
	assert.equal(ev.command, "npm test");
	assert.equal(ev.isError, true);
	assert.equal(ev.exitCode, 1);
	assert.match(ev.outputTail, /exit status 1/);
	assert.equal(ev.cwd, "/proj");
});

test("fromAntigravityPostToolUse falls back to workspacePaths[0] when cwd is omitted", () => {
	const ev = fromAntigravityPostToolUse({ ...AGY_PAYLOAD, cwd: undefined, workspacePaths: ["/ws"] })!;
	assert.equal(ev.cwd, "/ws");
});

test("fromAntigravityPostToolUse returns null for success and non-run_command tools", () => {
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, error: undefined }), null);
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, error: "" }), null);
	assert.equal(fromAntigravityPostToolUse({ ...AGY_PAYLOAD, toolCall: { name: "read_file", args: {} } }), null);
	assert.equal(fromAntigravityPostToolUse(null), null);
});

test("fromAntigravityStop maps conversationId/cwd/terminationReason", () => {
	const h = fromAntigravityStop({ conversationId: "ag1", cwd: "/proj", terminationReason: "NO_TOOL_CALL" })!;
	assert.deepEqual(h, { harness: "antigravity", sessionId: "ag1", cwd: "/proj", reason: "NO_TOOL_CALL" });
	assert.equal(fromAntigravityStop({}), null);
	assert.equal(fromAntigravityStop(null), null);
});

test("fromAntigravitySuccess maps succeeding run_command when error is absent and exitCode is 0 or omitted", () => {
	const s1 = fromAntigravitySuccess({
		conversationId: "ag1",
		cwd: "/proj",
		toolCall: { id: "t1", name: "run_command", args: { CommandLine: "npm test" } },
	})!;
	assert.equal(s1.harness, "antigravity");
	assert.equal(s1.sessionId, "ag1");
	assert.equal(s1.command, "npm test");
	assert.equal(s1.cwd, "/proj");
	assert.ok(s1.ts);

	const s2 = fromAntigravitySuccess({
		workspacePaths: ["/ws"],
		toolCall: { name: "run_command", args: { CommandLine: "cargo check" } },
		toolResponse: { exitCode: 0 },
		error: "   ",
	})!;
	assert.equal(s2.sessionId, "unknown");
	assert.equal(s2.cwd, "/ws");
	assert.equal(s2.command, "cargo check");
});

test("fromAntigravitySuccess returns null for failures, non-run_command, missing CommandLine, and junk", () => {
	assert.equal(fromAntigravitySuccess(AGY_PAYLOAD), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolResponse: { exitCode: 2 } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, tool_response: { exit_code: 1 } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, exitCode: 1 }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "read_file", args: { CommandLine: "x" } } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "run_command", args: {} } }), null);
	assert.equal(fromAntigravitySuccess({ ...AGY_PAYLOAD, error: undefined, toolCall: { name: "run_command", args: { CommandLine: "  " } } }), null);
	assert.equal(fromAntigravitySuccess(null), null);
});

test("empty string session_id / conversationId defaults to 'unknown' consistently", () => {
	const cc = fromClaudePostToolUseFailure({ ...CC_PAYLOAD, session_id: "" })!;
	assert.equal(cc.sessionId, "unknown");
	const agFail = fromAntigravityPostToolUse({ ...AGY_PAYLOAD, conversationId: "" })!;
	assert.equal(agFail.sessionId, "unknown");
	const agOk = fromAntigravitySuccess({
		conversationId: "",
		cwd: "/proj",
		toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
	})!;
	assert.equal(agOk.sessionId, "unknown");
});
