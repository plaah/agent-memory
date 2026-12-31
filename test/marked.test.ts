import { test } from "node:test";
import assert from "node:assert/strict";
import {
	markers,
	hasMarkedBlock,
	hasDanglingBegin,
	upsertMarkedBlock,
	exciseMarkedBlock,
	exciseAllMarkedBlocks,
	exciseLegacyBlocks,
	MARKER_TAG,
	LEGACY_MARKER_TAGS,
} from "../src/core/marked.ts";

const m = markers("agent-memory", "hash");

test("markers formats by style", () => {
  assert.deepEqual(markers("x", "hash"), { begin: "# BEGIN x", end: "# END x" });
  assert.deepEqual(markers("x", "html"), { begin: "<!-- BEGIN x -->", end: "<!-- END x -->" });
});

test("MARKER_TAG is agent-memory with a harness-memory legacy alias", () => {
  assert.equal(MARKER_TAG, "agent-memory");
  assert.deepEqual(LEGACY_MARKER_TAGS, ["harness-memory"]);
});

test("upsert appends when absent", () => {
  const out = upsertMarkedBlock("head\n", m, "block-a");
  assert.ok(out.includes("head\n") && out.includes("# BEGIN agent-memory") && out.includes("block-a"));
});

test("upsert replaces existing block content", () => {
  const one = upsertMarkedBlock("head\n", m, "block-a");
  const two = upsertMarkedBlock(one, m, "block-b");
  assert.ok(two.includes("block-b") && !two.includes("block-a"));
  assert.equal((two.match(/# BEGIN agent-memory/g) ?? []).length, 1);
});

test("hasMarkedBlock detects presence", () => {
  assert.equal(hasMarkedBlock(upsertMarkedBlock("", m, "b"), m), true);
  assert.equal(hasMarkedBlock("", m), false);
});

test("excise removes markers and content, no-op when absent", () => {
  const withBlock = upsertMarkedBlock("head\n", m, "b");
  assert.equal(exciseMarkedBlock(withBlock, m).trim(), "head");
  assert.equal(exciseMarkedBlock("plain", m), "plain");
});

test("a marker does not match inside a longer one (agent-memory vs agent-memory-mcp)", () => {
  const mcp = markers("agent-memory-mcp", "hash");
  const text = upsertMarkedBlock("head\n", mcp, "mcp-block");
  assert.equal(hasMarkedBlock(text, m), false);
  assert.equal(hasDanglingBegin("# BEGIN agent-memory-mcp\nx\n", m), false);
  assert.equal(exciseMarkedBlock(text, m), text);
  const both = upsertMarkedBlock(text, m, "hook-block");
  assert.ok(both.includes("mcp-block") && both.includes("hook-block"));
  assert.equal(exciseMarkedBlock(both, m), text);
});

test("what follows a block stays as it is, also text right behind the marker", () => {
  for (const style of ["hash", "html"] as const) {
    const own = markers("agent-memory", style);
    for (const after of ["\nnext line\n", "\n\nnext paragraph\n", "Notes\n", "- item\n", ""]) {
      const text = `head\n${own.begin}\nold\n${own.end}${after}`;
      assert.equal(upsertMarkedBlock(text, own, "new"), text.replace("old", "new"));
    }
  }
});

test("html style round-trips", () => {
  const h = markers("agent-memory", "html");
  const out = upsertMarkedBlock("", h, "md-block");
  assert.ok(out.includes("<!-- BEGIN agent-memory -->"));
  assert.equal(upsertMarkedBlock(out, h, "md2").includes("md2"), true);
});

test("dangling BEGIN (no END): hasDanglingBegin detects it", () => {
  assert.equal(hasDanglingBegin(`# BEGIN agent-memory\nuser content`, m), true);
  assert.equal(hasDanglingBegin(upsertMarkedBlock("", m, "b"), m), false);
  assert.equal(hasDanglingBegin("plain text", m), false);
});

test("dangling BEGIN (no END): upsert REFUSES instead of appending a second block", () => {
  // The original data-loss shape: upsert treated a dangling BEGIN as "no
  // block" and appended, leaving two BEGINs and one END.
  const dangling = "user notes\n\n# BEGIN agent-memory\nprecious user content\n";
  assert.throws(() => upsertMarkedBlock(dangling, m, "our block"), /without its matching/);
});

test("dangling BEGIN (no END): excise REFUSES instead of deleting everything to the END", () => {
  // The original data-loss shape: excise treated a dangling BEGIN as a block
  // and removed ALL user content between the BEGIN and our END marker.
  const dangling = "user notes\n\n# BEGIN agent-memory\nprecious user content\n";
  assert.throws(() => exciseMarkedBlock(dangling, m), /without its matching/);
});

test("exciseAllMarkedBlocks removes current + legacy-tag blocks; exciseLegacyBlocks only the legacy ones", () => {
  const current = markers("agent-memory", "hash");
  const legacy = markers("harness-memory", "hash");
  let text = "head\n";
  text = upsertMarkedBlock(text, legacy, "old-version block");
  text = upsertMarkedBlock(text, current, "new-version block");
  assert.equal(exciseLegacyBlocks(text, [current, legacy]).includes("old-version block"), false);
  assert.ok(exciseLegacyBlocks(text, [current, legacy]).includes("new-version block"));
  const bothGone = exciseAllMarkedBlocks(text, [current, legacy]);
  assert.ok(!bothGone.includes("old-version block") && !bothGone.includes("new-version block"));
  assert.equal(bothGone.trim(), "head");
});
