import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { findLegacyHomes, homeRoot } from "./paths.ts";
import { loadManifestChecked, manifestPath, saveManifest, type InstallManifest } from "./manifest.ts";

export interface LegacyMove { from: string; to: string }
export interface LegacyPlan { moves: LegacyMove[]; conflicts: LegacyMove[]; manifestCorrupt: boolean }

function freshManifest(): InstallManifest {
	return { version: 1 as const, installedAt: new Date().toISOString(), migrations: [], harnesses: {} };
}

/** What migrateLegacyHomes would do — reads only: nothing is moved or recorded. */
export function planLegacyMigrations(): LegacyPlan {
	const root = homeRoot();
	const plan: LegacyPlan = { moves: [], conflicts: [], manifestCorrupt: loadManifestChecked(root).status === "corrupt" };
	for (const from of findLegacyHomes()) {
		// legacy path: <...>/projects/<slug>/memory → derive slug from the parent dir name
		const slug = from.split(/[\\/]/).at(-2) ?? "";
		if (!slug) continue;
		const to = join(root, "projects", slug, "memory");
		if (existsSync(to)) plan.conflicts.push({ from, to });
		else plan.moves.push({ from, to });
	}
	return plan;
}

/** Problems that block a clean migration, as report lines. */
export function migrationProblems(plan: LegacyPlan): string[] {
	const out: string[] = [];
	if (plan.manifestCorrupt) out.push(`manifest at ${manifestPath(homeRoot())} is corrupt — not recording migrations`);
	for (const c of plan.conflicts) out.push(`both homes exist: ${c.from} and ${c.to} — resolve manually`);
	return out;
}

/** `errors` has a line for each conflict too; more errors than conflicts means a move failed. */
export function migrateLegacyHomes(): { moved: LegacyMove[]; conflicts: LegacyMove[]; errors: string[] } {
	const moved: LegacyMove[] = [];
	const plan = planLegacyMigrations();
	const errors = migrationProblems(plan);
	const root = homeRoot();
	const loaded = loadManifestChecked(root);
	const manifest = loaded.status === "ok" ? loaded.manifest : freshManifest();
	const canRecord = loaded.status !== "corrupt";

	for (const { from, to } of plan.moves) {
		try {
			mkdirSync(dirname(to), { recursive: true });
			renameSync(from, to);
		} catch (err) {
			errors.push(`failed to move ${from}: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}
		manifest.migrations.push({ from, to, at: new Date().toISOString() });
		moved.push({ from, to });
		if (canRecord) saveManifest(root, manifest);
	}
	return { moved, conflicts: plan.conflicts, errors };
}
