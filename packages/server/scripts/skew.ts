// Rolling-deploy wire compatibility between two trees: the CLI and the cache Worker roll out to hosts on their own
// schedule while the server deploys separately, so each tree's senders must post what the other tree's server parses.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Directions } from "./baselines";

/** The directories holding a tree's endpoints and their canonical payloads, one module per kind of post in each. */
export const ENDPOINTS_DIR = "packages/server/src/endpoints/";
export const PAYLOADS_DIR = "packages/server/test/wire/";

/** The payload directory's module that holds no payloads, only the receipt time they are dated against. */
const SHARED = "shared";

/** The modules holding every parser and every payload in a tree from before those directories. */
export const LEGACY_PARSERS = "packages/server/src/wire.ts";
export const LEGACY_PAYLOADS = "packages/server/test/wire.ts";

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
function assemble(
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
export function skew(base: Wire, head: Wire, directions: Directions = { newSender: true, newServer: true }): string[] {
	return [
		...(directions.newSender ? refusals(head, base, "the new sender", "the old server") : []),
		...(directions.newServer ? refusals(base, head, "the old sender", "the new server") : []),
	];
}

/** A tree lacking a wire module, as when a change moves or deletes one: never a reason to skip the comparison. */
export class MissingWireError extends Error {}

/**
 * The kinds of post a tree holding `files`, paths from its root, has modules for, or null for a tree from before the
 * directories. Throws `MissingWireError`, naming the tree `where`, when either side of the contract lacks a module.
 */
function kinds(files: string[], where: string): string[] | null {
	const modules = (dir: string) =>
		files.filter((path) => path.startsWith(dir) && /^[^/]+\.ts$/.test(path.slice(dir.length)));
	const names = (dir: string) => modules(dir).map((path) => path.slice(dir.length, -".ts".length));
	const endpoints = names(ENDPOINTS_DIR);
	const payloads = names(PAYLOADS_DIR).filter((name) => name !== SHARED && name !== "http");
	const legacy = [LEGACY_PARSERS, LEGACY_PAYLOADS].filter((path) => !files.includes(path));
	let missing: string[];
	if (endpoints.length > 0 && payloads.length > 0)
		missing = [
			...payloads.filter((kind) => !endpoints.includes(kind)).map((kind) => `${ENDPOINTS_DIR}${kind}.ts`),
			...endpoints.filter((kind) => !payloads.includes(kind)).map((kind) => `${PAYLOADS_DIR}${kind}.ts`),
			...[`${PAYLOADS_DIR}${SHARED}.ts`].filter((path) => !files.includes(path)),
		];
	else if (endpoints.length > 0) missing = [PAYLOADS_DIR];
	else if (payloads.length > 0) missing = [ENDPOINTS_DIR];
	else if (legacy.length === 0) return null;
	else missing = legacy.length === 1 ? legacy : [ENDPOINTS_DIR, PAYLOADS_DIR];
	if (missing.length > 0)
		throw new MissingWireError(
			`${where} lacks the wire module${missing.length > 1 ? "s" : ""} ${missing.join(" and ")}`,
		);
	return endpoints.sort();
}

/** Load the wire modules under `root`, a checkout or an extracted tree. */
export async function load(root: string): Promise<Wire> {
	const module = async <T>(path: string): Promise<T> => import(pathToFileURL(join(root, path)).href);
	const files = [
		...[ENDPOINTS_DIR, PAYLOADS_DIR].flatMap((dir) =>
			existsSync(join(root, dir)) ? readdirSync(join(root, dir)).map((name) => dir + name) : [],
		),
		...[LEGACY_PARSERS, LEGACY_PAYLOADS].filter((path) => existsSync(join(root, path))),
	];
	const found = kinds(files, root);
	if (found === null) {
		const [server, sender] = await Promise.all([
			module<{ PARSERS: Record<string, Parse>; PATHS: Record<string, string> }>(LEGACY_PARSERS),
			module<{ PAYLOADS: Record<string, unknown[]>; NOW: number }>(LEGACY_PAYLOADS),
		]);
		return assemble(server.PARSERS, server.PATHS, sender.PAYLOADS, sender.NOW);
	}
	const { NOW } = await module<{ NOW: number }>(`${PAYLOADS_DIR}${SHARED}.ts`);
	const sides = await Promise.all(
		found.map(async (kind) => {
			const endpoint = `${ENDPOINTS_DIR}${kind}.ts`;
			const canonical = `${PAYLOADS_DIR}${kind}.ts`;
			const [{ path, parse }, { payloads }] = await Promise.all([
				module<{ path?: string; parse?: Parse }>(endpoint),
				module<{ payloads?: unknown[] }>(canonical),
			]);
			// A module without its side would otherwise drop the endpoint out of the comparison.
			if (typeof path !== "string" || typeof parse !== "function")
				throw new Error(`${endpoint} does not export a path and parse`);
			if (!Array.isArray(payloads)) throw new Error(`${canonical} does not export payloads`);
			return { kind, path, parse, payloads };
		}),
	);
	const table = <T>(pick: (side: (typeof sides)[number]) => T) =>
		Object.fromEntries(sides.map((side) => [side.kind, pick(side)]));
	return assemble(
		table(({ parse }) => parse),
		table(({ path }) => path),
		table(({ payloads }) => payloads),
		NOW,
	);
}

/**
 * The workspaces a revision's wire modules import, each extracted from that revision so a comparison never resolves the
 * checkout's own. A revision from before the protocol package lacks it and links none, which its
 * modules never import.
 */
const WORKSPACES = [
	["packages/core", "@kixel-ai/quest-core"],
	["packages/protocol", "@kixel-ai/quest-protocol"],
	["packages/github", "@kixel-ai/quest-github"],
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
 * Extract commit `sha`'s `WORKSPACES` and wire modules, with the server sources its endpoints import, into a new
 * directory under `parent`, resolving each workspace it has by name to its own copy, and every other package from `root`'s node_modules, which encloses `parent`, or from an install of its own when its `bun.lock`
 * differs from `root`'s, so a change may drop or bump a package the commit imports. Returns the tree and how to remove
 * it. Throws `MissingWireError` when the commit lacks a wire module.
 */
export function extract(root: string, sha: string, parent: string): { dir: string; remove(): void } {
	mkdirSync(parent, { recursive: true });
	const dir = mkdtempSync(join(parent, `${sha.slice(0, 12)}-`));
	const remove = () => rmSync(dir, { recursive: true, force: true });
	try {
		const files = git(root, "ls-tree", "-r", "--name-only", sha).split("\n");
		const split = kinds(files, `commit ${sha.slice(0, 12)}`) !== null;
		const wire = split ? ["packages/server/src", PAYLOADS_DIR] : [LEGACY_PARSERS, LEGACY_PAYLOADS];
		const tar = join(dir, "tree.tar");
		const own = WORKSPACES.filter(([path]) => files.some((file) => file.startsWith(`${path}/`)));
		const relocked =
			files.includes("bun.lock") &&
			git(root, "show", `${sha}:bun.lock`) !== readFileSync(join(root, "bun.lock"), "utf8");
		// A frozen install reads every workspace's manifest.
		const manifests = relocked ? files.filter((path) => /^(.*\/)?package\.json$|^bun\.lock$/.test(path)) : [];
		// main.ts loads dashboard assets when its HTTP dispatcher is imported, and prices.ts the catalog when asked for it.
		const assets = ["packages/server/dashboards/", "packages/server/assets/", "design/theme/logo.svg"].filter((path) =>
			files.some((file) => file.startsWith(path)),
		);
		const paths = [...own.map(([path]) => path), ...wire, ...assets, ...manifests];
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
