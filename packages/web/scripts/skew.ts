// Typechecks each side of a deploy against the other side's Durable Object classes, as scripts/rpc.ts explains.
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { bound, rebind } from "./rpc";
import { wrangler } from "./wrangler";

export const WORKER_PATH = "packages/web";

/** How a command ended, with its combined output: its exit status, or the signal that killed it. */
export type Ran = { output: string } & ({ status: number } | { status: null; signal: NodeJS.Signals });

/** Runs `command` in `cwd`, resolving to how it ended; rejects with the spawn error if it never started. */
export function run(cwd: string, ...command: string[]): Promise<Ran> {
	const [bin = "", ...args] = command;
	return new Promise((done, fail) => {
		const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk) => {
			output += chunk;
		});
		child.on("error", (error) => fail(new Error(`${bin} failed to start: ${error.message}`, { cause: error })));
		child.on("close", (status, signal) => {
			if (status !== null) done({ output, status });
			else if (signal !== null) done({ output, status, signal });
			else fail(new Error(`${bin} closed with neither an exit status nor a signal`));
		});
	});
}

/** The error that `what` failed, saying how it ended and what it printed. */
export function failed(what: string, ran: Ran): Error {
	const end = ran.status === null ? `was killed by ${ran.signal}` : `exited ${ran.status}`;
	return new Error(`${what} ${end}${ran.output ? `:\n${ran.output}` : " with no output"}`);
}

/** The type errors in `callers`' own sources with its bindings typed as `env` says, as tsc prints them. */
async function errors(dir: string, callers: string, env: string): Promise<Set<string>> {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "env.ts"), env);
	const config = {
		extends: join(callers, "tsconfig.json"),
		include: [join(callers, "src"), join(dir, "env.ts")],
		exclude: [join(callers, "src/client")],
	};
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config));
	const tsc = await run(callers, "bun", "tsc", "-p", join(dir, "tsconfig.json"), "--pretty", "false");
	// A tsc that reports type errors exits nonzero, so only one that reports none failed to run. A killed one may have
	// printed only some of its errors.
	if (tsc.status === null || (tsc.status !== 0 && !/\): error /.test(tsc.output))) throw failed("tsc", tsc);
	const { output } = tsc;
	// A binding that names no class would type every call on it as `any`, passing whatever it calls. The bindings are a
	// .ts file so tsc reports that: skipLibCheck keeps it from checking a .d.ts.
	const unresolved = output.split("\n").filter((line) => /env\.ts\(\d+,\d+\): error /.test(line));
	if (unresolved.length > 0) throw new Error(`the rebound bindings do not typecheck:\n${unresolved.join("\n")}`);
	// Errors in the other tree's files come from its code seeing the callers' bindings, which no deploy mixes.
	return new Set(output.split("\n").filter((line) => /^src\/.+\(\d+,\d+\): error /.test(line)));
}

/**
 * The type errors in `callers`' sources once its bindings are typed by `objects`' classes, less those it has with its
 * own classes: those come from installed packages newer than an old tree's, or from errors of the callers' own that
 * its typecheck reports, not from the objects.
 */
async function typecheck(
	work: string,
	name: string,
	trees: { callers: string; objects: string },
	missing: "own" | "none",
): Promise<string[]> {
	const env = readFileSync(join(trees.callers, "worker-configuration.d.ts"), "utf8");
	const own = { callers: trees.callers, objects: trees.callers };
	const has = bound(readFileSync(join(trees.objects, "worker-configuration.d.ts"), "utf8"));
	const [control, mixed] = await Promise.all([
		errors(join(work, `${name}-control`), trees.callers, rebind(env, own, new Set(), "own")),
		errors(join(work, name), trees.callers, rebind(env, trees, has, missing)),
	]);
	return [...mixed].filter((line) => !control.has(line));
}

