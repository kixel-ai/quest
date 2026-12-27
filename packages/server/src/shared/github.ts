import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isQuest } from "@kixel-ai/quest-core/doc";
import { array, link, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
import { pool } from "./limits";
import { AllAppsExhaustedError, type PoolInstallation, type ReadTokenApp, readTokenPool } from "./read-token-pool";
import { id as githubId, type Identity, identity } from "./repositories";
import { scratch } from "./scratch";

const run = promisify(execFile);

/** What the server's installation tokens may do. */
const SCOPE = {
	permissions: { contents: "read", pull_requests: "read" },
} as const;

/** The largest file, and total, {@link GitHub.fetchTree} takes: far over any quest tree written by hand. */
const TREE_FILE_LIMIT = 1024 * 1024;
const TREE_LIMIT = 32 * 1024 * 1024;

/** The largest file git may write in a checkout, packs included: the blobs of {@link TREE_LIMIT} and as much for trees. */
const GIT_FILE_LIMIT = 2 * TREE_LIMIT;

/** How long one checkout's git commands may take together. */
const CHECKOUT_TIMEOUT = 2 * 60_000;

/** An authenticated review uploader and the admitted installation serving its repository. */
export interface PushCheck {
	installation: number;
	repository: number;
	sender: number;
	/** Lowercase `owner/repo` name so push checks can fail over across pooled read Apps. */
	repositoryName: string;
	/** Private reads must confirm current access even after a recent upload. */
	fresh?: boolean;
	now: number;
}

/** How long a repository's writer stays one without asking GitHub again, as the Worker's review grants did. */
const GRANT_TTL = 15 * 60_000;
/** How long a refusal stands: short, since a new writer's uploads are dropped until it ends. */
const DENIAL_TTL = 60_000;

/** The client {@link github} makes. */
export type GitHub = Awaited<ReturnType<typeof github>>;

/** Waits before each retry of a read GitHub answered 429 or 5xx, short enough for a caller awaiting the answer. */
const RETRY_DELAYS = [250, 1_000];

/** Only a failed request can try another App. A successful reply must stand up to identity and permission checks. */
class PushReadError extends Error {
	constructor(
		cause: unknown,
		readonly primaryReset: number | null,
	) {
		super("GitHub push check request failed", { cause });
	}
}

/** GitHub's core REST reset on this host's clock. A secondary limit never cools the whole installation. */
function primaryReset(app: PoolInstallation, response: Response): number | null {
	if (response.status !== 403 && response.status !== 429) return null;
	const headers = response.headers;
	if (headers.has("retry-after") || (headers.get("x-ratelimit-resource") ?? "core") !== "core") return null;
	const reset = headers.get("x-ratelimit-reset");
	if (headers.get("x-ratelimit-remaining") !== "0" || !reset || !/^\d+$/.test(reset)) return null;
	// The broker must be able to serialize the timestamp as an ISO date.
	const at = new Date(Number(reset) * 1000 - app.client.clockOffset()).getTime();
	return Number.isFinite(at) ? at : null;
}

/** Share one run per key among the calls made while it is in flight. */
function flights<K, T>() {
	const running = new Map<K, Promise<T>>();
	return (key: K, work: () => Promise<T>): Promise<T> => {
		const joined = running.get(key);
		if (joined) return joined;
		const started = work().finally(() => running.delete(key));
		running.set(key, started);
		return started;
	};
}

/** GitHub calls authenticated as the App or its installation, pinned to api.github.com. */
export async function github(
	id: number,
	pem: string,
	sleep: (ms: number) => Promise<void> = Bun.sleep,
	options: { readApps?: readonly { id: number; pem: string }[] } = {},
) {
	const client = await githubApp({ id, pem, userAgent: "quest-server" });
	const extraReadApps: ReadTokenApp[] = await Promise.all(
		(options.readApps ?? []).map(async (extra) => ({
			id: extra.id,
			client: await githubApp({ id: extra.id, pem: extra.pem, userAgent: "quest-server" }),
		})),
	);
	const { readToken, installations: poolInstallations } = readTokenPool([
		{ id, client, primary: true },
		...extraReadApps,
	]);
	const request = (path: string, method: string, token: string, body?: object) =>
		client.request(path, token, { method, body });
	/** Send a request as the App itself, retrying a GET as {@link read} does. */
	const app = async (path: string, method: string) => {
		const credential = await client.jwt();
		return method === "GET" ? read(path, credential) : request(path, method, credential);
	};
	const cached = flights<number, string>();
	const refreshed = flights<number, string>();
	/**
	 * An installation token, cached until shortly before it expires unless `fresh`. A fresh one must postdate its call, so
	 * it never joins a mint already in flight.
	 */
	const token = (installation: number, fresh = false) =>
		fresh ? client.token(installation, SCOPE, true) : cached(installation, () => client.token(installation, SCOPE));
	async function readWithApp(app: PoolInstallation, path: string): Promise<Response> {
		const credential =
			app.appId === id ? await token(app.installationId) : await app.client.token(app.installationId, SCOPE);
		const response = await readOn(app.client, path, credential);
		if (response.status !== 401) return response;
		await response.body?.cancel();
		const freshToken =
			app.appId === id
				? await refreshed(app.installationId, () => token(app.installationId, true))
				: await app.client.token(app.installationId, SCOPE, true);
		return readOn(app.client, path, freshToken);
	}
	async function readOn(appClient: typeof client, path: string, credential: string, query?: object) {
		for (const delay of RETRY_DELAYS) {
			const response = await appClient.request(path, credential, { method: query ? "POST" : "GET", body: query });
			if (response.status !== 429 && response.status < 500) return response;
			if (response.status === 429 && response.headers.get("x-ratelimit-remaining") === "0") return response;
			const wait = response.headers.get("retry-after");
			if (wait !== null && !(Number(wait) * 1_000 <= delay)) return response;
			await response.body?.cancel();
			await sleep(delay);
		}
		return appClient.request(path, credential, { method: query ? "POST" : "GET", body: query });
	}
	/** Send a read, retrying a transient failure unless GitHub asks for a longer wait. */
	const read = (path: string, credential: string, query?: object) => readOn(client, path, credential, query);
	/** {@link read} with the installation's cached token, replacing it once if GitHub no longer takes it. */
	async function readAs(installation: number, path: string) {
		const credential = await token(installation);
		const response = await read(path, credential);
		if (response.status !== 401) return response;
		await response.body?.cancel();
		// Another read may have replaced it already.
		const current = await token(installation);
		return read(
			path,
			current === credential ? await refreshed(installation, () => token(installation, true)) : current,
		);
	}
	async function body(path: string, response: Response) {
		if (!response.ok) throw new Error(`GitHub GET ${path}: HTTP ${response.status}`);
		return object(await response.json());
	}
	const get = async (path: string, credential: string) => body(path, await read(path, credential));
	const getAs = async (installation: number, path: string) => body(path, await readAs(installation, path));
	// Every upload checks its sender, so answers are cached and concurrent checks share one lookup.
	// Keys come from admitted installations and configured token holders, never posted names.
	const pushes = new Map<string, { check: PushCheck; answer: Promise<boolean>; allowed?: boolean }>();
	const logins = flights<string, string>();
	/** Fresh checks always start a lookup. Only the latest lookup remains reachable after a refresh or revocation. */
	async function canPush(check: PushCheck): Promise<boolean> {
		const { installation, repository, sender, now, fresh } = check;
		const key = `${installation}:${repository}:${sender}`;
		const known = pushes.get(key);
		if (
			!fresh &&
			known &&
			(known.allowed === undefined ||
				(known.check.now <= now && known.check.now > now - (known.allowed ? GRANT_TTL : DENIAL_TTL)))
		)
			return known.answer;
		const entry = { check, answer: pushAccess(check) };
		pushes.set(key, entry);
		try {
			const allowed = await entry.answer;
			if (pushes.get(key) === entry) pushes.set(key, { ...entry, allowed });
			return allowed;
		} catch (error) {
			if (pushes.get(key) === entry) pushes.delete(key);
			throw error;
		}
	}
	/** Evict both settled and in-flight answers, including denials after a grant. */
	function invalidateGrants(scope: { repository: number } | { installation: number }, member?: number) {
		for (const [key, { check }] of pushes) {
			if (member !== undefined && check.sender !== member) continue;
			if ("repository" in scope ? check.repository === scope.repository : check.installation === scope.installation)
				pushes.delete(key);
		}
	}
	async function pushRead(app: PoolInstallation, path: string) {
		let reset: number | null = null;
		let data: unknown;
		try {
			const response = await readWithApp(app, path);
			if (!response.ok) {
				reset = primaryReset(app, response);
				await response.body?.cancel();
				throw new Error(`GitHub GET ${path}: HTTP ${response.status}`);
			}
			data = await response.json();
		} catch (cause) {
			throw new PushReadError(cause, reset);
		}
		return object(data);
	}
	async function loginWith(app: PoolInstallation, sender: number) {
		const account = await pushRead(app, `/user/${githubId(sender)}`);
		if (account.id !== sender || !account.login) throw new Error("GitHub did not confirm the uploader's ID");
		return encodeURIComponent(string(account.login));
	}
	async function pushAccess({ installation, repository, repositoryName, sender, fresh, now }: PushCheck) {
		const pool = await poolInstallations(installation, repositoryName, now);
		let lastError: unknown;
		let earliestReset = pool.earliestReset;
		for (const candidate of pool.candidates) {
			try {
				// A login can change hands. Resolve the configured ID, then check it again on the grant.
				const named = await (fresh
					? loginWith(candidate, sender)
					: logins(`${candidate.appId}:${candidate.installationId}:${sender}`, () => loginWith(candidate, sender)));
				const path = `/repositories/${repository}/collaborators/${named}/permission`;
				const { permission, user } = await pushRead(candidate, path);
				if (user != null && object(user).id !== sender) throw new Error("GitHub returned another collaborator");
				if (permission === "none" || permission === "read" || permission === "triage") return false;
				if (user == null || (permission !== "write" && permission !== "maintain" && permission !== "admin"))
					throw new Error("GitHub did not confirm a repository permission");
				return true;
			} catch (error) {
				if (!(error instanceof PushReadError)) throw error;
				if (error.primaryReset === null) {
					lastError = error.cause;
					console.error(
						`GitHub read App ${candidate.appId}: push check for repository ${repository} failed`,
						lastError,
					);
				} else {
					earliestReset = Math.min(earliestReset, candidate.markExhausted(error.primaryReset));
				}
			}
		}
		if (lastError !== undefined) throw lastError;
		if (pool.unresolved) throw new Error(`GitHub App installation lookup for repository ${repository} failed`);
		if (earliestReset < Infinity) throw new AllAppsExhaustedError(earliestReset);
		throw new Error(`no GitHub App installation covers repository ${repository}`);
	}
	/**
	 * Every page of a list, each with when its response returned (epoch ms), read from `key` of an object page when
	 * GitHub wraps it in one.
	 */
	async function pages(path: string, credential: string, key?: string) {
		const found = [];
		let next: string | undefined = path;
		while (next) {
			const response = await read(next, credential);
			if (!response.ok) throw new Error(`GitHub GET ${path}: HTTP ${response.status}`);
			const page: unknown = await response.json();
			found.push({ at: Date.now(), rows: array(key === undefined ? page : object(page)[key]) });
			next = link(response, "next");
		}
		return found;
	}
	// The REST listing omits native membership. Seed the exact candidates by immutable node ID.
	async function queued(pulls: ObjectValue[], credential: string) {
		const members = new Set<number>();
		const eligible = pulls.filter((p) => p.state === "open" && !p.draft);
		for (let i = 0; i < eligible.length; i += 100) {
			const batch = eligible.slice(i, i + 100);
			const response = await read("/graphql", credential, {
				query:
					"query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{number headRefOid baseRefName mergeQueueEntry{id}}}}",
				variables: { ids: batch.map((p) => string(p.node_id)) },
			});
			if (!response.ok) throw new Error(`GitHub queue lookup: HTTP ${response.status}`);
			const body = object(await response.json());
			if (body.errors) throw new Error("GitHub queue lookup failed");
			const nodes = array(object(body.data).nodes);
			for (const [index, pull] of batch.entries()) {
				const node = nodes[index];
				if (!node || node.number !== pull.number || node.mergeQueueEntry === undefined)
					throw new Error("incomplete GitHub queue lookup");
				if (
					node.mergeQueueEntry !== null &&
					node.headRefOid === object(pull.head).sha &&
					node.baseRefName === object(pull.base).ref
				)
					members.add(githubId(node.number));
			}
		}
		return members;
	}
	/** Every row of a list. */
	async function list(path: string, credential: string) {
		return (await pages(path, credential)).flatMap((page) => page.rows);
	}
	/** The tip of `branch` in the repository with ID `repository`, by ID so a name another repository took never answers. */
	async function tip(repository: number, branch: string, installation: number) {
		const response = await readAs(
			installation,
			`/repositories/${repository}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
		);
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`read ref: HTTP ${response.status}`);
		return string(object(object(await response.json()).object).sha);
	}
	/** PR `number` of the repository with ID `repository`, by ID like {@link tip}, or null when the readable repository has none. */
	async function pull(repository: number, number: number, installation: number) {
		const response = await readAs(installation, `/repositories/${repository}/pulls/${number}`);
		if (response.status === 404) {
			await response.body?.cancel();
			// GitHub answers 404 for a repository the installation lost too; only a readable one proves the PR missing.
			await getAs(installation, `/repositories/${repository}`);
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
		const response = await read(`/repos/${name}`, await token(installation, true));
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
		installations: async () => list("/app/installations?per_page=100", await client.jwt()),
		// A token lists only the repositories its installation held when it was minted, so one created in or transferred
		// into an installation on all repositories since needs a new one.
		repositories: async (installation: number) =>
			pages("/installation/repositories?per_page=100", await token(installation, true), "repositories"),
	};
	// Only syncTree reads claims, for the CLI and newly admitted repositories, verifying a landing receipt by its watcher App's queue check runs. GitHub lists a
	// commit's checks and statuses together, and refuses the whole list when it holds a kind the token cannot read.
	// Like `resolve`, this and the two reads below mint their own token, since a cached one may predate the repository.
	const claimToken = (installation: number) =>
		client.token(installation, { permissions: { ...SCOPE.permissions, checks: "read", statuses: "read" } }, true);
	// Only syncTree needs to read issues. Keep webhook and listing tokens independent.
	const openIssues = async (repository: number, installation: number) =>
		list(
			`/repositories/${repository}/issues?state=open&per_page=100`,
			await client.token(installation, { permissions: { issues: "read" } }, true),
		);
	async function tagCommit(repository: number, tag: string, installation: number) {
		const commit = await get(
			`/repositories/${repository}/commits/${encodeURIComponent(`refs/tags/${tag}`)}`,
			await token(installation, true),
		);
		return string(commit.sha);
	}
	async function latestRelease(repository: number, credential: string) {
		const response = await read(`/repositories/${repository}/releases/latest`, credential);
		if (response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		if (!response.ok) throw new Error(`latest release: HTTP ${response.status}`);
		return object(await response.json());
	}
	/** A tree's entries, listed without its blobs. GitHub cuts a listing off at 100,000 entries or 7 MB. */
	async function entries(repository: Identity, tree: string, credential: string, query = "") {
		const found = await get(`/repositories/${repository.id}/git/trees/${tree}${query}`, credential);
		if (found.truncated !== false) throw new Error(`${repository.name} has too large a tree at ${tree}`);
		return array(found.tree);
	}
	const checkouts = pool(4);
	/**
	 * Read the root lockfile and regular quest documents of a commit, refusing it before any of it is fetched when one
	 * exceeds {@link TREE_FILE_LIMIT}, or the lockfile and all of `quest/` exceed {@link TREE_LIMIT}.
	 */
	const fetchTree = (repository: Identity, sha: string, credential: string) =>
		checkouts(async () => {
			if (!/^[\w.-]+\/[\w.-]+$/.test(repository.name) || !/^[a-f0-9]{40}$/.test(sha))
				throw new Error("invalid repository or SHA");
			const root = await entries(repository, sha, credential);
			const wanted = root.filter((entry) => entry.path === "flake.lock" && entry.type === "blob");
			const quest = root.find((entry) => entry.path === "quest" && entry.type === "tree");
			// Listed on its own, so the rest of a large repository never cuts it off.
			if (quest)
				for (const entry of await entries(repository, string(quest.sha), credential, "?recursive=1"))
					wanted.push({ ...entry, path: `quest/${string(entry.path)}` });
			let total = 0;
			for (const { type, size, path } of wanted) {
				if (type !== "blob") continue;
				if (typeof size !== "number") throw new Error("invalid GitHub response: expected a blob size");
				// Other files under quest/ are never read, so only the total bounds them.
				const read = path === "flake.lock" || isQuest(string(path));
				if (read && size > TREE_FILE_LIMIT) throw new Error(`${repository.name}@${sha}: ${path} is ${size} bytes`);
				total += size;
			}
			if (total > TREE_LIMIT) throw new Error(`${repository.name}@${sha}: the quest tree is ${total} bytes`);
			return wanted.length === 0 ? new Map<string, string>() : checkout(repository.name, sha, credential);
		});
	return {
		fetchTree,
		queued,
		canPush,
		invalidateGrants,
		tagCommit,
		latestRelease,
		app,
		token,
		get,
		list,
		tip,
		pull,
		resolve,
		listing,
		claimToken,
		readToken,
		openIssues,
	};
}

/** Read the root lockfile and regular quest documents in a shallow sparse checkout of the pushed SHA. */
async function checkout(repository: string, sha: string, token: string) {
	return scratch(async (cwd) => {
		const remote = `https://github.com/${repository}.git`;
		const env = {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			...gitAuthentication(token),
		};
		const signal = AbortSignal.timeout(CHECKOUT_TIMEOUT);
		// Git has no limit on what a fetch writes. POSIX counts `ulimit -f` in 512-byte blocks.
		const limited = `ulimit -f ${GIT_FILE_LIMIT / 512} && exec git "$@"`;
		const git = (...args: string[]) => run("/bin/sh", ["-c", limited, "git", ...args], { cwd, env, signal });
		await git("init", "-q");
		await git("remote", "add", "origin", remote);
		await git("config", "remote.origin.promisor", "true");
		await git("config", "remote.origin.partialclonefilter", "blob:none");
		// Keep every fetch in one pack, which the file limit then bounds.
		await git("config", "fetch.unpackLimit", "1");
		await git("sparse-checkout", "set", "--no-cone", "/quest/", "/flake.lock");
		await git("fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "origin", sha);
		await git("checkout", "--detach", "-q", sha);
		const files = new Map<string, string>();
		async function walk(dir: string) {
			for (const entry of await readdir(join(cwd, dir), { withFileTypes: true })) {
				const path = dir ? `${dir}/${entry.name}` : entry.name;
				if (!dir && path !== "quest" && path !== "flake.lock") continue;
				if (entry.isDirectory() && path !== "flake.lock") await walk(path);
				else if (entry.isFile() && (path === "flake.lock" || isQuest(path)))
					files.set(path, await readFile(join(cwd, path), "utf8"));
			}
		}
		await walk("");
		return files;
	});
}
