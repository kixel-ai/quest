import { resolve } from "node:path";

/**
 * The Wrangler entry point that the workspace holding Worker directory `worker` installed, run with Node. A fixed path,
 * as the gate's web-types task runs, not Bun's resolver: a Bun process that started before `bun install` made
 * node_modules, as deploy.ts does on a fresh checkout, never sees it, and resolves into Bun's global cache instead.
 */
export function wrangler(worker: string): string {
	return resolve(worker, "../../node_modules/wrangler/bin/wrangler.js");
}
