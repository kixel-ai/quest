// Rolling-deploy wire compatibility between two trees: the CLI and the cache Worker roll out to hosts on their own
// schedule while the server deploys separately, so each tree's senders must post what the other tree's server parses.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The module holding a tree's parser table, and the one holding its canonical payloads. */
export const PARSERS_PATH = "packages/server/src/wire.ts";
export const PAYLOADS_PATH = "packages/server/test/wire.ts";

/** An endpoint's body parser; `now` is the receipt time, epoch ms. */
export type Parse = (body: unknown, now: number) => unknown;

/** One tree's side of the contract, by the path each endpoint is served at and posted to. */
export interface Wire {
	routes: Record<string, Parse>;
	payloads: Record<string, unknown[]>;
	/** The receipt time its payloads are dated against, epoch ms. */
	now: number;
}

/** A tree's wire, from its modules' endpoint-keyed tables. */
export function assemble(
	parsers: Record<string, Parse>,
	paths: Record<string, string>,
	payloads: Record<string, unknown[]>,
	now: number,
): Wire {
	const path = (endpoint: string) => {
		const found = paths[endpoint];
		if (found === undefined) throw new Error(`the wire modules name no path for ${endpoint}`);
		return found;
	};
	return {
		routes: Object.fromEntries(Object.entries(parsers).map(([endpoint, parse]) => [path(endpoint), parse])),
		payloads: Object.fromEntries(Object.entries(payloads).map(([endpoint, list]) => [path(endpoint), list])),
		now,
	};
}

