import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Agents run this checkout's CLI as `bun run --silent quest`, and every task it starts inherits that PATH. Wrangler,
// Vitest, and miniflare need Node: with bunfig.toml's `[run] bun = true`, `node` there would be Bun instead.
test("bun run leaves node as Node", () => {
	const child = spawnSync(process.execPath, ["run", "--silent", "node", "-p", 'process.versions.bun ?? "node"'], {
		cwd: fileURLToPath(new URL("../../..", import.meta.url)),
		encoding: "utf8",
	});
	expect(child.status, child.stderr).toBe(0);
	expect(child.stdout.trim()).toBe("node");
});
