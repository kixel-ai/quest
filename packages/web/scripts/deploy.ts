// Deploys the checked-out commit to production without letting its Durable Object RPC skew with a version objects may
// still run, as scripts/rollout.ts decides; `just deploy` runs it.
//
// Each version is tagged with its commit. When the commit skews with one of the commits still live, this deploys the
// last commit before the first that does, waits until the older version leaves the live set, and repeats. A deploy
// that skews with nothing is a plain deploy. Reads versions and deployments (Workers Scripts Read) and Durable Object
// invocations by version (Account Analytics Read) with CLOUDFLARE_API_TOKEN.
//
// Older unknown live versions drain before the next upload. An unknown serving version needs an explicit
// version-to-commit mapping to the exact target whose compatibility was checked before the workflow ran.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { UNKEPT } from "../src/rederive";
import { commit, type Deployment, LISTED, live, next, settled, type Version } from "./rollout";
import { extract, skew, WORKER_PATH } from "./skew";
import { wrangler } from "./wrangler";

// An idle object on a version shows no invocations yet may wake later, and objects move to a new version over about five
// minutes, so a version stays live this long past its successor. It also needs a quiet window of analytics, which lag.
const HOLD = 60 * 60_000;
const QUIET = 15 * 60_000;
const POLL = 60_000;
// Below deploy.yml's timeout, so a rollout that cannot finish fails loud instead of being killed.
const DEADLINE = 3 * 60 * 60_000;
const ORIGIN = "https://kixel.quest";

function run(cwd: string, ...command: string[]): void {
	console.error(`$ ${command.join(" ")}`);
	const [bin = "", ...args] = command;
	const done = spawnSync(bin, args, { cwd, stdio: "inherit" });
	if (done.error) throw done.error;
	if (done.status !== 0) throw new Error(`${command.join(" ")} failed with ${done.status}`);
}

