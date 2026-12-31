import { readFileSync } from "node:fs";
let cached = null;
/** Read package version from package.json (cached, fallback "0.5.1"). */
export function packageVersion() {
    if (cached)
        return cached;
    for (const rel of ["../../package.json", "../package.json"]) {
        try {
            const v = String(JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf-8")).version ?? "").trim();
            if (v)
                return (cached = v);
        }
        catch { }
    }
    return (cached = "0.5.1");
}
