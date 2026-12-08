// Check the ingest wire contract against the fork point, both ways, even when the other tasks take cached passes.
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

import { extract, hasWire, load, skew } from "./skew";

const root = resolve(import.meta.dir, "../../..");
// --all runs without QUEST_BASE, but a full check still compares against a base when it has one.
const supplied =
	process.env.QUEST_BASE ??
	(process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : process.env.QUEST_LAND_BASE);
const base = supplied || "origin/main";

function git(...args: string[]) {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	if (result.error) throw result.error;
	return result;
}

const ref = git("rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`);
const fork = ref.status === 0 ? git("merge-base", ref.stdout.trim(), "HEAD") : ref;
if (fork.status !== 0) {
	if (supplied || fork.status !== 1)
		throw new Error(
			`no merge base with ${base}: ${fork.stderr.trim() || "fetch its history or pass another base"}`,
		);
	console.error(`check: no merge base with ${base}; skipping the wire comparison`);
	process.exit(0);
}

const sha = fork.stdout.trim();
// Only until the wire modules land: every later base has them.
if (!hasWire(root, sha)) {
	console.error(`check: ${base} (${sha.slice(0, 12)}) predates the wire modules; nothing to compare against`);
	process.exit(0);
}

console.error(`check: checking the ingest wire against ${base} (${sha.slice(0, 12)})`);
const old = extract(root, sha, join(root, ".tmp/server-skew"));
try {
	// The base's core resolves its own dependencies from this checkout's node_modules, which a change to them can break.
	const before = await load(old.dir).catch((error: unknown) => {
		throw new Error(`the merge base's wire modules do not load against this checkout's dependencies`, {
			cause: error,
		});
	});
	const problems = skew(before, await load(root));
	for (const problem of problems) console.error(`check: ${problem}`);
	if (problems.length > 0) {
		console.error(
			"check: senders and the server deploy separately, so expand before contracting: land a server that accepts a " +
				"new field or path before any sender posts it, and stop every sender posting one before the server " +
				"refuses it, listing such a field under Unsent in packages/server/test/wire.ts meanwhile",
		);
		process.exitCode = 1;
	}
} finally {
	old.remove();
}