function git(...args: string[]): string {
	const done = spawnSync("git", args, { encoding: "utf8" });
	if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr.trim()}`);
	return done.stdout.trim();
}

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
function required(name: string, pattern: RegExp): string {
	const value = process.env[name];
	if (!value || !pattern.test(value)) throw new Error(`set ${name} to a valid production resource identifier`);
	return value;
}

const account = required("CLOUDFLARE_ACCOUNT_ID", /^[a-f0-9]{32}$/);
const database = required("CLOUDFLARE_D1_DATABASE_ID", /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const bucket = required("CLOUDFLARE_RAW_BUCKET", /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
const configPath = "wrangler.production.json";

type Config = {
	name: string;
	account_id?: string;
	d1_databases: { binding: string; database_id: string }[];
	r2_buckets: { binding: string; bucket_name: string }[];
};

function configAt(dir: string): Config {
	return Bun.JSONC.parse(readFileSync(resolve(dir, "wrangler.jsonc"), "utf8")) as Config;
}

function productionConfig(dir: string): void {
	const config = configAt(dir);
	const db = config.d1_databases.find((d) => d.binding === "DB");
	const raw = config.r2_buckets.find((r) => r.binding === "RAW");
	if (!db || !raw) throw new Error("the production Wrangler config requires DB and RAW bindings");
	config.account_id = account;
	db.database_id = database;
	raw.bucket_name = bucket;
	const path = resolve(dir, configPath);
	writeFileSync(path, JSON.stringify(config));
}

const scriptName = configAt(WORKER_PATH).name;

/** A Cloudflare failure worth asking again: no answer, a rate limit, or a server error. */
class Transient extends Error {}

async function cloudflare<T>(path: string, init?: RequestInit): Promise<T> {
	let res: Response;
	let text: string;
	try {
		res = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
			...init,
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(30_000),
		});
		// The timeout also covers the body, so one that stalls after the headers is no answer too.
		text = await res.text();
	} catch (e) {
		throw new Transient(`Cloudflare ${path} did not answer: ${e}`);
	}
	if (res.status === 429 || res.status >= 500) throw new Transient(`Cloudflare ${path} answered ${res.status}`);
	const body = JSON.parse(text) as { success?: boolean; errors?: unknown[] | null; result?: T; data?: T };
	if (!res.ok || body.success === false || body.errors?.length) {
		throw new Error(`Cloudflare ${path} answered ${res.status}: ${JSON.stringify(body.errors)}`);
	}
	return (body.result ?? body.data) as T;
}

/**
 * The Worker's newest versions, a page of at most 100 at a time, until they settle each of `ids`' commit and whether
 * tagging began, or none are left.
 */
async function versions(ids: Set<string>): Promise<Version[]> {
	const all: Version[] = [];
	for (let page = 1; ; page++) {
		const res = await cloudflare<{
			items: Array<{ id: string; number: number; annotations?: Record<string, string> }>;
		}>(`accounts/${account}/workers/scripts/${scriptName}/versions?per_page=100&page=${page}`);
		for (const v of res.items) {
			all.push({
				id: v.id,
				number: v.number,
				tag: v.annotations?.["workers/tag"],
				trigger: v.annotations?.["workers/triggered_by"] ?? "",
			});
		}
		if (res.items.length < 100 || settled(all, ids)) return all;
	}
}

/** The newest deployments, newest first: the last page Cloudflare lists, which holds `LISTED` of them. */
async function deployments(): Promise<Deployment[]> {
	const res = await cloudflare<{ deployments: Array<{ created_on: string; versions: Array<{ version_id: string }> }> }>(
		`accounts/${account}/workers/scripts/${scriptName}/deployments?per_page=${LISTED}`,
	);
	return res.deployments.map((d) => ({ at: Date.parse(d.created_on), versions: d.versions.map((v) => v.version_id) }));
}

/** The versions that handled a Durable Object invocation since `since`. */
async function invoked(since: number): Promise<Set<string>> {
	const query = `query($account: String!, $script: String!, $since: Time!) {
		viewer { accounts(filter: { accountTag: $account }) {
			durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { scriptName: $script, datetime_geq: $since }) {
				sum { requests } dimensions { scriptVersion }
			}
		} }
	}`;
	const variables = { account, script: scriptName, since: new Date(since).toISOString() };
	const res = await cloudflare<{
		viewer: {
			accounts: Array<{
				durableObjectsInvocationsAdaptiveGroups: Array<{
					sum: { requests: number };
					dimensions: { scriptVersion: string };
				}>;
			}>;
		};
	}>("graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
	// A token that cannot read the account's analytics gets no account back, which must not read as no invocations.
	if (res.viewer.accounts.length !== 1) {
		throw new Error(
			"Workers analytics is unreadable: CLOUDFLARE_API_TOKEN needs the Account Analytics Read permission",
		);
	}
	const groups = res.viewer.accounts[0]?.durableObjectsInvocationsAdaptiveGroups ?? [];
	return new Set(
		groups.filter((g) => g.sum.requests > 0 && g.dimensions.scriptVersion).map((g) => g.dimensions.scriptVersion),
	);
}

let history: string[] | undefined;
/**
 * The one commit in the target's history whose first 12 characters `tag` holds, else null. Never a ref: a branch anyone
 * with push access names after a deployed commit would otherwise have this run its tree's scripts with the production
 * token.
 */
function resolveTag(tag: string): string | null {
	history ??= git("rev-list", target).split("\n");
	const found = history.filter((c) => c.startsWith(tag));
	return tag.length === 12 && found.length === 1 ? (found[0] as string) : null;
}

/**
 * What production runs: the commit serving, every known commit whose version may still hold objects, and how many other
 * live versions run a commit nobody knows.
 */
type Production = { current: string; live: string[]; untagged: number };

async function production(): Promise<Production> {
	const now = Date.now();
	const [deployed, active] = await Promise.all([deployments(), invoked(now - QUIET)]);
	const serving = deployed[0]?.versions;
	if (serving?.length !== 1)
		throw new Error(`production serves ${serving?.length} versions at once: a gradual deployment`);
	const running = live(deployed, active, now, HOLD);
	const all = await versions(running);
	const commitOf = (id: string) => {
		const tag = commit(all, id);
		return tag === null ? null : resolveTag(tag);
	};
	const id = serving[0] as string;
	let current = commitOf(id);
	if (current === null) {
		if (id !== process.env.DEPLOY_BASELINE_VERSION || target !== process.env.DEPLOY_BASELINE_COMMIT) {
			throw new Error(
				`production serves version ${id}, whose commit is unknown. Verify its RPC compatibility with ${target}, ` +
					`set DEPLOY_BASELINE_VERSION and DEPLOY_BASELINE_COMMIT to that exact pair, and dispatch manually.`,
			);
		}
		current = target;
	}
	const commits = new Set<string>();
	let untagged = 0;
	for (const v of running) {
		const c = v === id ? current : commitOf(v);
		if (c) commits.add(c);
		else untagged++;
	}
	return { current, live: [...commits], untagged };
}

let target = "";
let work = "";

const verdicts = new Map<string, boolean>();
/** Whether the Worker at commit `now` skews with objects still on commit `old`, either way round. */
async function skews(old: string, now: string): Promise<boolean> {
	const key = `${old} ${now}`;
	const known = verdicts.get(key);
	if (known !== undefined) return known;
	// Worker sources, bindings, and dependencies determine the RPC surface.
	const same = spawnSync("git", [
		"diff",
		"--quiet",
		old,
		now,
		"--",
		`${WORKER_PATH}/src`,
		`${WORKER_PATH}/wrangler.jsonc`,
		"packages/core",
		"packages/cache/src",
		"packages/protocol",
		"bun.lock",
	]).status;
	if (same !== 0 && same !== 1) throw new Error(`git diff ${old} ${now} failed with ${same}`);
	if (same === 0) {
		verdicts.set(key, false);
		return false;
	}
	// extract skips a commit an earlier pair already extracted.
	const tree = (c: string) => resolve(work, `tree-${c.slice(0, 12)}`);
	const oldWorker = await extract(".", old, tree(old));
	const newWorker = await extract(".", now, tree(now));
	const problems = await skew(resolve(work, `pair-${verdicts.size}`), oldWorker, newWorker);
	if (problems.length > 0) console.error(`${now} skews with ${old}:\n${problems.join("\n")}`);
	verdicts.set(key, problems.length > 0);
	return problems.length > 0;
}

/**
 * Fails while any repository's object that finished deriving the posts log still holds a review run in part, as each
 * records in D1's `posts_derived` (src/rederive.ts). Objects rebuild on their first read after a deploy, so this sees
 * the rebuilds that finished since an earlier one.
 */
function keptWhole(worker: string, bin: string): void {
	const command = ["d1", "execute", "DB", "--remote", "--json", "--config", configPath, "--command", UNKEPT];
	console.error(`$ wrangler ${command.slice(0, -1).join(" ")} <UNKEPT>`);
	const done = spawnSync("node", [bin, ...command], {
		cwd: worker,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (done.error) throw done.error;
	if (done.status !== 0) throw new Error(`reading posts_derived failed with ${done.status}`);
	const [answer] = JSON.parse(done.stdout) as { results?: unknown[] }[];
	if (answer?.results === undefined) throw new Error(`wrangler answered no results: ${done.stdout.slice(0, 200)}`);
	if (answer.results.length > 0)
		throw new Error(
			`repositories hold review runs in part after deriving the posts log: ${JSON.stringify(answer.results)}`,
		);
	console.log("every repository that derived the posts log holds its review runs whole");
}

/** Migrates, uploads and deploys commit `c`, tagged with it, and smoke-checks production, as its own tree does. */
function deploy(c: string): void {
	// A tag holds at most 25 characters, so the commit's first 12, which `production` resolves back.
	const tag = c.slice(0, 12);
	let dir = resolve(".");
	if (c !== target) {
		dir = resolve(work, `deploy-${tag}`);
		git("worktree", "add", "--detach", dir, c);
	}
	const worker = resolve(dir, WORKER_PATH);
	const deployConfig = resolve(worker, configPath);
	try {
		if (c !== target) run(dir, "bun", "install", "--frozen-lockfile");
		productionConfig(worker);
		const bin = wrangler(worker);
		run(worker, "node", bin, "d1", "migrations", "apply", "DB", "--remote", "--config", configPath);
		// Wrangler appends to this file, so a stale one would name an older version.
		rmSync(resolve(worker, ".wrangler/deploy.ndjson"), { force: true });
		const env = { ...process.env, WRANGLER_OUTPUT_FILE_PATH: ".wrangler/deploy.ndjson" };
		const uploaded = spawnSync("node", [bin, "deploy", "--config", configPath, "--tag", tag], {
			cwd: worker,
			env,
			stdio: "inherit",
		});
		if (uploaded.error) throw uploaded.error;
		if (uploaded.status !== 0) throw new Error(`wrangler deploy of ${c} failed with ${uploaded.status}`);
		run(worker, "bun", "scripts/smoke.ts", ".wrangler/deploy.ndjson", ORIGIN);
		// An older commit's tree may predate the table it reads.
		if (c === target) keptWhole(worker, bin);
	} finally {
		rmSync(deployConfig, { force: true });
		if (c !== target) git("worktree", "remove", "--force", dir);
	}
}

async function main(): Promise<void> {
	if (git("status", "--porcelain") !== "")
		throw new Error("deploy commits, not a working tree: commit or stash the changes");
	target = git("rev-parse", "HEAD");
	work = resolve(".tmp/deploy");
	rmSync(work, { recursive: true, force: true });
	// A run killed mid-deploy leaves its worktree registered, and git refuses to add a missing registered one again.
	git("worktree", "prune");
	mkdirSync(work, { recursive: true });
	run(".", "bun", "install", "--frozen-lockfile");
	const started = Date.now();
	const deadline = (what: string) => {
		if (Date.now() - started > DEADLINE) throw new Error(`${what} after ${DEADLINE / 60_000} minutes`);
	};
	/** Polls production until `gone` holds of it. */
	const settle = async (what: string, gone: (now: Production) => boolean) => {
		console.error(`waiting for ${what} to leave the live set`);
		for (;;) {
			await Bun.sleep(POLL);
			deadline(`${what} still live`);
			let now: Production;
			try {
				now = await production();
			} catch (e) {
				// A blip in an hour-long wait reads as still live; the deadline bounds one that persists.
				if (!(e instanceof Transient)) throw e;
				console.error(`reading production failed, polling again: ${e}`);
				continue;
			}
			if (gone(now)) return;
		}
	};
	for (;;) {
		deadline(`${target} is not deployed`);
		const now = await production();
		// A version whose commit is unknown cannot be checked against: one still live beside a known one waits it out.
		if (now.untagged > 0) {
			await settle(`${now.untagged} versions of unknown commits`, (p) => p.untagged === 0);
			continue;
		}
		const current = now.current;
		// Every live commit is in target's history (resolveTag). One that is not behind current means production was
		// rolled back past it, and splitting could redeploy the commit rolled back.
		const ancestor = (c: string) => spawnSync("git", ["merge-base", "--is-ancestor", c, current]).status === 0;
		const after = now.live.every(ancestor)
			? git("rev-list", "--first-parent", "--reverse", `${current}..${target}`).split("\n").filter(Boolean)
			: null;
		const step = await next({ live: now.live, current, target, after }, skews);
		if (step.deploy) {
			// The skew checks above may have taken minutes; a deploy must not start where the job timeout could cut it off.
			deadline(`${target} is not deployed`);
			console.error(
				`deploying ${step.deploy}${step.deploy === target ? "" : ` first: ${target} skews with a live version`}`,
			);
			deploy(step.deploy);
			if (step.deploy === target) break;
		}
		const wait = step.wait;
		await settle(wait.join(", "), (p) => wait.every((c) => !p.live.includes(c)));
	}
}

if (import.meta.main) await main();
