// Typechecks, lints, and runs the tests that the changes since a base can affect, as scripts/route.ts routes them:
// `just web-check`'s steps after the asset build and type generation.
//
//   bun scripts/check.ts [--no-tests] [--all | <base>]
//
// The base is `<base>`, else GITHUB_BASE_REF (a `quest-bump` pull request's base in CI), else origin/main. The changes are every
// path that differs from where HEAD forked from it, the working tree's and untracked files included. `--all`, or a
// change any test can reach, runs every test.
//
// Beside the typechecks it refuses Durable Object RPC skew between the fork point and the working tree
// (scripts/skew.ts), since that fails calls for minutes after the deploy and no test sees it. The typechecks, lint, and
// skew check run at once, followed by the tests.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { route } from "./route";
import { extract, skew, WORKER_PATH } from "./skew";

/** The output of `git ...`, which must succeed. */
function git(...args: string[]): string {
	const done = spawnSync("git", args, { encoding: "utf8" });
	if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr.trim()}`);
	return done.stdout;
}

/**
 * Runs `command` beside the others, resolving to whether it passed. Its output goes straight to this process's with
 * `live`, else is held and printed whole once it ends, so steps running at once never interleave their lines.
 */
function step(live: boolean, ...command: string[]): Promise<boolean> {
	const [bin = "", ...args] = command;
	const shown = `$ ${command.join(" ")}`;
	if (live) console.error(shown);
	return new Promise((done, fail) => {
		const child = spawn(bin, args, { stdio: live ? "inherit" : ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			output += chunk;
		});
		child.on("error", fail);
		child.on("close", (status) => {
			if (!live) process.stderr.write(`${shown}\n${output}`);
			done(status === 0);
		});
	});
}

/** Whether deploying the working tree over commit `fork` keeps Durable Object RPC working, saying why if not. */
async function rpc(fork: string): Promise<boolean> {
	// One extracted tree per fork point: the tree of a commit never changes, so later checks of the branch reuse it.
	const cache = resolve(".tmp/rpc");
	for (const entry of existsSync(cache) ? readdirSync(cache) : [])
		if (entry !== fork) rmSync(join(cache, entry), { recursive: true, force: true });
	const base = join(cache, fork);
	const old = await extract(resolve("../.."), fork, base);
	const problems = await skew(join(base, ".work"), old, resolve("."));
	for (const problem of problems) console.error(`check: ${problem}`);
	if (problems.length === 0) return true;
	// A stub typed `DurableObjectStub<Class>` names this tree's class, so the old one fails to fit it however it is used.
	console.error(
		"check: land a new Durable Object method a deploy before its callers, and remove callers a deploy before " +
			"their method; type stubs by inference from Env, never as DurableObjectStub<Class>",
	);
	return false;
}

const args = process.argv.slice(2);
const noTests = args[0] === "--no-tests";
const [arg = "", ...extra] = noTests ? args.slice(1) : args;
const root = resolve("../..");
if (extra.length > 0) throw new Error("usage: bun scripts/check.ts [--no-tests] [--all | <base>]");
let tests: "all" | string[] = "all";
let fork: string | undefined;
if (arg !== "--all") {
	const base = arg || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/main");
	const merged = spawnSync("git", ["merge-base", base, "HEAD"], { encoding: "utf8" });
	if (merged.status !== 0) throw new Error(`no merge base with ${base}: fetch it, or run \`just web-check --all\``);
	const changed = [
		...git("-C", root, "diff", "--name-only", "--no-renames", merged.stdout.trim()).split("\n"),
		...git("-C", root, "ls-files", "--others", "--exclude-standard").split("\n"),
	].filter((path) => path !== "");
	const worker = `${WORKER_PATH}/`;
	const shared = changed.some((path) => path.startsWith("packages/core/") || path === "bun.lock");
	const paths = [
		...new Set(changed.filter((path) => path.startsWith(worker)).map((path) => path.slice(worker.length))),
	];
	tests = shared ? "all" : route(paths);
	console.error(`check: ${paths.length} Worker paths changed since ${base}`);
	const ref = merged.stdout.trim();
	const affectsRpc =
		shared ||
		paths.some((path) => (path.startsWith("src/") && !path.startsWith("src/client/")) || path === "wrangler.jsonc");
	// A base before the import has no Worker. The production handoff checks its separately verified baseline.
	if (affectsRpc && git("-C", root, "ls-tree", ref, "--", `${WORKER_PATH}/wrangler.jsonc`).trim()) fork = ref;
}

// The skew check reports a type error of the working tree's own only where its typecheck does too: each side's
// errors with its own classes are left out of what it reports.
const checks = [
	step(false, "bun", "tsc", "-p", "tsconfig.json"),
	step(false, "bun", "tsc", "-p", "src/client/tsconfig.json"),
	step(false, "bun", "biome", "check", "--error-on-warnings", "."),
	// A skew check that fails to run says so beside the others' output rather than cutting it off.
	...(fork
		? [
				rpc(fork).catch((err: unknown) => {
					console.error(`check: the skew check failed to run: ${err instanceof Error ? err.stack : err}`);
					return false;
				}),
			]
		: []),
];
if ((await Promise.all(checks)).includes(false)) process.exit(1);

const runs: Promise<boolean>[] = [];
if (noTests) process.exit(0);
const vitest = "../../node_modules/vitest/vitest.mjs";
if (tests === "all") runs.push(step(true, "node", vitest, "run"));
else {
	// A deleted test file has nothing left to run.
	const kept = tests.filter((path) => existsSync(path));
	if (kept.length > 0) runs.push(step(true, "node", vitest, "run", ...kept));
	else console.error("check: no test can see these changes; `just web-check --all` runs them all");
}
if ((await Promise.all(runs)).includes(false)) process.exit(1);
