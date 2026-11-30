import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The Wrangler entry point in the nearest node_modules at or above `worker`, run with Node, found as Node would. Not with
 * Bun's resolver: a Bun process that started before `bun install` made node_modules, as deploy.ts does on a fresh
 * checkout, never sees it, and resolves into Bun's global cache, where Wrangler cannot find its dependencies.
 */
export function wrangler(worker: string): string {
	for (let dir = resolve(worker); ; dir = dirname(dir)) {
		const bin = join(dir, "node_modules/wrangler/bin/wrangler.js");
		if (existsSync(bin)) return bin;
		if (dirname(dir) === dir) throw new Error(`no node_modules at or above ${worker} installs Wrangler`);
	}
}
