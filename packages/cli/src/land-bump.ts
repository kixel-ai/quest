// Pin bumps: the source repository's watcher keeps each target repository's flake input on the source at the
// source's latest release, through one bot PR per target that lands like any other PR there.
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
	checksState,
	currentContexts,
	newerRun,
	replacedRun,
	type WorkflowRun,
} from "@kixel-ai/quest-core/github/checks";
import {
	array,
	GitHub,
	type GitHubDependencies,
	object,
	requirements,
	string,
	workflowRuns,
} from "@kixel-ai/quest-core/github/client";
import { highReason, RISK_FILE, type Repository } from "@kixel-ai/quest-core/core";
import { land } from "./hold";
import { parseSums, questInput, questInputs, rewritePin, workflowPins } from "./quest-pins";
import { BOT, commandEnvironment, contexts, git, type RemoteRead, tryGit } from "./land";
import { push, remoteHead } from "./land-head";
import { Refusal } from "@kixel-ai/quest-core/core";
import { excerpt, save } from "./land-daemon";
import { identity, launch, outputTail, prepare, type Process, redactTokens, wrapperError } from "./land-fixer";

/** The one branch each target's bump PR uses. */
export const BUMP_BRANCH = "quest-bump";

/** The source's latest release: its tag and the commit the tag names. */
export interface Release {
	tag: string;
	sha: string;
}

/** A target's bump to the release at the source commit `sha`, in `bump.json`, so a pass repeats nothing already done. */
interface Bump {
	sha: string;
	tag?: string;
	pr?: number;
	/** The head the bump pushed. */
	head?: string;
	/** A head pushed before its PR update finished, which the next bump still counts as the watcher's own. */
	pushing?: string;
	/** When the push of `head` and its PR's creation or update finished. */
	pushed?: number;
	/** The pull request event the push raised: `opened` for a new PR, `synchronize` for an open one. */
	event?: "opened" | "synchronize";
	/**
	 * `done`: the target pins `sha`, or its PR is in the target's queue and the target's own gate and fixer
	 * take it from here. `waiting`: findings `quest check --fix` cannot resolve or pins the bump cannot rewrite,
	 * or a branch carrying someone else's commits, left for a maintainer. `review`: the bump changes a path the
	 * target holds high, so it waits for a maintainer's `quest review` and pick rather than landing unreviewed.
	 * `checking`: no check is required on the target's base, so the bump waits for every check on its
	 * head, and the gate where there is one, to pass before landing. `failed`: such a check or the gate
	 * failed, or nothing gates the bump, left for a maintainer.
	 */
	status: "done" | "waiting" | "review" | "checking" | "failed";
	/** Gate runs on `head` the host ran out of disk for, and the earliest time the next may start. */
	retry?: { attempts: number; next: number };
}

/** The commands a bump runs outside this process. */
export interface BumpTools {
	/** Lock `input` in the flake at `checkout` to `url`, with `token` reading GitHub. */
	lock(checkout: string, input: string, url: string, token: string): void;
	/** The `quest` executable of the source at `sha`. */
	quest(sha: string, token: string): string;
	/** Run `quest` with `args` on the repository at `checkout`. */
	run(quest: string, checkout: string, args: string[]): { status: number | null; output: string };
	/** The source release `tag`'s `SHA256SUMS` asset, read with `token`; undefined when the release or asset does not exist. */
	sums(tag: string, token: string): Promise<string | undefined>;
}

/** One target's GitHub access: API calls, pushes, and authenticated fetches, each with a token for that target alone. */
export interface BumpConnection {
	/** The target's Git URL. */
	remote: string;
	deps: GitHubDependencies;
	token: (workflows: boolean) => Promise<string>;
	read: RemoteRead;
}

export interface BumpContext {
	source: Repository;
	/** Every App installation's API access, reading all of its repositories, from which a pass finds its targets. */
	installations: () => Promise<GitHubDependencies[]>;
	/** The targets found for the base commit last bumped, so discovery reruns only once the base moves. */
	discovered?: { sha: string; targets: Repository[] };
	state: string;
	connect: (target: Repository) => BumpConnection;
	/** A read-only token for the source, which the tools fetch from GitHub. */
	reader: () => Promise<string>;
	tools: BumpTools;
	now: () => number;
	/**
	 * The credential-free launcher that runs an ungated target's landed `.githooks/pre-push` on a bump head, as
	 * `quest land watch --gate` describes; without one, an ungated bump waits for pull-request checks alone.
	 */
	gate?: string;
	/** The free bytes on the filesystem holding `path`. */
	free: (path: string) => number;
}

/** The free bytes on the filesystem holding `path`, as the daemon reads them. */
export function freeSpace(path: string): number {
	const { bavail, bsize } = statfsSync(path);
	return Number(bavail) * Number(bsize);
}

/** The installation permissions a target's bump API calls need: `land` reads the base's protection, and an ungated bump the head's checks and workflow runs. */
export const BUMP_PERMISSIONS = {
	contents: "write",
	pull_requests: "write",
	merge_queues: "write",
	actions: "read",
	administration: "read",
	checks: "read",
	statuses: "read",
} as const;

/** Workflow run conclusions that do not fail. */
const PASSING = ["success", "neutral", "skipped"];

const name = (repository: Repository) => `${repository.owner}/${repository.repo}`;

/**
 * The repositories, other than the source, across every installation whose default branch's `flake.lock`
 * locks the source through exactly one root input. Only the lock is read; nothing is cloned. A repository
 * locking it through several inputs, or whose lock cannot be decoded, is reported in `output` and skipped. A failed
 * request, for one repository's lock or an installation's token or listing, is recorded in `failures`, and
 * the rest are still searched.
 */
