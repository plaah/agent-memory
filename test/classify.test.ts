import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, normalizeSignature, redact } from "../src/core/classify.ts";

test("classify: infra/flaky beats other rules", () => {
	assert.equal(classify({ isError: true, exitCode: 1, outputTail: "npm ERR! code ETIMEDOUT\nnpm ERR! network" }), "infra/flaky");
	assert.equal(classify({ isError: true, outputTail: "Error: 429 rate limit exceeded" }), "infra/flaky");
});
test("classify: tool-error = isError without an exit code", () => {
	assert.equal(classify({ isError: true, outputTail: "MCP tool failed: schema validation" }), "tool-error");
});
test("classify: code/test via output or build/test command", () => {
	assert.equal(classify({ isError: true, exitCode: 1, outputTail: "FAIL test/foo.test.ts\nAssertionError: expected 1 to equal 2" }), "code/test");
	assert.equal(classify({ isError: true, exitCode: 2, outputTail: "error TS2349: not callable", command: "npm run build" }), "code/test");
});
test("classify: unknown fallback for bare nonzero exit", () => {
	assert.equal(classify({ isError: true, exitCode: 1, outputTail: "something broke" }), "unknown");
});
test("normalizeSignature strips timestamps, paths, numbers; caps at 120", () => {
	const sig = normalizeSignature("2026-10-07T14:32:11Z Error: /Users/x/repo/src/a.ts failed after 3 retries");
	assert.equal(sig, "error: <path> failed after # retries");
	assert.ok(normalizeSignature("x".repeat(500)).length <= 120);
});
test("normalizeSignature picks the first error-ish line, else last non-empty", () => {
	assert.equal(normalizeSignature("noise\nError: boom\ntrailing"), "error: boom");
	assert.equal(normalizeSignature("noise only\nlast line"), "last line");
});
test("normalizeSignature strips quote characters so quoting variants dedupe", () => {
	const a = normalizeSignature('Error: "EMFILE: too many open files"');
	const b = normalizeSignature("Error: 'EMFILE: too many open files'");
	const c = normalizeSignature("Error: `EMFILE: too many open files`");
	const d = normalizeSignature("Error: EMFILE: too many open files");
	assert.deepStrictEqual(a, b);
	assert.deepStrictEqual(b, c);
	assert.deepStrictEqual(c, d);
	assert.deepStrictEqual(a, "error: emfile: too many open files");
});
test("redact finds secrets under longer names, in JSON, URLs, flags and Basic auth", () => {
	const S = "Zq9Xk2Lm7Pw4";
	for (const text of [
		`DB_PASSWORD=${S}`, `PGPASSWORD=${S}`, `GITHUB_TOKEN=${S}`, `export AWS_SECRET_ACCESS_KEY="${S}"`, `STRIPE_KEY=${S}`, `MYSQL_PWD=${S}`,
		`client_secret: ${S}`, `dbPassword = '${S}'`, `accessToken: "${S}"`,
		`{"password":"${S}","user":"me"}`, `{"access_token": "${S}"}`, `{\\"api_key\\":\\"${S}\\"}`, `{'secret': '${S}'}`,
		`postgres://admin:${S}@db.example/x`, `https://x-access-token:${S}@github.com/a/b.git`, `Server=x;User Id=sa;Pwd=${S};`,
		`curl -H "Authorization: Basic ${S}" https://example.com`, `authorization: token ${S}`, `{"Authorization":"Basic ${S}"}`,
		`mysql --password ${S}`, `deploy --api-token ${S} --env prod`,
		`gho_${S}${S}`, `github_pat_${S}_${S}`, `eyJhbGciOiJIUzI1NiJ9.${S}.${S}`, `-----BEGIN RSA PRIVATE KEY-----\n${S}\n-----END RSA PRIVATE KEY-----`,
	]) assert.ok(!redact(text).includes(S), `${text} -> ${redact(text)}`);
	// what surrounds a secret stays
	assert.equal(redact(`postgres://admin:${S}@db/x refused`), "postgres://admin:<redacted>@db/x refused");
	assert.equal(redact(`{"password":"${S}","user":"me"}`), '{"password":<redacted>,"user":"me"}');
});

test("redact leaves ordinary error text readable", () => {
	for (const text of [
		"SyntaxError: Unexpected token '}' in JSON at position 4", "error: password authentication failed for user app",
		"used 1200 tokens: 128000 max_tokens=4096", "tokenizer: failed to load", "AuthError: login required", "OAuth: consent screen missing",
		"PWD=/home/me/app OLDPWD=/home/me", "primary_key=True", "error: option --token\nis required", "http://localhost:3000/@scope/pkg", "-".repeat(20_000),
	]) assert.equal(redact(text), text);
});

test("redact strips secrets from tails", () => {
	assert.equal(redact("token=abc123 --password=hunter2"), "token=<redacted> --password=<redacted>");
	assert.equal(redact("Authorization: Bearer xyz789"), "authorization: <redacted>");
	assert.equal(redact("log Authorization: Bearer xyz789 end"), "log authorization: <redacted> end");
	assert.equal(redact("key=abc123"), "key=<redacted>");
	assert.equal(redact("key: value stays"), "key: value stays");
	assert.equal(redact(`ghp_${"a".repeat(20)}`), "<redacted>");
	assert.equal(redact(`glpat-${"a".repeat(20)}`), "<redacted>");
	assert.equal(redact("xoxb-1234-abcdef"), "<redacted>");
	assert.equal(redact("AKIAIOSFODNN7EXAMPLE"), "<redacted>");
	assert.equal(redact("sk-proj-abc123456789"), "<redacted>");
	assert.equal(redact("Bearer my-secret-jwt"), "Bearer <redacted>");
	assert.equal(redact('TOKEN="quotedSecret123" password=\'my secret\' key="k123"'), "TOKEN=<redacted> password=<redacted> key=<redacted>");
});

test("normalizeSignature skips letterless lines (bare exit code) instead of returning '#'", () => {
	assert.equal(normalizeSignature("0 "), ""); // appendFailure falls back to "unknown failure"
	assert.equal(normalizeSignature("build output here\n0\n"), "build output here");
	assert.equal(normalizeSignature("\n42\n"), "");
});
