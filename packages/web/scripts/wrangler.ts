import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Find the checkout's Wrangler entry point so it runs with Node. */
export function wrangler(worker: string): string {
	const manifest = createRequire(join(worker, "package.json")).resolve("wrangler/package.json");
	return join(dirname(manifest), "bin/wrangler.js");
}
