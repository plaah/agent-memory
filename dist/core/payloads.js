function nonEmptyId(v) {
    return typeof v === "string" && v ? v : v !== undefined && v !== null && String(v) ? String(v) : "unknown";
}
/**
 * Claude Code PostToolUseFailure payload. PostToolUse only fires for commands that
 * succeed; one that exits non-zero arrives here, as `error`: "Exit code N" on the
 * first line, then stdout and stderr interleaved (at most ~10,000 characters).
 * Payloads can be recorded with a hook that runs `cat >> payloads.jsonl` and
 *   claude -p "Run with Bash: exit 3" --setting-sources "" --settings hooks.json --allowedTools Bash
 */
export function fromClaudePostToolUseFailure(p) {
    if (!p || (p.tool_name !== "Bash" && p.tool_name !== "PowerShell"))
        return null;
    if (typeof p.error !== "string" || p.is_interrupt === true)
        return null;
    const [firstLine, code] = p.error.match(/^Exit code (\d+)\s*/) ?? ["", undefined];
    const output = p.error.slice(firstLine.length).trim();
    // a silent failure (`cmd /c exit 5`) has nothing to recognize it by later
    if (!output || output === `(${p.tool_name} returned no output)`)
        return null;
    const command = typeof p.tool_input?.command === "string" ? p.tool_input.command : undefined;
    const [, timeout, rest] = output.match(/^(Command timed out after [^\n]*)\n?([\s\S]*)$/) ?? [];
    return {
        harness: "claude-code",
        sessionId: nonEmptyId(p.session_id),
        tool: p.tool_name.toLowerCase(),
        command,
        isError: true,
        exitCode: code === undefined ? undefined : Number(code),
        // Claude Code puts the timeout first; the signature falls back to the last line, so name it there
        outputTail: timeout ? `${rest}\n${timeout}: ${command ?? ""}`.trim() : output,
        cwd: String(p.cwd ?? ""),
        branch: "",
        ts: new Date().toISOString(),
    };
}
export function fromClaudeSessionEnd(p) {
    if (!p?.session_id)
        return null;
    return { harness: "claude-code", sessionId: String(p.session_id), cwd: String(p.cwd ?? ""), reason: String(p.reason ?? "") };
}
function antigravityCwd(p) {
    if (typeof p?.cwd === "string" && p.cwd)
        return p.cwd;
    if (Array.isArray(p?.workspacePaths) && typeof p.workspacePaths[0] === "string")
        return p.workspacePaths[0];
    return "";
}
function antigravityStatus(p) {
    const errorStr = typeof p.error === "string" ? p.error.trim() : "";
    const tr = p.toolResponse ?? p.tool_response ?? {};
    const explicitCode = typeof tr.exitCode === "number" ? tr.exitCode :
        typeof tr.exit_code === "number" ? tr.exit_code :
            typeof p.exitCode === "number" ? p.exitCode :
                undefined;
    return { errorStr, explicitCode };
}
// Antigravity PostToolUse payload (camelCase protojson envelope):
// { conversationId, cwd, workspacePaths, toolCall: { id, name, args }, error?, ... }
export function fromAntigravityPostToolUse(p) {
    if (!p || typeof p !== "object")
        return null;
    if (p.toolCall?.name !== "run_command")
        return null;
    const { errorStr, explicitCode } = antigravityStatus(p);
    const tr = p.toolResponse ?? p.tool_response ?? {};
    const parsedCode = errorStr.match(/\bexit(?:ed with)? (?:status|code)\s+(\d+)\b/i)?.[1];
    const exitCode = explicitCode ?? (parsedCode !== undefined ? Number(parsedCode) : undefined);
    const failed = errorStr.length > 0 || (exitCode !== undefined && exitCode !== 0);
    if (!failed)
        return null;
    const out = [
        errorStr,
        typeof tr.stderr === "string" ? tr.stderr : "",
        typeof tr.stdout === "string" ? tr.stdout : "",
        typeof tr.output === "string" ? tr.output : "",
        typeof p.output === "string" ? p.output : "",
    ].filter(Boolean).join("\n");
    return {
        harness: "antigravity",
        sessionId: nonEmptyId(p.conversationId),
        tool: "run_command",
        command: typeof p.toolCall?.args?.CommandLine === "string" ? p.toolCall.args.CommandLine : undefined,
        isError: true,
        exitCode,
        outputTail: out.slice(-4096),
        cwd: antigravityCwd(p),
        branch: "",
        ts: new Date().toISOString(),
    };
}
/** Map a successful Antigravity PostToolUse run_command payload; returns null on failures or other tools. */
export function fromAntigravitySuccess(p) {
    if (!p || typeof p !== "object")
        return null;
    if (p.toolCall?.name !== "run_command")
        return null;
    const { errorStr, explicitCode } = antigravityStatus(p);
    if (errorStr.length > 0 || (explicitCode !== undefined && explicitCode !== 0))
        return null;
    const command = typeof p.toolCall?.args?.CommandLine === "string" ? p.toolCall.args.CommandLine : "";
    if (!command.trim())
        return null;
    return {
        harness: "antigravity",
        sessionId: nonEmptyId(p.conversationId),
        command,
        cwd: antigravityCwd(p),
        ts: new Date().toISOString(),
    };
}
export function fromAntigravityStop(p) {
    if (!p?.conversationId)
        return null;
    return {
        harness: "antigravity",
        sessionId: String(p.conversationId),
        cwd: antigravityCwd(p),
        reason: String(p.terminationReason ?? ""),
    };
}