// The generated modules a tree's sources import, typed as scripts/assets.ts writes them: the typecheck needs only
// their types, so the base skips a second stylesheet and browser bundle.
const GENERATED = {
	"src/ui/assets.gen.ts": "export const ASSETS: { css: string; js: string } = { css: '', js: '' };\n",
	"src/reread.gen.ts": "export const SCHEMA: string = '';\n",
	"src/rederive.gen.ts": "export const DERIVATION: string = '';\n",
	// Wrangler runs the tree's custom build before it generates types, and an old tree's build would bundle again.
	"scripts/assets.ts": "",
};

/**
 * Extracts commit `ref`'s Worker into `dir` with its generated modules and bindings, beside `root`'s node_modules,
 * unless an earlier run already did: a commit's tree never changes, so `dir` should name it.
 */
export async function extract(root: string, ref: string, dir: string): Promise<string> {
	const worker = join(dir, WORKER_PATH);
	const done = join(dir, ".extracted");
	if (existsSync(done)) return worker;
	// Publish only a complete extraction. Concurrent checks can reuse the winner's tree.
	mkdirSync(dirname(dir), { recursive: true });
	const staging = mkdtempSync(`${resolve(dir)}-`);
	try {
		const tar = join(staging, "tree.tar");
		// Older commits import the cache's shared modules, newer ones the protocol package: archive whichever `ref` holds.
		const held = await run(root, "git", "ls-tree", "--name-only", ref, "packages/cache/src", "packages/protocol");
		if (held.status !== 0) throw failed(`git ls-tree ${ref}`, held);
		const lines = held.output.split("\n");
		const paths = ["packages/core", WORKER_PATH];
		if (lines.includes("packages/cache/src")) paths.push("packages/cache/src");
		const protocol = lines.includes("packages/protocol");
		if (protocol) paths.push("packages/protocol");
		const archive = await run(root, "git", "archive", `--output=${tar}`, ref, ...paths);
		if (archive.status !== 0) throw failed(`git archive ${ref}`, archive);
		// Relative, since GNU tar reads a Windows drive's colon as a remote host.
		const unpacked = await run(staging, "tar", "-xf", basename(tar));
		if (unpacked.status !== 0) throw failed(`extracting ${ref}`, unpacked);
		rmSync(tar);
		// Use each archived commit's workspace sources, since shared types can alter a Durable Object's RPC surface.
		const modules = join(staging, "node_modules");
		const installed = resolve(root, "node_modules");
		mkdirSync(join(modules, "@kixel-ai"), { recursive: true });
		for (const name of readdirSync(installed))
			if (name !== "@kixel-ai") symlinkSync(join(installed, name), join(modules, name));
		symlinkSync("../../packages/core", join(modules, "@kixel-ai/quest-core"));
		if (protocol) symlinkSync("../../packages/protocol", join(modules, "@kixel-ai/quest-protocol"));
		const stagedWorker = join(staging, WORKER_PATH);
		for (const [path, module] of Object.entries(GENERATED)) {
			mkdirSync(dirname(join(stagedWorker, path)), { recursive: true });
			writeFileSync(join(stagedWorker, path), module);
		}
		const types = await run(stagedWorker, "node", wrangler(stagedWorker), "types", "--strict-vars=false");
		if (types.status !== 0) throw failed(`wrangler types for ${ref}`, types);
		writeFileSync(join(staging, ".extracted"), "");
		try {
			renameSync(staging, dir);
		} catch (error) {
			if (!existsSync(done)) throw error;
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return worker;
}

/**
 * Why deploying tree `now` over tree `old` would fail calls while objects run the other version; empty when it would
 * not. Each tree holds its sources, generated worker-configuration.d.ts, and node_modules; `work` is scratch space.
 */
export async function skew(work: string, old: string, now: string): Promise<string[]> {
	const [newCallsOld, oldCallsNew] = await Promise.all([
		typecheck(work, "new-calls-old", { callers: now, objects: old }, "own"),
		typecheck(work, "old-calls-new", { callers: old, objects: now }, "none"),
	]);
	return [
		...newCallsOld.map((line) => `new code calling an object still on the old version: ${line}`),
		...oldCallsNew.map((line) => `old code calling an object already on the new version: ${line}`),
	];
}
