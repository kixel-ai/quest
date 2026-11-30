// Check the Durable Object RPC surface against the fork point, even when the other tasks take cached passes.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { extract, skew, WORKER_PATH } from "./skew";

const root = resolve("../..");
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
		throw new Error(`no merge base with ${base}: ${fork.stderr.trim() || "fetch its history or pass another base"}`);
	console.error(`check: no merge base with ${base}; skipping the RPC comparison`);
	process.exit(0);
}

const sha = fork.stdout.trim();
const worker = git("ls-tree", sha, "--", `${WORKER_PATH}/wrangler.jsonc`);
if (worker.status !== 0) throw new Error(`git ls-tree ${sha} failed: ${worker.stderr.trim()}`);
// The deploy compares separately against the verified production baseline if the fork predates the import.
if (!worker.stdout.trim()) {
	console.error(`check: ${base} (${sha.slice(0, 12)}) has no Worker; the deploy checks its production baseline`);
	process.exit(0);
}

console.error(`check: checking Durable Object RPC against ${base} (${sha.slice(0, 12)})`);
// The archived tree's generated bindings depend on the installed Wrangler and workerd.
const lock = new Bun.CryptoHasher("sha256").update(readFileSync(join(root, "bun.lock"))).digest("hex");
const cache = resolve(".tmp/rpc");
mkdirSync(cache, { recursive: true });
const old = await extract(root, sha, join(cache, `${sha}-${lock}`));
const work = mkdtempSync(join(cache, "check-"));
try {
	const problems = await skew(work, old, resolve("."));
	for (const problem of problems) console.error(`check: ${problem}`);
	if (problems.length > 0) {
		console.error(
			"check: land a new Durable Object method a deploy before its callers, and remove callers a deploy before " +
				"their method; type stubs by inference from Env, never as DurableObjectStub<Class>",
		);
		process.exitCode = 1;
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}
