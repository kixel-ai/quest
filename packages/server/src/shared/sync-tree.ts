import { mergedPull } from "@kixel-ai/quest-github/claims";
import { GitHubReader, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { DATABASE } from "../migrate";
import { type Connection, exec, insert, rows } from "./clickhouse";
import { type GitHub, github } from "./github";
import { seedIssues } from "./issues";
import { releaseEvent, writePins } from "./releases";
import { type Identity, id, identity, observation } from "./repositories";
import { removeScratch } from "./scratch";
import { writeTree } from "./tree";
import { pullRow } from "./webhook";

/** Reads a commit's quest documents and lockfile, as {@link GitHub.fetchTree} does. */
type ReadTree = GitHub["fetchTree"];

/** Snapshot a pushed SHA, preserving the first delivery unless a seed refreshes the tree. */
export async function snapshot(
	db: Connection,
	repository: Identity,
	sha: string,
	at: string,
	credential: string,
	{ read, force = false }: { read: ReadTree; force?: boolean },
) {
	const stored = (
		await rows<{ tree: number; pins: number }>(
			db,
			`WITH parseDateTime64BestEffort({at:String},3,'UTC') AS pushed
		SELECT EXISTS(SELECT 1 FROM quest_trees
			WHERE repository_id={id:UInt64} AND commit={sha:String} AND pushed_at>=pushed) AS tree,
			EXISTS(SELECT 1 FROM repo_pin_snapshots
			WHERE repository_id={id:UInt64} AND commit_sha={sha:String} AND pushed_at>=pushed) AS pins`,
			{ param_id: String(repository.id), param_sha: sha, param_at: at },
		)
	)[0]!;
	const refresh = force || !stored.tree;
	if (!refresh && stored.pins) return;
	const files = await read(repository, sha, credential);
	// The tree goes first, so a malformed lockfile never costs it.
	if (refresh) await writeClaimedTree(db, repository, sha, at, files);
	if (!stored.pins) await writePins(db, repository, sha, at, files.get("flake.lock"));
}

async function writeClaimedTree(
	db: Connection,
	repository: Identity,
	sha: string,
	at: string,
	files: ReadonlyMap<string, string>,
) {
	const result = await exec(
		db,
		"SELECT quest, claim_url FROM v_claims WHERE repository_id={id:UInt64} FORMAT JSONEachRow",
		{ param_id: String(repository.id) },
	);
	const claims = new Map<string, string | null>();
	for (const line of result.trim().split("\n").filter(Boolean)) {
		const row = JSON.parse(line) as { quest: string; claim_url: string | null };
		claims.set(row.quest, row.claim_url);
	}
	await writeTree(db, repository, sha, at, files, claims);
}

/**
 * Seed the default branch, latest release, open issues and PRs and upstream quest refs of the repository with ID
 * `repository`. The issue listing is written last, so its `issue_seeds` row marks a complete seed and a failure leaves
 * the repository to retry.
 */
export async function syncTree(
	db: Connection,
	gh: GitHub,
	repository: number,
	installation: number,
	read: ReadTree = gh.fetchTree,
) {
	// A cached token reads only the repositories the installation held when it was minted.
	const token = await gh.token(installation, true);
	// Every read goes by the ID, so rows carrying it never take another repository's under a name it took since.
	const path = `/repositories/${repository}`;
	const meta = await gh.get(path, token);
	const self = identity(meta);
	// The rows carry the ID, so the name evidence goes with them; sessions resolve their names through it.
	await insert(db, "repository_names", [observation(self, new Date().toISOString(), "sync-tree")]);
	// An empty repository can have issues. GitHub reports size in KiB, so confirm there are no branches.
	if (meta.size !== 0 || (await gh.list(`${path}/branches?per_page=100`, token)).length)
		await syncCode(db, gh, self, meta, installation, token, read);
	// Deliveries from `began` on win over the listing, so date it before the listing is read.
	const began = new Date().toISOString();
	await seedIssues(db, self.id, began, await gh.openIssues(self.id, installation));
}

/** Seed everything {@link syncTree} does that needs a branch. */
async function syncCode(
	db: Connection,
	gh: GitHub,
	self: Identity,
	meta: ObjectValue,
	installation: number,
	token: string,
	read: ReadTree,
) {
	const path = `/repositories/${self.id}`;
	const latest = await gh.latestRelease(self.id, token);
	if (latest) await releaseEvent(db, self, "published", latest, (tag) => gh.tagCommit(self.id, tag, installation));
	const trunk = string(meta.default_branch);
	const branch = trunk.split("/").map(encodeURIComponent).join("/");
	const tip = await gh.get(`${path}/git/ref/heads/${branch}`, token);
	const sha = string(object(tip.object).sha);
	const open = await gh.list(`${path}/pulls?state=open&per_page=100`, token);
	const queued = await gh.queued(open, token);
	const pulls = open.map((p) => pullRow(self.name, self.id, p, queued.has(id(p.number))));
	if (pulls.length) await insert(db, "pulls", pulls);
	const refs = await gh.list(`${path}/git/matching-refs/heads/quest/?per_page=100`, token);
	// A branch left behind by a PR that merged or the queue landed on the default branch holds no claim; the seed has no
	// such PRs to say so. Like `held()` and `v_claims`, a merge into another base, such as a release, frees nothing.
	const reader = new GitHubReader({
		fetch,
		now: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		readToken: await gh.claimToken(installation),
		warn: console.warn,
		quota: "fail",
	});
	const [owner, repo] = self.name.split("/") as [string, string];
	const branches = [];
	for (const r of refs) {
		const head_ref = string(r.ref).slice("refs/heads/".length);
		const head_sha = string(object(r.object).sha);
		if ((await mergedPull(reader, { owner, repo }, { owner, repo }, head_ref, head_sha, trunk)) !== null) continue;
		branches.push({
			repository: self.name,
			repository_id: self.id,
			head_ref,
			head_sha,
			deleted: false,
			version: 0,
			delivery: "seed",
		});
	}
	if (branches.length) await insert(db, "claim_branches", branches);
	await snapshot(db, self, sha, string(meta.pushed_at), token, { read, force: true });
}

async function main(name: string) {
	const repository = name.toLowerCase();
	if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repository)) throw new Error("expected owner/repo");
	const db = {
		url: process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123",
		user: process.env.CLICKHOUSE_USER || "default",
		password: process.env.CLICKHOUSE_PASSWORD ?? "",
		database: DATABASE,
	};
	const gh = await github(Number(process.env.GITHUB_APP_ID), process.env.GITHUB_APP_PRIVATE_KEY ?? "");
	const response = await gh.app(`/repos/${repository}/installation`, "GET");
	if (!response.ok) throw new Error(`repository installation: HTTP ${response.status}`);
	const installation = id(object(await response.json()).id);
	const resolved = await gh.resolve(repository, installation);
	if (resolved === null) throw new Error(`${repository} is not readable by its installation`);
	try {
		await syncTree(db, gh, resolved, installation);
	} finally {
		await removeScratch();
	}
}

if (import.meta.main) {
	const [repository] = process.argv.slice(2);
	if (process.argv.length !== 3 || repository === undefined || repository === "--help" || repository.startsWith("-")) {
		console.error("Usage: kixel-quest-sync-tree <owner/repo>");
		process.exitCode = 1;
	} else await main(repository);
}
