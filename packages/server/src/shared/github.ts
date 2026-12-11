import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isQuest } from "@kixel-ai/quest-core/core";
import { array, link, object, string } from "@kixel-ai/quest-core/github/client";
import { gitAuthentication } from "@kixel-ai/quest-core/github/git-auth";
import { appJwt, appKey } from "../../../cache/src/shared/app-key";
import { identity } from "./repositories";

const run = promisify(execFile);

/** GitHub calls authenticated as the App or its installation, pinned to api.github.com. */
export async function github(id: number, pem: string) {
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("invalid GitHub App ID");
	const key = await appKey(pem);
	async function request(
		path: string,
		method: string,
		token: string,
		body?: object,
		redirect: "manual" | "error" = "error",
	) {
		const url = new URL(path, "https://api.github.com");
		if (url.origin !== "https://api.github.com") throw new Error("invalid GitHub API origin");
		return fetch(url, {
			method,
			body: body ? JSON.stringify(body) : undefined,
			redirect,
			signal: AbortSignal.timeout(30_000),
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "quest-server",
				"X-GitHub-Api-Version": "2022-11-28",
				...(body && { "Content-Type": "application/json" }),
			},
		});
	}
	const app = async (path: string, method: string, body?: object) =>
		request(path, method, await appJwt(id, key, Date.now()), body);
	const credentials = new Map<number, { value: string; expires: number }>();
	/** An installation token, cached until a minute before it expires unless `fresh`. */
	async function token(installation: number, fresh = false) {
		if (!Number.isSafeInteger(installation) || installation < 1) throw new Error("invalid installation ID");
		const cached = credentials.get(installation);
		if (!fresh && cached && cached.expires > Date.now() + 60_000) return cached.value;
		const response = await app(`/app/installations/${installation}/access_tokens`, "POST", {
			// Checks read lets claim reads verify a landing receipt by its watcher App's queue check runs.
			permissions: { contents: "read", pull_requests: "read", checks: "read" },
		});
		if (!response.ok) throw new Error(`installation token: HTTP ${response.status}`);
		const minted = object(await response.json());
		const value = string(minted.token);
		credentials.set(installation, { value, expires: Date.parse(string(minted.expires_at)) });
		return value;
	}
	async function get(path: string, credential: string) {
		const response = await request(path, "GET", credential);
		if (!response.ok) throw new Error(`GitHub GET ${path}: HTTP ${response.status}`);
		return object(await response.json());
	}
	/**
	 * Every page of a list, each with when its response returned (epoch ms), read from `key` of an object page when
	 * GitHub wraps it in one.
	 */
	async function pages(path: string, credential: string, key?: string) {
		const read = [];
		let next: string | undefined = path;
		while (next) {
			const response = await request(next, "GET", credential);
			if (!response.ok) throw new Error(`GitHub GET ${path}: HTTP ${response.status}`);
			const page: unknown = await response.json();
			read.push({ at: Date.now(), rows: array(key === undefined ? page : object(page)[key]) });
			next = link(response, "next");
		}
		return read;
	}
	/** Every row of a list. */
	async function list(path: string, credential: string) {
		return (await pages(path, credential)).flatMap((page) => page.rows);
	}
	/** The tip of `branch` in the repository with ID `repository`, by ID so a name another repository took never answers. */
	async function tip(repository: number, branch: string, installation: number) {
		const response = await request(
			`/repositories/${repository}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
			"GET",
			await token(installation),
		);
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`read ref: HTTP ${response.status}`);
		return string(object(object(await response.json()).object).sha);
	}
	/** PR `number` of the repository with ID `repository`, by ID like {@link tip}, or null when the readable repository has none. */
	async function pull(repository: number, number: number, installation: number) {
		const credential = await token(installation);
		const response = await request(`/repositories/${repository}/pulls/${number}`, "GET", credential);
		if (response.status === 404) {
			await response.body?.cancel();
			// GitHub answers 404 for a repository the installation lost too; only a readable one proves the PR missing.
			await get(`/repositories/${repository}`, credential);
			return null;
		}
		if (!response.ok) throw new Error(`read PR: HTTP ${response.status}`);
		return object(await response.json());
	}
	/**
	 * The ID of the repository GitHub serves `name` as to an installation, or null where it serves none. GitHub answers a
	 * moved repository's former name with a redirect to `/repositories/<id>`, which names the ID without following it.
	 * A token reads only the repositories its installation held when it was minted, so this mints its own: a cached
	 * one would answer 404 for a private repository transferred in since.
	 */
	async function resolve(name: string, installation: number) {
		const response = await request(`/repos/${name}`, "GET", await token(installation, true), undefined, "manual");
		if (response.status === 404) return null;
		if (response.status === 301) {
			await response.body?.cancel();
			const location = response.headers.get("location") ?? "";
			const moved = /^https:\/\/api\.github\.com\/repositories\/([1-9]\d*)$/.exec(location);
			if (!moved) throw new Error(`GitHub GET /repos/${name}: unexpected redirect`);
			return Number(moved[1]);
		}
		if (!response.ok) throw new Error(`GitHub GET /repos/${name}: HTTP ${response.status}`);
		return identity(await response.json()).id;
	}
	const listing = {
		installations: async () => list("/app/installations?per_page=100", await appJwt(id, key, Date.now())),
		// A token lists only the repositories its installation held when it was minted, so one created in or transferred
		// into an installation on all repositories since needs a new one.
		repositories: async (installation: number) =>
			pages("/installation/repositories?per_page=100", await token(installation, true), "repositories"),
	};
	return { app, token, get, list, tip, pull, resolve, listing };
}

/** Read regular Markdown files in a shallow sparse checkout of the pushed SHA. */
export async function fetchTree(repository: string, sha: string, token: string) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(sha))
		throw new Error("invalid repository or SHA");
	const cwd = await mkdtemp(join(tmpdir(), "quest-tree-"));
	const remote = `https://github.com/${repository}.git`;
	const env = {
		PATH: process.env.PATH,
		HOME: cwd,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		...gitAuthentication(token),
	};
	const git = (...args: string[]) => run("git", args, { cwd, env });
	try {
		await git("init", "-q");
		await git("remote", "add", "origin", remote);
		await git("config", "remote.origin.promisor", "true");
		await git("config", "remote.origin.partialclonefilter", "blob:none");
		await git("sparse-checkout", "set", "--no-cone", "/quest/");
		await git("fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "origin", sha);
		await git("checkout", "--detach", "-q", sha);
		const files = new Map<string, string>();
		async function walk(dir: string) {
			for (const entry of await readdir(join(cwd, dir), { withFileTypes: true })) {
				const path = dir ? dir + "/" + entry.name : entry.name;
				if (!dir && path !== "quest") continue;
				if (entry.isDirectory()) await walk(path);
				else if (entry.isFile() && isQuest(path)) files.set(path, await readFile(join(cwd, path), "utf8"));
			}
		}
		await walk("");
		return files;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