export async function discoverTargets(
	source: Repository,
	installations: GitHubDependencies[],
	output: string[],
	failures: string[],
): Promise<Repository[]> {
	const targets: Repository[] = [];
	for (const [index, deps] of installations.entries()) {
		const github = new GitHub(deps);
		try {
			for (let page = 1; ; page++) {
				const listed = object(
					await (await github.request(`/installation/repositories?per_page=100&page=${page}`)).json(),
				);
				const rows = array(listed.repositories);
				for (const row of rows) {
					const owner = string(object(row.owner).login);
					const repo = string(row.name);
					const target = { owner, repo };
					if (row.archived === true || name(target).toLowerCase() === name(source).toLowerCase()) continue;
					let response: Response;
					try {
						response = await github.request(`/repos/${owner}/${repo}/contents/flake.lock`, {
							allow: [404],
						});
					} catch (error) {
						// A failed request may be transient, so it leaves discovery incomplete and retried.
						failures.push(
							`discovery of ${name(target)}: ${error instanceof Error ? error.message : String(error)}`,
						);
						continue;
					}
					if (response.status === 404) continue;
					let found: number;
					try {
						const content = string(object(await response.json()).content);
						found = questInputs(
							object(JSON.parse(Buffer.from(content, "base64").toString("utf8"))),
							source,
						).length;
					} catch (error) {
						output.push(
							`bump skips ${name(target)}: its flake.lock cannot be read: ${error instanceof Error ? error.message : String(error)}`,
						);
						continue;
					}
					if (found === 1) targets.push(target);
					else if (found > 1)
						output.push(
							`bump skips ${name(target)}: flake.lock locks github:${name(source)} through ${found} root inputs`,
						);
				}
				if (rows.length < 100) break;
			}
		} catch (error) {
			failures.push(
				`discovery in installation ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return targets;
}

/**
 * `flake` with the revision or tag dropped from the source's URL, so flake.lock alone pins the input and each
 * bump is a lock-only change. The URL must appear exactly once.
 */
export function unpin(flake: string, source: Repository, rev: string): string {
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const repo = escape(name(source));
	const ref = escape(rev);
	// The path form `github:o/r/<rev>` or the query form `github:o/r?ref=<rev>`, among other parameters.
	// GitHub names are case-insensitive, as `questInput` matches them.
	const pattern = new RegExp(`"github:${repo}(?:/${ref}|\\?((?:[^"&]*&)*?)(?:ref|rev)=${ref}((?:&[^"]*)?))"`, "gi");
	const found = flake.match(pattern)?.length ?? 0;
	if (found !== 1)
		throw new Error(
			`flake.nix names "github:${name(source)}/${rev}" ${found} times, where a bump can unpin exactly one`,
		);
	return flake.replace(pattern, (_match, before?: string, after?: string) => {
		const query = `${before ?? ""}${(after ?? "").slice(1)}`.replace(/&$/, "");
		return `"github:${name(source)}${query ? `?${query}` : ""}"`;
	});
}

/**
 * Refuse a checkout with a tracked symlink that leaves it or dangles: the tools write through symlinks,
 * which would let the target's tree overwrite the daemon's own files.
 */
export function contained(checkout: string): void {
	const root = realpathSync(checkout);
	const entries = git(checkout, ["ls-files", "--stage", "-z"]).split("\0").filter(Boolean);
	for (const entry of entries) {
		// The path is everything after the first tab, which a file name may itself contain.
		const tab = entry.indexOf("\t");
		const meta = entry.slice(0, tab);
		const file = entry.slice(tab + 1);
		if (!meta.startsWith("120000 ")) continue;
		let target: string;
		try {
			target = realpathSync(join(checkout, file));
		} catch {
			throw new Error(`${file} is a symlink to nothing, which a bump refuses to write through`);
		}
		const outside = relative(root, target);
		if (outside === ".." || outside.startsWith(`..${sep}`) || isAbsolute(outside))
			throw new Error(`${file} is a symlink out of the repository, which a bump refuses to write through`);
	}
}

/** The bump PR's body, with a `## Waiting` item for findings and one for a high diff. */
export function bumpBody(options: {
	source: Repository;
	input: string;
	from: string;
	to: string;
	tag: string;
	unpinned: boolean;
	/** The workflow files whose `QUEST_TAG` and `QUEST_SHA256` pins the bump moved to `tag`. */
	pins: string[];
	changed: string[];
	findings?: string;
	/** Why the diff is high on the target's base, which then needs a `quest review` before it lands. */
	high?: string;
}): string {
	const { source, input, from, to, tag } = options;
	const code = (paths: string[]) => paths.map((path) => `\`${path}\``).join(", ");
	const lines = [
		`Bumps the \`${input}\` input, github:${name(source)}, from \`${from.slice(0, 7)}\` to release ${tag} (\`${to.slice(0, 7)}\`): https://github.com/${name(source)}/releases/tag/${encodeURIComponent(tag)}`,
		"",
		`Changes: https://github.com/${name(source)}/compare/${from}...${to}`,
	];
	if (options.unpinned)
		lines.push("", "It drops the revision or tag from the input's URL in flake.nix, so flake.lock alone pins it.");
	if (options.pins.length > 0)
		lines.push(
			"",
			`It moves the \`QUEST_TAG\` and \`QUEST_SHA256\` pins in ${code(options.pins)} to ${tag} and the digest its SHA256SUMS lists for the same asset.`,
		);
	const extra = options.changed.filter(
		(path) => path !== "flake.lock" && path !== "flake.nix" && !options.pins.includes(path),
	);
	lines.push(
		"",
		extra.length === 0
			? "`quest init` and `quest check --fix` with the new quest changed nothing else."
			: `\`quest init\` and \`quest check --fix\` with the new quest changed ${code(extra)}.`,
	);
	if (options.findings !== undefined || options.high !== undefined) lines.push("", "## Waiting");
	if (options.findings !== undefined)
		lines.push(
			"",
			"- Maintainer (action): the bump found problems it cannot resolve, below. Fix them on this branch and land it; the watcher then leaves this branch to you.",
			"",
			`<pre>${excerpt(options.findings.trimEnd())}</pre>`,
		);
	if (options.high !== undefined)
		lines.push(
			"",
			`- Maintainer (action): this bump is high, since ${options.high}, so it lands only after a recorded \`quest review\` round and a maintainer's pick; the watcher does not land it.`,
		);
	lines.push(
		"",
		...(options.high === undefined
			? [
					"The watcher lands it with no review once the repository's gate passes, its CI or, where the base requires no check, its landed pre-push hook, since it changes no path the repository holds high; a maintainer's fix on this branch needs a `quest review` round.",
					"",
				]
			: []),
		"Opened by `quest land watch`, which moves this branch to each newer release until someone else pushes to it.",
	);
	return `${lines.join("\n")}\n`;
}

/** A maintainer's request, from `quest land regate`, to gate a `failed` bump's exact head again. */
export interface Regate {
	target: Repository;
	pr: number;
	head: string;
}

const regateDirectory = (state: string) => join(state, "bump", "regate");

/**
 * Leave `request` for the watcher whose state directory is `state`, which applies it on its next pass. The running
 * watcher owns `bump.json`, so a request is a file of its own, one per target, PR, and head.
 */
export function requestRegate(state: string, request: Regate): string {
	if (!existsSync(join(state, "bump.json")))
		throw new Error(`${state} holds no bump.json: no watcher has bumped from it`);
	const directory = regateDirectory(state);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(
		directory,
		`${encodeURIComponent(`${name(request.target).toLowerCase()}#${request.pr}@${request.head}`)}.json`,
	);
	save(path, request);
	return path;
}

/**
 * Apply each pending regate request: a target's `failed` bump for `release`, on the requested PR and head, which is
 * still the PR's live head, goes back to `checking` with no retries counted. Any other request is refused in `output`.
 * Each request applied or refused is deleted; one whose PR cannot be read stays for the next pass.
 */
async function applyRegates(
	context: BumpContext,
	bumps: Record<string, Bump>,
	release: Release,
	output: string[],
	failures: string[],
): Promise<void> {
	const directory = regateDirectory(context.state);
	if (!existsSync(directory)) return;
	let changed = false;
	for (const file of readdirSync(directory).filter((each) => each.endsWith(".json"))) {
		const path = join(directory, file);
		let request: Regate;
		try {
			const read = object(JSON.parse(readFileSync(path, "utf8")));
			const target = object(read.target);
			request = {
				target: { owner: string(target.owner), repo: string(target.repo) },
				pr: Number(read.pr),
				head: string(read.head),
			};
		} catch (error) {
			output.push(`bump regate refused ${file}: ${error instanceof Error ? error.message : String(error)}`);
			rmSync(path, { force: true });
			continue;
		}
		// GitHub names are case-insensitive; the recorded key keeps GitHub's own case.
		const wanted = name(request.target);
		const key = Object.keys(bumps).find((each) => each.toLowerCase() === wanted.toLowerCase());
		const label = `${key ?? wanted} ${request.pr} ${request.head}`;
		const recorded = key === undefined ? undefined : bumps[key];
		let refusal: string | undefined;
		if (recorded === undefined) refusal = "no bump is recorded for it";
		else if (recorded.sha !== release.sha)
			refusal = `its bump is for ${recorded.sha}, not the release ${release.sha}`;
		else if (recorded.status !== "failed") refusal = `its bump is ${recorded.status}, not failed`;
		else if (recorded.pr !== request.pr || recorded.head !== request.head)
			refusal = `its bump is PR ${recorded.pr} at ${recorded.head}`;
		else
			try {
				const [owner, repo] = key!.split("/");
				const github = new GitHub(context.connect({ owner, repo }).deps);
				const pull = object(await (await github.request(`/repos/${key}/pulls/${request.pr}`)).json());
				const live = string(object(pull.head).sha);
				if (pull.state !== "open") refusal = `PR ${request.pr} is ${String(pull.state)}`;
				else if (live !== request.head) refusal = `PR ${request.pr}'s head is ${live}`;
			} catch (error) {
				failures.push(`regate ${label}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
		if (refusal === undefined) {
			const { retry: _, ...rest } = recorded!;
			bumps[key!] = { ...rest, status: "checking" };
			const [owner, repo] = key!.split("/");
			dropGate(context.state, { owner, repo });
			changed = true;
			output.push(`bump regate ${label}`);
		} else output.push(`bump regate refused ${label}: ${refusal}`);
		rmSync(path, { force: true });
	}
	if (changed) save(join(context.state, "bump.json"), bumps);
}

function readBumps(state: string): Record<string, Bump> {
	const path = join(state, "bump.json");
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, Bump>) : {};
}

/**
 * The source's latest release, or undefined when it has none yet. Bumps follow releases, not the base's
 * head, so consumers run only released code.
 */
export async function latestRelease(github: GitHub, source: Repository): Promise<Release | undefined> {
	const path = `/repos/${name(source)}`;
	const response = await github.request(`${path}/releases/latest`, { allow: [404] });
	if (response.status === 404) return undefined;
	const tag = string(object(await response.json()).tag_name);
	const commit = object(await (await github.request(`${path}/commits/${encodeURIComponent(tag)}`)).json());
	return { tag, sha: string(commit.sha) };
}

/**
 * Bump every target to `release`, the source's latest, and land each bump. A target's failure does not stop
 * the others; the pass throws once all have run, so the daemon reports it and retries.
 */
export async function bumpPass(context: BumpContext, release: Release): Promise<string[]> {
	const { sha } = release;
	const bumps = readBumps(context.state);
	const started = context.now();
	const output: string[] = [];
	const failures: string[] = [];
	await applyRegates(context, bumps, release, output, failures);
	let targets = context.discovered?.sha === sha ? context.discovered.targets : undefined;
	if (!targets) {
		const missed = failures.length;
		targets = await discoverTargets(context.source, await context.installations(), output, failures);
		// A partial discovery is not cached, so the next pass searches the failed installations again.
		context.discovered = failures.length === missed ? { sha, targets } : undefined;
	}
	for (const target of targets) {
		const key = name(target);
		if (bumps[key]?.sha === sha && bumps[key].status !== "checking") continue;
		try {
			const connection = context.connect(target);
			// Each step is recorded before the next, so a failed landing never pushes the bump again.
			if (bumps[key]?.sha !== sha) {
				dropGate(context.state, target);
				const pending = (commit: string) => {
					bumps[key] = { ...(bumps[key] ?? { sha: "", status: "done" }), pushing: commit };
					save(join(context.state, "bump.json"), bumps);
				};
				const pushed = await bump(context, target, release, connection, output, bumps[key], pending);
				// Timed once the PR shows the head, however long the bump took to prepare.
				bumps[key] = { ...pushed, pushed: context.now() };
				save(join(context.state, "bump.json"), bumps);
			}
			if (bumps[key].status === "checking") {
				const settled = await settle(context, target, bumps[key], connection, output, started);
				// A head its base moved past cannot land; the next pass bumps again onto the new base.
				if (settled === undefined) delete bumps[key];
				else bumps[key] = settled;
				save(join(context.state, "bump.json"), bumps);
				if (settled?.status !== "checking") dropGate(context.state, target);
			}
		} catch (error) {
			failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (failures.length > 0) throw new Error(`bump failed for ${failures.join("; ")}`);
	return output;
}

/** Bump `target` to `release`: push the bump to its branch and open or update its PR, unqueued. */
async function bump(
	context: BumpContext,
	target: Repository,
	release: Release,
	connection: BumpConnection,
	output: string[],
	recorded: Bump | undefined,
	/** Records `commit` before it is pushed, so a failure after the push never reads it as someone else's. */
	pending: (commit: string) => void,
): Promise<Bump> {
	const { sha, tag } = release;
	const github = new GitHub(connection.deps);
	const path = `/repos/${name(target)}`;
	const repository = object(await (await github.request(path)).json());
	const base = string(repository.default_branch);
	const baseSha = string(
		object(object(await (await github.request(`${path}/git/ref/heads/${encodeURIComponent(base)}`)).json()).object)
			.sha,
	);
	const [open] = await github.all(
		`${path}/pulls?state=open&head=${encodeURIComponent(`${target.owner}:${BUMP_BRANCH}`)}&per_page=100`,
	);
	const lock = object(await (await github.request(`${path}/contents/flake.lock?ref=${baseSha}`)).json());
	const found = questInput(
		object(JSON.parse(Buffer.from(string(lock.content), "base64").toString("utf8"))),
		context.source,
	);
	if (found.locked === sha) {
		if (open) {
			await github.request(`${path}/issues/${Number(open.number)}/comments`, {
				body: {
					body: `quest land watch: ${base} already pins ${name(context.source)} at ${tag} (${sha}), so this bump is no longer needed.`,
				},
			});
			await github.request(`${path}/pulls/${Number(open.number)}`, {
				method: "PATCH",
				body: { state: "closed" },
			});
			output.push(`bump closed ${name(target)} ${Number(open.number)}`);
		}
		return { sha, tag, status: "done" };
	}

	const remote = connection.remote;
	const ref = `refs/heads/${BUMP_BRANCH}`;
	mkdirSync(join(context.state, "bump"), { recursive: true, mode: 0o700 });
	// A bare cache per target keeps the base's whole history, which `quest check --fix` reads for deleted
	// quests, and makes each later bump's fetch incremental. Its refs keep the fetched commits.
	const cache = bumpCache(context.state, target);
	const checkout = mkdtempSync(join(context.state, "bump", "checkout-"));
	try {
		await connection.read(cache, ["fetch", "--quiet", "--no-tags", remote, `+${baseSha}:refs/bump/base`]);
		git(checkout, ["init", "--quiet"]);
		writeFileSync(
			join(checkout, ".git", "objects", "info", "alternates"),
			`${join(realpathSync(cache), "objects")}\n`,
		);
		git(checkout, ["checkout", "--quiet", "--detach", baseSha]);
		contained(checkout);
		// The open PR's head stays in the branch's history; a branch left by a merged or closed PR is replaced.
		const previous = open ? string(object(open.head).sha) : "";
		const lease = previous || ((await remoteHead(checkout, remote, ref, connection.read)) ?? "");
		if (lease) await connection.read(cache, ["fetch", "--quiet", "--no-tags", remote, `+${lease}:refs/bump/lease`]);
		// Someone else's commit on an open bump, a maintainer's fix or the target's fixer's, is theirs to land: the
		// watcher stops moving the branch rather than replace their tree.
		const foreign = open
			? othersCommits(
					cache,
					previous,
					baseSha,
					recorded?.pr === Number(open.number)
						? [recorded.head, recorded.pushing].filter((head) => head !== undefined)
						: [],
				)
			: undefined;
		if (open && foreign !== undefined) {
			const number = Number(open.number);
			await github.request(`${path}/issues/${number}/comments`, {
				body: {
					body: `quest land watch: this branch carries ${foreign}, so the bump to ${tag} (${sha}) leaves it as it is rather than replace its tree. Land or close it; once it is gone, the next release opens a fresh bump.`,
				},
			});
			output.push(`bump held ${name(target)} ${number}`);
			return { sha, tag, pr: number, status: "waiting" };
		}

		const reader = await context.reader();
		if (found.pinned !== undefined) {
			const flake = join(checkout, "flake.nix");
			writeFileSync(flake, unpin(readFileSync(flake, "utf8"), context.source, found.pinned));
		}
		context.tools.lock(checkout, found.input, `github:${name(context.source)}/${sha}`, reader);
		const locked = questInput(
			object(JSON.parse(readFileSync(join(checkout, "flake.lock"), "utf8"))),
			context.source,
		);
		if (locked.locked !== sha || locked.pinned !== undefined)
			throw new Error(
				`locking ${found.input} left it at ${locked.locked}${locked.pinned ? ", pinned in flake.nix" : ""}`,
			);
		const pins = await movePins(context, checkout, tag, reader);
		const quest = context.tools.quest(sha, reader);
		const init = context.tools.run(quest, checkout, ["init"]);
		if (init.status !== 0) throw new Error(`quest init failed: ${init.output.trim()}`);
		const check = context.tools.run(quest, checkout, ["check", "--fix"]);
		const problems = [...pins.problems, ...(check.status === 0 ? [] : [check.output.trimEnd()])];
		const findings = problems.length === 0 ? undefined : problems.join("\n");

		git(checkout, ["add", "--all"]);
		const tree = git(checkout, ["write-tree"]);
		// Both sides of a rename, as the land gate classifies a diff.
		const changed = git(checkout, ["diff", "--cached", "--name-only", "--no-renames", baseSha])
			.split("\n")
			.filter(Boolean);
		// The base's risk file, as the land gate reads it, so a bump never claims a tier the gate then refuses.
		const risk =
			tryGit(checkout, ["cat-file", "-e", `${baseSha}:${RISK_FILE}`]).status === 0
				? git(checkout, ["show", `${baseSha}:${RISK_FILE}`])
				: null;
		const high = highReason(risk, changed) ?? undefined;
		const title = `chore: bump quest to ${tag}`;
		// A newer bump merges the open PR's head with the base, with the fresh bump as its tree, so the
		// branch only moves forward and the squash lands just the bump.
		const parents = previous ? ["-p", previous, "-p", baseSha] : ["-p", baseSha];
		const commit = git(checkout, ["commit-tree", tree, ...parents, "-m", title], { env: BOT });

		const id = open ? string(open.node_id) : undefined;
		// GitHub keeps auto-merge armed across a push, which would land the new head unchecked by this pass.
		if (id && open!.auto_merge != null)
			await github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id },
			);
		if (open) {
			// The PR may have merged or closed during the Nix work, leaving its branch for the lease to match.
			const now = object(await (await github.request(`${path}/pulls/${Number(open.number)}`)).json());
			if (now.state !== "open")
				throw new Error(
					`bump PR ${Number(open.number)} closed while the bump was prepared; the next pass starts over`,
				);
		}
		pending(commit);
		const pushed = await push(github, checkout, {
			remote,
			from: baseSha,
			to: commit,
			ref,
			lease,
			token: connection.token,
		});
		if (pushed.status !== 0) throw new Error(`push failed: ${pushed.stderr.trim()}`);

		const body = bumpBody({
			source: context.source,
			input: found.input,
			from: found.locked,
			to: sha,
			tag,
			unpinned: found.pinned !== undefined,
			pins: pins.moved,
			changed,
			findings,
			high,
		});
		const status = findings !== undefined ? "waiting" : high !== undefined ? "review" : "checking";
		// A high bump opens ready with its `## Waiting` item, since GitHub Free's private repositories have no drafts.
		const draft = status === "waiting";
		let number: number;
		if (open) {
			number = Number(open.number);
			// A target whose default branch moved gets its open bump retargeted, since the bump is built on the new one.
			const retarget = string(object(open.base).ref) === base ? {} : { base };
			await github.request(`${path}/pulls/${number}`, { method: "PATCH", body: { title, body, ...retarget } });
			if (open.draft !== draft)
				await github.graphql(
					`mutation($id: ID!) { ${draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview"}(input: { pullRequestId: $id }) { clientMutationId } }`,
					{ id: id! },
				);
		} else {
			const pull = await github.request(`${path}/pulls`, {
				body: { title, head: BUMP_BRANCH, base, body, draft },
			});
			number = Number(object(await pull.json()).number);
		}
		output.push(`bump ${name(target)} ${number} ${tag} ${sha}${status === "checking" ? "" : ` ${status}`}`);
		return {
			sha,
			tag,
			pr: number,
			head: commit,
			event: open ? "synchronize" : "opened",
			status,
		};
	} finally {
		rmSync(checkout, { recursive: true, force: true });
	}
}

/**
 * Who else committed to the open bump at `head`, or undefined when only the watcher did: a head other than the ones
 * the watcher recorded pushing to this PR, or a commit since `base` that the bot neither wrote nor committed.
 */
function othersCommits(cache: string, head: string, base: string, watcher: string[]): string | undefined {
	if (watcher.length > 0 && !watcher.includes(head))
		return `${head}, not ${watcher.join(" or ")}, the head the watcher pushed`;
	const bot = `${BOT.GIT_AUTHOR_NAME} <${BOT.GIT_AUTHOR_EMAIL}>`;
	const others = git(cache, ["log", "--format=%H %an <%ae>%x00%cn <%ce>", head, "--not", base])
		.split("\n")
		.filter(Boolean)
		.filter((line) => {
			const [author, committer] = line.slice(41).split("\0");
			return author !== bot || committer !== bot;
		})
		.map((line) => line.slice(0, 40));
	return others.length === 0 ? undefined : `commits the watcher did not make (${others.join(", ")})`;
}

/**
 * Move every `QUEST_TAG` and `QUEST_SHA256` pin in the checkout's workflows to `tag` and the digest its SHA256SUMS lists
 * for the asset the old digest names in the old tag's SHA256SUMS. A pin of an unknown shape, or whose asset the
 * release lists no digest for, is left as it is and reported in `problems`, since rewriting it would be a guess.
 */
async function movePins(
	context: BumpContext,
	checkout: string,
	tag: string,
	token: string,
): Promise<{ moved: string[]; problems: string[] }> {
	const scan = workflowPins(checkout);
	const problems = [...scan.problems];
	const moved = new Set<string>();
	if (scan.pins.length === 0) return { moved: [], problems };
	const read = new Map<string, Map<string, string> | undefined>();
	const sums = async (release: string) => {
		if (!read.has(release)) {
			const text = await context.tools.sums(release, token);
			read.set(release, text === undefined ? undefined : parseSums(text));
		}
		return read.get(release);
	};
	const fresh = await sums(tag);
	if (fresh === undefined) throw new Error(`release ${tag} of github:${name(context.source)} has no SHA256SUMS yet`);
	for (const pin of scan.pins) {
		const at = `${pin.file}:${pin.line}`;
		const old = await sums(pin.tag);
		if (old === undefined) {
			problems.push(
				`${at}: QUEST_TAG ${pin.tag} is no release of github:${name(context.source)} with a SHA256SUMS`,
			);
			continue;
		}
		const assets = [...old].filter(([, digest]) => digest === pin.sha256).map(([asset]) => asset);
		if (assets.length !== 1) {
			problems.push(
				`${at}: QUEST_SHA256 matches ${assets.length} assets in ${pin.tag}'s SHA256SUMS, where the bump needs exactly one to know which asset it pins`,
			);
			continue;
		}
		const digest = fresh.get(assets[0]);
		if (digest === undefined) {
			problems.push(`${at}: ${tag}'s SHA256SUMS lists no ${assets[0]}, the asset QUEST_SHA256 pins`);
			continue;
		}
		if (pin.tag === tag && pin.sha256 === digest) continue;
		const file = join(checkout, pin.file);
		writeFileSync(file, rewritePin(readFileSync(file, "utf8"), pin, tag, digest));
		moved.add(pin.file);
	}
	return { moved: [...moved], problems };
}

/** The target's bare cache of fetched commits, created on first use. */
function bumpCache(state: string, target: Repository): string {
	const cache = join(state, "bump", "repos", `${target.owner}-${target.repo}.git`);
	if (!existsSync(join(cache, "HEAD"))) {
		mkdirSync(cache, { recursive: true, mode: 0o700 });
		git(cache, ["init", "--quiet", "--bare"]);
	}
	return cache;
}

/**
 * Land a bump whose head is `record.head`. A base that requires checks, or has a merge queue, gates the
 * PR itself, so it is queued at once. Nothing gates any other base, where landing would merge at once,
 * so the bump first waits for every check on its head to pass, and, with a gate launcher, for the
 * target's landed pre-push hook to pass on it, and then merges directly when the repository has no
 * auto-merge, as on a private repository on GitHub Free. Such a bump is settled only by a pass that
 * `started` at least {@link SETTLE_DELAY} after its push and PR update finished, so GitHub has time
 * to register the head's checks. Undefined when the gate path finds the base moved past the head,
 * before or on landing, since such a head cannot land.
 */
async function settle(
	context: BumpContext,
	target: Repository,
	record: Bump,
	connection: BumpConnection,
	output: string[],
	started: number,
): Promise<Bump | undefined> {
	const github = new GitHub(connection.deps);
	const path = `/repos/${name(target)}`;
	const pr = record.pr!;
	const head = record.head!;
	const pull = object(await (await github.request(`${path}/pulls/${pr}`)).json());
	if (pull.state !== "open") return { ...record, status: "done" };
	const shown = string(object(pull.head).sha);
	if (shown !== head) {
		// GitHub can show the old head briefly after the push; any other head is someone else's, such as the target's fixer.
		const comparison = object(await (await github.request(`${path}/compare/${shown}...${head}`)).json());
		return comparison.status === "ahead" ? record : { ...record, status: "done" };
	}
	const into = string(object(pull.base).ref);
	const needs = await requirements(github, target, into);
	const gated = needs.checks.length > 0 || needs.rules.some((rule) => rule.type === "merge_queue");
	let direct = false;
	const fail = async (why: string, log?: string) => {
		const quoted = log ? `\n\n<pre>${excerpt(redactTokens(log.trimEnd()))}</pre>` : "";
		await github.request(`${path}/issues/${pr}/comments`, {
			body: {
				body: `quest land watch: ${why}, so this bump waits for a maintainer to fix and land it.${quoted}`,
			},
		});
		output.push(`bump failed ${name(target)} ${pr}`);
		return { ...record, status: "failed" as const };
	};
	const cache = bumpCache(context.state, target);
	/** The default branch's tip, fetched with the head, and whether the head lacks it. */
	const baseTip = async (branch: string) => {
		const ref = object(await (await github.request(`${path}/git/ref/heads/${encodeURIComponent(branch)}`)).json());
		const tip = string(object(ref.object).sha);
		await connection.read(cache, [
			"fetch",
			"--quiet",
			"--no-tags",
			connection.remote,
			`+${tip}:refs/bump/base`,
			`+${head}:refs/bump/head`,
		]);
		return { tip, behind: tryGit(cache, ["merge-base", "--is-ancestor", tip, head]).status !== 0 };
	};
	// The default branch, once the gate path read it.
	let branch: string | undefined;
	if (!gated) {
		if (started - (record.pushed ?? 0) < SETTLE_DELAY) return record;
		// A workflow's later jobs report only once they start, and a queued workflow may have no check run yet,
		// so Actions is judged by its workflow runs. Another app's suite that never ran a check stays queued
		// forever, and counts for nothing.
		const all = await workflowRuns(github, target, head);
		const suites = object(await (await github.request(`${path}/commits/${head}/check-suites?per_page=100`)).json());
		const listed = array(suites.check_suites);
		if (Number(suites.total_count) > listed.length)
			throw new Error(`${head} has more check suites than one page, more than a bump reads`);
		const workflows = latestRuns(all);
		const found = currentContexts(await contexts(github, target, head), all);
		const state = found.length === 0 ? "PENDING" : checksState(found);
		if (state === "FAILURE") return fail(`a check failed on its head ${head}`);
		if (workflows.some((run) => run.status === "completed" && !PASSING.includes(String(run.conclusion))))
			return fail(`a workflow failed on its head ${head}`);
		const running =
			workflows.some((run) => run.status !== "completed") ||
			listed.some(
				(suite) =>
					object(suite.app ?? {}).slug !== "github-actions" &&
					Number(suite.latest_check_runs_count) > 0 &&
					suite.status !== "completed",
			);
		if (context.gate === undefined && (state === "PENDING" || running)) return record;
		const repository = object(await (await github.request(path)).json());
		if (context.gate !== undefined) {
			branch = string(repository.default_branch);
			const { tip, behind } = await baseTip(branch);
			// The gate checks the head against the tip, and `land` refuses a head missing it.
			if (behind) {
				output.push(`bump behind ${name(target)} ${pr}`);
				return undefined;
			}
			// A pull_request workflow whose run GitHub has not registered on the head yet must not be outrun
			// by the gate. GitHub runs it as the PR's merge has it, whose workflows are the base's.
			const files = git(cache, ["diff", "--name-only", "-z", tip, head]).split("\0").filter(Boolean);
			const unreported = pullRequestWorkflows(cache, tip, { base: into, event: record.event!, files }).filter(
				(file) => !all.some((run) => run.event === "pull_request" && run.path === file),
			);
			// Checks that do report still count beside the gate.
			const waiting = running || unreported.length > 0 || (found.length > 0 && state === "PENDING");
			if (tryGit(cache, ["cat-file", "-e", `${tip}:${HOOK}`]).status === 0) {
				if (record.retry !== undefined && started < record.retry.next) return record;
				const verdict = await gate(context, target, connection, { head, branch, tip, cache });
				if (verdict.kind === "running") return record;
				if (verdict.kind === "full") {
					const attempts = (record.retry?.attempts ?? 0) + 1;
					if (attempts >= DISK_ATTEMPTS)
						return fail(
							`the host running the landed pre-push gate, ${HOOK} on ${branch}, hit a host disk fault ${attempts} times in a row on its head ${head} (last: ${verdict.why}); once it has room, \`quest land regate ${name(target)} ${pr} ${head}\` gates it again`,
							verdict.log,
						);
					output.push(`bump deferred ${name(target)} ${pr}: ${verdict.why}`);
					return { ...record, retry: { attempts, next: started + SETTLE_DELAY * 2 ** (attempts - 1) } };
				}
				if (verdict.status !== "0")
					return fail(
						`the landed pre-push gate, ${HOOK} on ${branch}, ${verdict.status === "124" ? "timed out" : "failed"} (exit ${verdict.status}) on its head ${head}`,
						verdict.log,
					);
				if (waiting) return record;
			} else {
				const suiteChecks = listed.some((suite) => Number(suite.latest_check_runs_count) > 0);
				if (found.length === 0 && all.length === 0 && !suiteChecks && unreported.length === 0)
					return fail(
						`nothing gates this bump: ${into} requires no check, ${branch} has no ${HOOK}, and its head ${head} reports no checks`,
					);
				if (state === "PENDING" || waiting) return record;
			}
		}
		direct = repository.allow_auto_merge !== true;
	}
	try {
		// The bump PR is this process's own commit of version files, so it has no quest to check.
		await land({ ...target, number: pr }, { sha: head, direct, check: async () => [] }, connection.deps);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		// The base may have moved since the gate path read it: a fresh bump onto it can land.
		if (branch !== undefined && (await baseTip(branch)).behind) {
			output.push(`bump behind ${name(target)} ${pr}`);
			return undefined;
		}
		return fail(`landing it was refused: ${error.message}`);
	}
	output.push(`bump landing ${name(target)} ${pr}`);
	return { ...record, status: "done" };
}

/** How long after its push an ungated bump waits before reading its checks: the daemon's time between passes. */
const SETTLE_DELAY = 60_000;

/** The pre-push hook a target's default branch lands, which its gate runs. */
const HOOK = ".githooks/pre-push";

/** The free space a gate checkout and its `just ci` need, below which a run is not started and a failed run counts as the host's. */
export const DISK_FLOOR = 4 * 1024 ** 3;

/** Host-fault gate attempts on one head, backing off one pass and doubling, before the bump is left `failed`. */
export const DISK_ATTEMPTS = 6;

/** A log line saying a write found the disk full: the libc message, as Node's `ENOSPC` error also prints it, and Rust's `os error 28`. */
const DISK_FULL = /no space left on device|os error 28/i;

/** A gate run on one head: still `running`, a hook's `verdict`, or a run the host's `full` disk stopped or kept from starting. */
type Gate =
	| { kind: "running" }
	| { kind: "verdict"; status: string; log: string }
	| { kind: "full"; why: string; log?: string };

/** A target's gate run on one bump head, kept across passes and restarts. */
interface GateJob extends Process {
	head: string;
}

const gateDirectory = (state: string, target: Repository) =>
	join(state, "bump", "gate", `${target.owner}-${target.repo}`);

/** Stop the target's gate run, if any, and remove its checkout and records. */
function dropGate(state: string, target: Repository): void {
	const directory = gateDirectory(state, target);
	const path = join(directory, "job.json");
	if (existsSync(path)) {
		const job = JSON.parse(readFileSync(path, "utf8")) as GateJob;
		if (job.pid && job.identity && identity(job.pid) === job.identity)
			try {
				process.kill(-job.pid, "SIGKILL");
			} catch {}
	}
	rmSync(directory, { recursive: true, force: true });
}

/**
 * The gate's run on `head`: its verdict, its exit status and log; a host fault when the state directory's filesystem
 * was below {@link DISK_FLOOR} at launch, or the run failed with a disk-full line in its log or that filesystem short
 * when its exit was read; or running. The first call starts it
 * in the background, so a long `just ci` never holds up the watcher's pass: the launcher gets a checkout of
 * the head with `base` and `origin/<branch>` at the default branch's `tip`, Git's pre-push arguments, and the
 * branch-update record on stdin, without which landed hooks pass at once. A run a restart lost starts again.
 */
async function gate(
	context: BumpContext,
	target: Repository,
	connection: BumpConnection,
	at: { head: string; branch: string; tip: string; cache: string },
): Promise<Gate> {
	const directory = gateDirectory(context.state, target);
	const path = join(directory, "job.json");
	// The state directory holds the gate's checkout and log, so its filesystem is the one a full disk fails.
	const short = () => {
		const free = context.free(context.state);
		return free < DISK_FLOOR ? `${free} bytes free, under the ${DISK_FLOOR}-byte floor` : undefined;
	};
	if (existsSync(path)) {
		const job = JSON.parse(readFileSync(path, "utf8")) as GateJob;
		if (job.head === at.head) {
			if (existsSync(`${path}.exit`)) {
				const status = readFileSync(`${path}.exit`, "utf8");
				const fault = status === "0" ? undefined : wrapperError(path);
				// A restart stops the daemon's unit, gate included, which is no verdict on the head: run it again.
				const restarted = status !== "0" && job.daemon !== undefined && job.daemon !== identity(process.pid);
				if (fault === undefined && !restarted) {
					const log = outputTail(path);
					// A timeout stays the hook's verdict, whatever its log says.
					if (status === "0" || status === "124") return { kind: "verdict", status, log };
					// The run's own checkout and build output go first, so they never count against the floor; a full
					// disk can swallow the hook's last lines, so a filesystem still short alone also confirms it.
					dropGate(context.state, target);
					const full = DISK_FULL.exec(log)?.[0] ?? short();
					return full === undefined
						? { kind: "verdict", status, log }
						: { kind: "full", why: `exit ${status} with ${full}`, log };
				}
				dropGate(context.state, target);
				// The launcher's own failure is the host's to fix, not the PR's: the pass reports it and retries.
				if (fault !== undefined) throw new Error(`the gate launcher failed: ${fault}`);
			}
			// Without a launch identity (an unreadable /proc), only its exit status ends the run.
			else if (!job.identity || identity(job.pid!) === job.identity) return { kind: "running" };
			else {
				// A run that ended with no exit status, as when the disk was too full to record it.
				const log = outputTail(path);
				const full = DISK_FULL.exec(log)?.[0];
				if (full !== undefined) {
					dropGate(context.state, target);
					return { kind: "full", why: `no exit status with ${full}`, log };
				}
			}
		}
		dropGate(context.state, target);
	}
	const full = short();
	if (full !== undefined) return { kind: "full", why: `not started with ${full}` };
	const checkout = join(directory, "checkout");
	mkdirSync(checkout, { recursive: true, mode: 0o700 });
	prepare(at.cache, checkout, [`${at.head}:refs/heads/${BUMP_BRANCH}`], { ref: at.branch, sha: at.tip });
	git(checkout, ["checkout", "--quiet", "--detach", at.head]);
	const job: GateJob = { head: at.head, checkout, started: Date.now(), daemon: identity(process.pid) };
	const ref = `refs/heads/${BUMP_BRANCH}`;
	// The bump is pushed already; to the hook it is a new branch, so it checks the head against the base.
	const record = `${ref} ${at.head} ${ref} ${"0".repeat(at.head.length)}\n`;
	await launch(path, job, "the gate launcher", [context.gate!, "origin", connection.remote], { input: record });
	if (job.wrapperError) {
		dropGate(context.state, target);
		throw new Error(`the gate launcher's ${job.wrapperError}`);
	}
	return { kind: "running" };
}

/** Bun's YAML 1.2 parser, which reads `on` as a key rather than YAML 1.1's boolean; the source types only Node's globals. */
const yaml = () => (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun.YAML;

/** The workflow files on `tip` in `cache` that GitHub runs for `pull`. */
function pullRequestWorkflows(cache: string, tip: string, pull: PullRequestEvent): string[] {
	if (tryGit(cache, ["cat-file", "-e", `${tip}:.github/workflows`]).status !== 0) return [];
	return git(cache, ["ls-tree", "-z", "--name-only", `${tip}:.github/workflows`])
		.split("\0")
		.filter((file) => /\.ya?ml$/.test(file))
		.map((file) => `.github/workflows/${file}`)
		.filter((file) => {
			try {
				return pullRequestTriggered(git(cache, ["show", `${tip}:${file}`]), pull);
			} catch (error) {
				throw new Error(`${file} on ${tip}: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
}

/** A pull request event as a workflow's `pull_request` filters see it. */
export interface PullRequestEvent {
	/** The branch the pull request merges into. */
	base: string;
	event: string;
	/** The paths the pull request changes from its merge base. */
	files: string[];
}

/** The activity types a `pull_request` trigger runs on when it lists none. */
const DEFAULT_TYPES = ["opened", "synchronize", "reopened"];

/**
 * Whether the workflow `text` runs for `pull`, by its `pull_request` trigger's `types`, `branches` or
 * `branches-ignore`, and `paths` or `paths-ignore` filters, as GitHub matches them.
 */
export function pullRequestTriggered(text: string, pull: PullRequestEvent): boolean {
	const map = (value: unknown, what: string): Record<string, unknown> => {
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new Error(`${what} is not a map`);
		return value as Record<string, unknown>;
	};
	const on = map(yaml().parse(text), "the workflow").on;
	if (typeof on === "string") return on === "pull_request" && DEFAULT_TYPES.includes(pull.event);
	if (Array.isArray(on)) return on.includes("pull_request") && DEFAULT_TYPES.includes(pull.event);
	const triggers = map(on, "on");
	if (!("pull_request" in triggers)) return false;
	const trigger = triggers.pull_request === null ? {} : map(triggers.pull_request, "on.pull_request");
	const list = (key: string): string[] | undefined => {
		const value = trigger[key];
		if (value === undefined || value === null) return undefined;
		const items = Array.isArray(value) ? value : [value];
		if (!items.every((item) => typeof item === "string"))
			throw new Error(`on.pull_request.${key} holds an item that is not a string`);
		return items;
	};
	if (!(list("types") ?? DEFAULT_TYPES).includes(pull.event)) return false;
	const ignoredBranches = list("branches-ignore");
	const branches = list("branches");
	if (ignoredBranches && ignoredBranches.some((pattern) => filterPattern(pattern).test(pull.base))) return false;
	if (branches && !lastMatch(branches, pull.base)) return false;
	const ignoredPaths = list("paths-ignore");
	const paths = list("paths");
	// GitHub runs it unless every changed path is ignored, or, with `paths`, when any changed path is kept.
	if (ignoredPaths && pull.files.every((file) => ignoredPaths.some((pattern) => filterPattern(pattern).test(file))))
		return false;
	if (paths && !pull.files.some((file) => lastMatch(paths, file))) return false;
	return true;
}

/** Whether `patterns` keep `name`: a later pattern overrides an earlier one, and a `!` pattern excludes. */
function lastMatch(patterns: string[], name: string): boolean {
	let matched = false;
	for (const pattern of patterns) {
		const negated = pattern.startsWith("!");
		if (filterPattern(negated ? pattern.slice(1) : pattern).test(name)) matched = !negated;
	}
	return matched;
}

/** GitHub's branch or path filter pattern as a regular expression: `*` stops at `/`, `**` does not, and `?` and `+` repeat what precedes them. */
function filterPattern(pattern: string): RegExp {
	const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	let source = "";
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === "\\" && index + 1 < pattern.length) source += literal(pattern[++index]);
		else if (pattern.startsWith("**/", index)) {
			// Any directories, none included, so `**/*.lock` matches a root `flake.lock`.
			source += "(?:.*/)?";
			index += 2;
		} else if (char === "*" && pattern[index + 1] === "*") {
			source += ".*";
			index++;
		} else if (char === "*") source += "[^/]*";
		else if (char === "?" || char === "+") source += char;
		else if (char === "[") {
			const end = pattern.indexOf("]", index + 1);
			if (end < 0) throw new Error(`filter pattern ${pattern} has an unclosed [`);
			source += pattern.slice(index, end + 1);
			index = end;
		} else source += literal(char);
	}
	return new RegExp(`^${source}$`);
}

/**
 * The workflow runs on a head that still count: each workflow's latest run per event, by when its latest
 * attempt started. A cancelled run also yields to a newer run of its workflow from another event, as when
 * push and pull_request share a `cancel-in-progress` concurrency group, so a run a newer one replaced
 * counts as replaced, not failed, as {@link currentContexts} treats its cancelled checks.
 */
export function latestRuns(runs: WorkflowRun[]): WorkflowRun[] {
	return runs.filter((run) => {
		const newer = runs.filter((other) => other.workflow_id === run.workflow_id && newerRun(other, run));
		if (newer.some((other) => other.event === run.event)) return false;
		return !(run.conclusion === "cancelled" && replacedRun(run, runs));
	});
}

/** The tools on the host: Nix locks the input and builds the source's quest; its commands get no credentials. */
export function hostTools(source: Repository, state: string): BumpTools {
	const environment = (token: string) => ({
		...commandEnvironment(),
		HOME: join(state, "bump"),
		XDG_CACHE_HOME: join(state, "bump", "cache"),
		NIX_CONFIG: `access-tokens = github.com=${token}`,
	});
	const nix = (cwd: string, args: string[], token: string) => {
		const result = spawnSync("nix", ["--extra-experimental-features", "nix-command flakes", ...args], {
			cwd,
			encoding: "utf8",
			env: environment(token),
			maxBuffer: 1 << 30,
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`nix ${args.join(" ")} failed: ${result.stderr.trim()}`);
		return result.stdout.trim();
	};
	const built = new Map<string, string>();
	return {
		lock: (checkout, input, url, token) => {
			nix(checkout, ["flake", "lock", "--override-input", input, url], token);
		},
		quest: (sha, token) => {
			let path = built.get(sha);
			// `--no-link` roots nothing, so Nix's garbage collection may remove a cached build before a retry.
			if (path === undefined || !existsSync(path)) {
				path = join(
					nix(state, ["build", "--no-link", "--print-out-paths", `github:${name(source)}/${sha}`], token),
					"bin",
					"quest",
				);
				built.set(sha, path);
			}
			return path;
		},
		run: (quest, checkout, args) => {
			// Bun reads bunfig.toml, whose preload runs code, from its working directory: never the target's.
			const trusted = join(state, "bump", "run");
			mkdirSync(trusted, { recursive: true, mode: 0o700 });
			const result = spawnSync(quest, ["--root", checkout, ...args], {
				cwd: trusted,
				encoding: "utf8",
				env: { ...commandEnvironment(), HOME: join(state, "bump"), NO_COLOR: "1" },
				maxBuffer: 1 << 30,
			});
			if (result.error) throw result.error;
			return { status: result.status, output: `${result.stdout}${result.stderr}` };
		},
		sums: async (tag, token) => {
			const headers = { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" };
			const release = await fetch(
				`https://api.github.com/repos/${name(source)}/releases/tags/${encodeURIComponent(tag)}`,
				{ headers: { ...headers, accept: "application/vnd.github+json" } },
			);
			if (release.status === 404) return undefined;
			if (!release.ok)
				throw new Error(`reading release ${tag} of github:${name(source)} failed: ${release.status}`);
			const asset = array(object(await release.json()).assets)
				.map((each) => object(each))
				.find((each) => each.name === "SHA256SUMS");
			if (asset === undefined) return undefined;
			const download = await fetch(string(asset.url), {
				headers: { ...headers, accept: "application/octet-stream" },
			});
			if (!download.ok)
				throw new Error(
					`downloading ${tag}'s SHA256SUMS from github:${name(source)} failed: ${download.status}`,
				);
			return download.text();
		},
	};
}

/** Fail at startup, not on the first bump, when the host cannot run one. */
export function checkTools(): void {
	const nix = spawnSync("nix", ["--version"], { encoding: "utf8" });
	if (nix.error || nix.status !== 0) throw new Error("quest land watch --bump requires nix on PATH");
}
