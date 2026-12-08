// Write every dashboard's provisioning JSON: `bun dashboards/build.ts [directory]`, by default `dist/dashboards`.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { dashboards } from "./dashboards";

/** A dashboard's provisioning file: its JSON, ending in a newline. */
export function render(dashboard: (typeof dashboards)[number]): string {
	return JSON.stringify(dashboard, null, "\t") + "\n";
}

if (import.meta.main) {
	const directory = process.argv[2] ?? join(import.meta.dir, "..", "dist", "dashboards");
	// Rewritten whole, so a renamed dashboard leaves no stale file for Grafana to provision.
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	for (const dashboard of dashboards) writeFileSync(join(directory, `${dashboard.uid}.json`), render(dashboard));
	console.log(`wrote ${dashboards.length} dashboards to ${directory}`);
}
