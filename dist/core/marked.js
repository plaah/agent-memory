/**
 * Central marker tag: the name inside every BEGIN/END comment marker we write
 * (markdown + TOML). Renamed from "harness-memory" in 0.2.0.
 */
export const MARKER_TAG = "agent-memory";
/** Marker tags written by older versions of this CLI; remove/re-init still recognize and excise their blocks. */
export const LEGACY_MARKER_TAGS = ["harness-memory"];
export function markers(name, style) {
    return style === "hash"
        ? { begin: `# BEGIN ${name}`, end: `# END ${name}` }
        : { begin: `<!-- BEGIN ${name} -->`, end: `<!-- END ${name} -->` };
}
/** Marker sets for a style: the current tag first, then the legacy aliases. */
export function markerSet(style) {
    return [markers(MARKER_TAG, style), ...LEGACY_MARKER_TAGS.map((t) => markers(t, style))];
}
/** indexOf that does not take the MCP block's "# BEGIN agent-memory-mcp" for "# BEGIN agent-memory". */
export function markerIndex(text, marker, from = 0) {
    let i = text.indexOf(marker, from);
    while (i !== -1 && text.startsWith("-mcp", i + marker.length))
        i = text.indexOf(marker, i + 1);
    return i;
}
/** BEGIN present without its END: a half-edited file we must refuse to touch. */
export function hasDanglingBegin(text, m) {
    return markerIndex(text, m.begin) !== -1 && markerIndex(text, m.end) === -1;
}
function danglingError(m) {
    return new Error(`agent-memory: found ${m.begin} without its matching ${m.end} — the file looks half-edited. ` +
        `Refusing to modify it (a repair guess could destroy content between the markers). ` +
        `Repair the file manually, then re-run.`);
}
export function hasMarkedBlock(text, m) {
    return markerIndex(text, m.begin) !== -1 && markerIndex(text, m.end) !== -1;
}
export function upsertMarkedBlock(text, m, block) {
    if (hasDanglingBegin(text, m))
        throw danglingError(m);
    if (hasMarkedBlock(text, m)) {
        const start = markerIndex(text, m.begin);
        const end = markerIndex(text, m.end, start);
        if (end === -1)
            throw danglingError(m);
        // from END on as it is: without its newline the user's next line would end up in our comment
        return text.slice(0, start) + m.begin + "\n" + block + "\n" + text.slice(end);
    }
    const base = text.endsWith("\n") || text === "" ? text : text + "\n";
    return base + "\n" + m.begin + "\n" + block + "\n" + m.end + "\n";
}
export function exciseMarkedBlock(text, m) {
    if (hasDanglingBegin(text, m))
        throw danglingError(m);
    if (!hasMarkedBlock(text, m))
        return text;
    const start = markerIndex(text, m.begin);
    const end = markerIndex(text, m.end, start);
    if (end === -1)
        return text;
    const after = text.slice(end + m.end.length).replace(/^\n/, "");
    return (text.slice(0, start).replace(/\n+$/, "\n") + after).replace(/^\n+/, "") || "";
}
/** Excise the blocks of every marker in a set (current tag first, then legacy). */
export function exciseAllMarkedBlocks(text, set) {
    let out = text;
    for (const m of set)
        out = exciseMarkedBlock(out, m);
    return out;
}
/** Adoption: drop the LEGACY-tag blocks only, keeping any current-tag block for upsert to replace. */
export function exciseLegacyBlocks(text, set) {
    let out = text;
    for (const m of set.slice(1))
        out = exciseMarkedBlock(out, m);
    return out;
}