/** Each of `sender`'s payloads that `server`'s parsers refuse, or that post to a path it does not serve. */
function refusals(sender: Wire, server: Wire, from: string, to: string): string[] {
	const problems: string[] = [];
	for (const [path, payloads] of Object.entries(sender.payloads)) {
		// No sender posts to an `Unposted` endpoint yet, so a server without its route refuses nothing.
		if (payloads.length === 0) continue;
		const parse = server.routes[path];
		if (parse === undefined) {
			problems.push(`${from} posts to ${path}, which ${to} does not serve`);
			continue;
		}
		payloads.forEach((payload, i) => {
			try {
				// A post reaches the server as JSON, never as the sender's own objects.
				parse(JSON.parse(JSON.stringify(payload)), sender.now);
			} catch (error) {
				problems.push(
					`${to} refuses ${from}'s ${path} payload ${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});
	}
	return problems;
}

/**
 * Why deploying tree `head` over tree `base` would refuse posts while senders and the server run different versions;
 * empty when it would not.
 */
export function skew(base: Wire, head: Wire): string[] {
	return [
		...refusals(head, base, "the new sender", "the old server"),
		...refusals(base, head, "the old sender", "the new server"),
	];
}

/** A tree lacking a wire module, as when a change moves or deletes one: never a reason to skip the comparison. */
export class MissingWireError extends Error {}

function missingError(where: string, missing: string[]): MissingWireError {
	return new MissingWireError(
		`${where} lacks the wire module${missing.length > 1 ? "s" : ""} ${missing.join(" and ")}`,
	);
}

/** Load the wire modules under `root`, a checkout or an extracted tree. */
export async function load(root: string): Promise<Wire> {
	const missing = [PARSERS_PATH, PAYLOADS_PATH].filter((path) => !existsSync(join(root, path)));
	if (missing.length > 0) throw missingError(root, missing);
	const [server, sender] = await Promise.all([
		import(pathToFileURL(join(root, PARSERS_PATH)).href) as Promise<{
			PARSERS: Record<string, Parse>;
			PATHS: Record<string, string>;
		}>,
		import(pathToFileURL(join(root, PAYLOADS_PATH)).href) as Promise<{
			PAYLOADS: Record<string, unknown[]>;
			NOW: number;
		}>,
	]);
	return assemble(server.PARSERS, server.PATHS, sender.PAYLOADS, sender.NOW);
}

/**
 * The workspaces whose parsers a revision's wire modules import, each extracted from that revision so a comparison
 * never resolves the checkout's own. A revision from before the protocol package lacks it and links none, which its
 * modules never import.
 */
const WORKSPACES = [
	["packages/core", "@kixel-ai/quest-core"],
	["packages/protocol", "@kixel-ai/quest-protocol"],
] as const;

function git(root: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`git ${args[0]} exited ${result.status}: ${result.stderr.trim()}`);
	return result.stdout;
}

/** Install the packages `dir`'s own lock pins, from Bun's cache when it holds them all. */
function install(dir: string): void {
	const run = (...flags: string[]) => {
		const args = ["install", "--frozen-lockfile", "--ignore-scripts", ...flags];
		const result = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8" });
		if (result.error) throw result.error;
		return result;
	};
	if (run("--offline").status === 0) return;
	const online = run();
	if (online.status !== 0) throw new Error(`bun install exited ${online.status} in ${dir}: ${online.stderr.trim()}`);
}

/**
 * Extract commit `sha`'s core and protocol packages and wire modules into a new directory under `parent`, resolving
 * its own core and protocol (when it has one) as `@kixel-ai/quest-core` and `@kixel-ai/quest-protocol`, and every
 * other package from `root`'s node_modules, which encloses `parent`, or from an install of its own when its `bun.lock`
 * differs from `root`'s, so a change may drop or bump a package the commit imports. Returns the tree and how to remove
 * it. Throws `MissingWireError` when the commit lacks a wire module.
 */
export function extract(root: string, sha: string, parent: string): { dir: string; remove(): void } {
	mkdirSync(parent, { recursive: true });
	const dir = mkdtempSync(join(parent, `${sha.slice(0, 12)}-`));
	const remove = () => rmSync(dir, { recursive: true, force: true });
	try {
		const held = git(root, "ls-tree", "--name-only", sha, "--", PARSERS_PATH, PAYLOADS_PATH).split("\n");
		const missing = [PARSERS_PATH, PAYLOADS_PATH].filter((path) => !held.includes(path));
		if (missing.length > 0) throw missingError(`commit ${sha.slice(0, 12)}`, missing);
		const tar = join(dir, "tree.tar");
		const own = WORKSPACES.filter(([path]) => git(root, "ls-tree", "--name-only", sha, "--", path).trim() !== "");
		const files = git(root, "ls-tree", "-r", "--name-only", sha).split("\n");
		const relocked =
			files.includes("bun.lock") &&
			git(root, "show", `${sha}:bun.lock`) !== readFileSync(join(root, "bun.lock"), "utf8");
		// A frozen install reads every workspace's manifest.
		const manifests = relocked ? files.filter((path) => /^(.*\/)?package\.json$|^bun\.lock$/.test(path)) : [];
		const paths = [...own.map(([path]) => path), PARSERS_PATH, PAYLOADS_PATH, ...manifests];
		git(root, "archive", `--output=${tar}`, sha, "--", ...paths);
		// Relative, since GNU tar reads a drive-letter path such as `D:\…` as a remote `host:path`.
		const unpacked = spawnSync("tar", ["-xf", "tree.tar"], { cwd: dir, encoding: "utf8" });
		if (unpacked.error) throw unpacked.error;
		if (unpacked.status !== 0) throw new Error(`tar exited ${unpacked.status}: ${unpacked.stderr.trim()}`);
		rmSync(tar);
		if (relocked) install(dir);
		else {
			mkdirSync(join(dir, "node_modules/@kixel-ai"), { recursive: true });
			// A junction, which Windows creates without Developer Mode, needs an absolute target; elsewhere it is a symlink.
			for (const [path, name] of own) symlinkSync(join(dir, path), join(dir, "node_modules", name), "junction");
		}
	} catch (error) {
		remove();
		throw error;
	}
	return { dir, remove };
}
