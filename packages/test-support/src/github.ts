// A fake of the GitHub endpoints the land tests call, answering from an
// in-memory world. It never holds or forwards real credentials, and it refuses
// anything it does not model. Like GitHub, it scopes each installation token
// to the repositories and permissions it was minted for.
import { createHash } from "node:crypto";
import { collaborator } from "./collaborator";

export type User = { id: number; login: string; name: string; email: string };
/** A comment or review thread reply; a null author is a deleted account. */
export type Comment = { author: string | null; body: string; at: string };
export type Issue = {
	number: number;
	title: string;
	author: string;
	body?: string;
	comments?: Comment[];
	closed?: boolean;
	/** The `state_reason` it was last closed with. */
	reason?: string;
	/** When GitHub last saw activity on it; a fixed past date when absent. */
	updatedAt?: string;
};
export type Thread = { path: string; line: number | null; resolved?: boolean; outdated?: boolean; comments: Comment[] };
export type Pull = Issue & {
	/** The PR base; retargeting changes its commit list, never the trusted default branch. */
	base?: string;
	/** Head branch; `quest/<path>` associates the pull request with that quest. */
	branch: string;
	checks: "SUCCESS" | "FAILURE" | "PENDING" | null;
	/** The check runs behind `checks`, oldest first. */
	/** `commit` is the one a run reports on; the head by default. */
	runs?: {
		name: string;
		conclusion: string;
		url: string;
		app?: number;
		context?: boolean;
		/** The account that posts it, `<app slug>[bot]` for a run; GitHub Actions' bot by default. */
		poster?: string;
		commit?: string;
		/** The check suite of the workflow run that reported it. */
		suite?: number;
		/** The path of the workflow file in this repository whose run reported it. */
		workflow?: string;
		/** Whether that run is still going, so it may create more jobs. */
		running?: boolean;
		/** Raw CheckRun status for contradictory GitHub responses. */
		status?: string;
		/** Terminal timestamp returned with a conclusion. */
		completedAt?: string | null;
		/** Raw CheckSuite status for contradictory GitHub responses. */
		suiteStatus?: string;
	}[];
	review: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	/** Oldest first; `commit` is the one a review was submitted on, the head by default. */
	reviews?: { state: string; author: string; body?: string; commit?: string }[];
	threads?: Thread[];
	draft?: boolean;
	/** Opened from this contributor's own fork, which the bot cannot update. */
	contributor?: string;
	/** The author's association with the repository: an owner unless the PR is a contributor's. */
	association?: string;
	/** The head's repository was deleted, so GitHub shows none. */
	headDeleted?: boolean;
	/** A `## Waiting` section in it hands a draft back to the maintainer. */
	body?: string;
	/**
	 * A contributor's security pass, as the maintainer's `quest review` status on the head attests it for `body`, the
	 * PR's current body unless named; no status when absent.
	 */
	security?: { pass: "clear" | "failed"; body?: string };
	/** Who last edited the body; never edited when absent. */
	editor?: string;
	/** Closed by merging it; set with `closed`. */
	merged?: boolean;
	/** The repository's issues its body links as closing, GitHub's `closingIssuesReferences`. */
	closes?: number[];
	/** Optional squash result supplied by fixtures that model real git merges. */
	squash?: string;
	/** The commit a REST merge made. */
	mergeCommit?: string;
	/** REST mergeability can lag the base; fixtures can also model policy refusals. */
	mergeable?: boolean | null;
	mergeableState?: string;
	mergeRefusals?: { status: 405 | 409; message: string }[];
	/** The commit it ended at, when its branch has moved on since it closed; defaults to the branch's tip. */
	head?: string;
	/** GitHub's mergeStateStatus; only CLEAN merges. Defaults to BLOCKED, or DRAFT for a draft. */
	merge?: "CLEAN" | "BLOCKED" | "DIRTY" | "UNSTABLE" | "UNKNOWN";
	/** When it was opened, in milliseconds; defaults to the world's fixed update time. */
	createdAt?: number;
	labels?: string[];
	/** Timeline events that added a label, or with a null label enabled auto-merge, oldest first. */
	timeline?: { id: string; label: string | null }[];
	/** Auto-merge is enabled, so it lands once its requirements pass. */
	landing?: boolean;
	/** It is in its base's merge queue; only a base with `queue` takes it. */
	queued?: boolean;
	/** Its merge queue entry's state, `QUEUED` by default, and its merge group's check runs, while `queued`. */
	group?: { state: string; runs: NonNullable<Pull["runs"]> };
	/** The enabled auto-merge's time and commit body; `quest land` reads its queue from them. */
	autoMerge?: { enabledAt: string; commitBody: string };
	/** A fork's head branch accepts pushes from the upstream's maintainers. */
	maintainerCanModify?: boolean;
};
export type Commit = {
	parents: string[];
	tree: string;
	message: string;
	/** The account GitHub attributes the commit to; the App's bot for commits written through the API. */
	committer?: string;
	/** GitHub's authenticated signature result, independent of author identity. */
	signature?: { isValid: boolean; signer: { databaseId: number; login: string } | null } | null;
};
export type Repo = {
	id: number;
	owner: string;
	name: string;
	/** Logins with the maintain role; everyone else can only read. */
	maintainers: string[];
	/** Logins that can write without maintaining, whose approvals count as GitHub's writers' do. */
	writers?: string[];
	/**
	 * Roles by login, ahead of `maintainers` and `writers`, such as admin, triage, or a custom role.
	 * Null is someone without access, whose permission GitHub answers 404 for.
	 */
	roles?: Record<string, string | null>;
	/** Defaults to main. */
	defaultBranch?: string;
	private?: boolean;
	archived?: boolean;
	/** The SPDX ID of the license GitHub detects; MIT by default, none when null. */
	license?: string | null;
	/** The merge methods the repository allows; all of them by default. */
	mergeMethods?: ("merge" | "squash" | "rebase")[];
	/** The default branch's files. */
	files: { path: string; content: string }[];
	issues: Issue[];
	pulls: Pull[];
	/**
	 * Upstream branches and their commits. A pull request's branch that is not
	 * listed is at a commit derived from its number; a `quest/*` branch with no
	 * open pull request is a claim, unless it is still at a merged one's head.
	 * Listing the default branch moves it on from the commit of `files`.
	 */
	branches: Record<string, string>;
	/**
	 * Commits beyond the default branch's, including contributor-fork heads.
	 * The fake adds the default branch's commit and every branch tip it does not find here, as children of the default branch.
	 */
	commits: Record<string, Commit>;
	/** Check names the default branch's rulesets require. */
	required?: string[];
	/** The default branch has a merge queue, which takes a pull request only through `enqueuePullRequest` or auto-merge. */
	queue?: boolean;
	/** The default branch's other ruleset rules, as `GET /rules/branches/<default>` lists them. */
	rules?: Record<string, unknown>[];
	/** Another branch's ruleset rules, as `GET /rules/branches/<branch>` lists them; none when absent. */
	branchRules?: Record<string, Record<string, unknown>[]>;
	/** The default branch's classic protection, as `GET /branches/<default>/protection` returns it; none when absent. */
	// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
	protection?: Record<string, any>;
	/** Rulesets by ID, as `GET /rulesets/<id>` returns them; any other ID is one the App can always bypass. */
	rulesets?: Record<number, { name: string; current_user_can_bypass: string }>;
	/** Check runs the App wrote through `POST /check-runs`, oldest first; `status` is set while one is unfinished. */
	checkRuns?: {
		name: string;
		head_sha: string;
		conclusion?: string;
		status?: string;
		details_url?: string;
		app: number;
		output: Record<string, unknown>;
	}[];
	/** The check runs reported on commits that are no pull request's head, such as a queue build's. */
	commitRuns?: Record<string, NonNullable<Pull["runs"]>>;
	/** GitHub Actions workflow runs, as `GET /actions/runs` lists them, with their jobs and each job's log. */
	actionRuns?: {
		id: number;
		workflow_id?: number;
		check_suite_id?: number;
		run_started_at?: string;
		name: string;
		head_branch: string;
		head_sha: string;
		/** The workflow file it runs, and the repository that holds it. */
		path?: string;
		repository?: { full_name: string };
		status: string;
		conclusion: string | null;
		html_url: string;
		jobs: {
			id: number;
			name: string;
			status: string;
			conclusion: string | null;
			html_url: string;
			steps?: { name: string; conclusion: string | null }[];
			log?: string;
		}[];
	}[];
};
export type World = {
	app: { id: number; slug: string };
	/** The installation on the repositories' owner. */
	installation: number;
	/** The repositories' owner's GitHub ID, which the local server admits to enroll. */
	owner: number;
	users: User[];
	repos: Repo[];
};

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
/** The Git object ID of a file's content. */
export const blob = (content: string | Uint8Array) => {
	const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};
/** The default branch's first commit, whose tree is `files`. Objects derive from the ID, which a rename keeps. */
export const commitOf = (repo: Repo) => sha1(`commit ${repo.id}`);
const treeOf = (repo: Repo) => sha1(`tree ${repo.id}`);
const defaultOf = (repo: Repo) => repo.defaultBranch ?? "main";
const methodsOf = (repo: Repo) => repo.mergeMethods ?? ["merge", "squash", "rebase"];
/** The default branch's commit. */
const tipOf = (repo: Repo) => repo.branches[defaultOf(repo)] ?? commitOf(repo);
/** A login's role: its listed one, else maintain or write as `maintainers` and `writers` say, else read. */
const roleOf = (repo: Repo, login: string) =>
	repo.roles && login in repo.roles
		? repo.roles[login]!
		: repo.maintainers.includes(login)
			? "maintain"
			: repo.writers?.includes(login)
				? "write"
				: "read";
/** A pull request's head commit: the one it ended at, or its branch's tip where the world lists one. */
export const headOf = (repo: Repo, pull: Pull) =>
	pull.head ?? (pull.contributor ? {} : repo.branches)[pull.branch] ?? sha1(`head ${repo.id}#${pull.number}`);
// GitHub's database IDs differ from numbers; derive stable ones per repository.
export const databaseId = (repo: Repo, number: number) => String(repo.id * 1000 + number);
const updatedAt = "2026-10-20T12:00:00Z";
const nodeId = (repo: Repo, pull: Pull) => `PR_${databaseId(repo, pull.number)}`;
// The open pull requests whose branch is on the upstream itself.
const upstreamPulls = (repo: Repo) => repo.pulls.filter((pull) => !pull.closed && !pull.contributor);

const mergeState = (pull: Pull) => pull.merge ?? (pull.draft ? "DRAFT" : "BLOCKED");

const actor = (login: string) => ({ __typename: login.endsWith("[bot]") ? "Bot" : "User", login });

const page = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });

/** The repository holding a pull request's head branch, as `owner/name`. */
const holderOf = (repo: Repo, pull: Pull) => `${pull.contributor ?? repo.owner}/${repo.name}`;

function autoMergeRequest(pull: Pull) {
	return pull.landing
		? { enabledAt: pull.autoMerge?.enabledAt ?? updatedAt, commitBody: pull.autoMerge?.commitBody ?? "" }
		: null;
}

/** A pull request as `quest land` reads its queue: auto-merge, head, reviews, and checks. */
function queueTarget(repo: Repo, pull: Pull) {
	return {
		id: nodeId(repo, pull),
		number: pull.number,
		url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
		title: pull.title,
		isDraft: !!pull.draft,
		headRefName: pull.branch,
		headRefOid: headOf(repo, pull),
		maintainerCanModify: !!pull.maintainerCanModify,
		reviewDecision: pull.review,
		headRepository: pull.headDeleted ? null : { nameWithOwner: holderOf(repo, pull) },
		autoMergeRequest: autoMergeRequest(pull),
		commits: {
			nodes: [
				{
					commit: {
						oid: headOf(repo, pull),
						statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, null) },
					},
				},
			],
		},
	};
}

/** The fake's GitHub Actions app, which reports a run unless it names another. */
export const ACTIONS_APP = 15368;

/** One page of a head's check runs and commit statuses, as `statusCheckRollup.contexts` pages them. */
function contextPage(repo: Repo, pull: Pick<Pull, "runs">, after: unknown) {
	const start = typeof after === "string" ? Number(after) : 0;
	const poster = (run: NonNullable<Pull["runs"]>[number]) => run.poster ?? "github-actions[bot]";
	const all = (pull.runs ?? []).map((run, index) =>
		run.context
			? {
					__typename: "StatusContext",
					context: run.name,
					state: run.conclusion,
					targetUrl: run.url,
					isRequired: (repo.required ?? []).includes(run.name),
					creator: actorOf(poster(run)),
				}
			: {
					__typename: "CheckRun",
					// GitHub numbers runs as they are created.
					databaseId: index + 1,
					name: run.name,
					status: run.status ?? "COMPLETED",
					conclusion: run.conclusion,
					completedAt:
						run.completedAt !== undefined
							? run.completedAt
							: run.status && run.status !== "COMPLETED"
								? null
								: "2026-12-19T20:00:00Z",
					detailsUrl: run.url,
					isRequired: (repo.required ?? []).includes(run.name),
					checkSuite: {
						databaseId: run.suite ?? null,
						status: run.suiteStatus ?? (run.running ? "IN_PROGRESS" : "COMPLETED"),
						app: { databaseId: run.app ?? ACTIONS_APP, slug: poster(run).replace(/\[bot\]$/, "") },
						workflowRun: run.workflow
							? { file: { path: run.workflow, repositoryName: `${repo.owner}/${repo.name}` } }
							: null,
					},
				},
	);
	const end = start + 100;
	return {
		nodes: all.slice(start, end),
		pageInfo: { hasNextPage: end < all.length, endCursor: end < all.length ? String(end) : null },
	};
}

function graphql(repo: Repo, query: string, variables: Record<string, unknown>) {
	// Only a head whose pull names a security pass carries a `quest review` status: a maintainer's, as `quest review` sets it.
	if (query.includes("query ReviewStatuses")) {
		const pull = repo.pulls.find((p) => p.number === variables.number);
		const head = pull && headOf(repo, pull);
		const base = pull?.base ?? defaultOf(repo);
		const nodes =
			pull?.security && head
				? [
						{
							commit: {
								oid: head,
								status: {
									context: {
										id: `SC_${head.slice(0, 8)}`,
										state: "SUCCESS",
										description: `Risk low, risk file none, body ${securityDigest(pull.security.body ?? pull.body ?? "")}, security ${pull.security.pass}: passed`,
										targetUrl: `https://github.com/${repo.owner}/${repo.name}/compare/${mergeBaseOf(repo, repo.branches[base]!, head)}...${head}`,
										createdAt: "2026-10-26T00:00:00Z",
										creator: { __typename: "User", login: repo.maintainers?.[0] ?? repo.owner },
									},
								},
							},
						},
					]
				: [];
		return {
			data: {
				repository: {
					pullRequest: { commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes } },
				},
			},
		};
	}
	if (query.includes("query RequiredPostersBatch(")) {
		const entries: Record<string, unknown> = {};
		for (const match of query.matchAll(/\b(c\d+): object\(oid: \$o(\d+)\)/g)) {
			const alias = match[1]!;
			const index = match[2]!;
			const oid = variables[`o${index}`] as string;
			const runs = repo.commitRuns?.[oid];
			if (runs) {
				entries[alias] = { statusCheckRollup: { contexts: contextPage(repo, { runs }, null) } };
				continue;
			}
			const pull = repo.pulls.find(
				(p) => headOf(repo, p) === oid || p.autoMerge?.commitBody === `Quest-Land-Head: ${oid}`,
			);
			entries[alias] = pull ? { statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, null) } } : null;
		}
		return { data: { repository: entries } };
	}
	if (query.includes("object(oid: $oid)")) {
		const runs = repo.commitRuns?.[variables.oid as string];
		if (runs)
			return {
				data: {
					repository: {
						object: { statusCheckRollup: { contexts: contextPage(repo, { runs }, variables.after) } },
					},
				},
			};
		const pull = repo.pulls.find(
			(p) => headOf(repo, p) === variables.oid || p.autoMerge?.commitBody === `Quest-Land-Head: ${variables.oid}`,
		);
		return {
			data: {
				repository: {
					object: pull
						? { statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, variables.after) } }
						: null,
				},
			},
		};
	}
	if (query.includes("queue:pullRequests(")) {
		const queued = repo.pulls.filter((pull) => !pull.closed && variables.base === defaultOf(repo));
		return {
			data: {
				repository: {
					ref: variables.qualified === `refs/heads/${defaultOf(repo)}` ? { target: { oid: tipOf(repo) } } : null,
					queue: page(queued.map((pull) => queueTarget(repo, pull))),
				},
			},
		};
	}
	// A batch of PRs' reviews, threads, and comments, as the online-review reader asks with one alias per PR.
	const aliases = [...query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].map((match) => Number(match[1]));
	if (aliases.length)
		return { data: { repository: Object.fromEntries(aliases.map((n) => [`p${n}`, activityOf(repo, n)])) } };
	// Anything else reads as a repository with none of the fields asked for.
	return { data: { repository: {} } };
}

/** An account as GraphQL names it: a bot without its `[bot]` suffix. */
const actorOf = (login: string | null) =>
	login === null
		? null
		: login.endsWith("[bot]")
			? { __typename: "Bot", login: login.slice(0, -5) }
			: { __typename: "User", login };

/** A PR's head, reviews, threads, and comments, as the online-review reader asks for them. */
function activityOf(repo: Repo, number: number) {
	const pull = repo.pulls.find((p) => p.number === number);
	if (!pull) return null;
	const head = headOf(repo, pull);
	const url = `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
	return {
		headRefOid: head,
		commits: page([{ commit: { oid: head, committedDate: updatedAt } }]),
		reviews: page(
			(pull.reviews ?? []).map((review, index) => ({
				id: `R_${number}_${index}`,
				url: `${url}#pullrequestreview-${index}`,
				author: actorOf(review.author),
				authorAssociation: review.author === repo.owner ? "OWNER" : "COLLABORATOR",
				body: review.body ?? "",
				submittedAt: updatedAt,
				commit: { oid: review.commit ?? head },
			})),
		),
		reviewThreads: page(
			(pull.threads ?? []).map((thread, index) => ({
				id: `T_${number}_${index}`,
				isResolved: thread.resolved === true,
				resolvedBy: null,
				comments: page(
					thread.comments.map((comment, at) => ({
						author: actorOf(comment.author),
						body: comment.body,
						url: `${url}#discussion_r${index}${at}`,
						pullRequestReview: null,
					})),
				),
			})),
		),
		comments: page(
			(pull.comments ?? []).map((comment, index) => ({
				author: actorOf(comment.author),
				authorAssociation: comment.author === repo.owner ? "OWNER" : "COLLABORATOR",
				body: comment.body,
				createdAt: comment.at,
				url: `${url}#issuecomment-${index}`,
			})),
		),
	};
}

function tree(repo: Repo) {
	const dirs = new Set<string>();
	for (const file of repo.files) {
		const parts = file.path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
	}
	return {
		sha: treeOf(repo),
		truncated: false,
		tree: [
			...[...dirs].map((path) => ({ path, type: "tree", mode: "040000", sha: sha1(`dir ${path}`) })),
			...repo.files.map((file) => ({ path: file.path, type: "blob", mode: "100644", sha: blob(file.content) })),
		],
	};
}

/** A PR body's digest as a `quest review` status binds it: 128 bits of its SHA-256, in base64url. */
const securityDigest = (body: string) =>
	createHash("sha256").update(body).digest().subarray(0, 16).toString("base64url");

/** The merge base of `tip` and `head` in the world's commits, as GitHub's compare names it. */
function mergeBaseOf(repo: Repo, tip: string, head: string): string | undefined {
	const ancestors = (from: string, seen = new Set<string>()): Set<string> => {
		if (seen.has(from)) return seen;
		seen.add(from);
		for (const parent of repo.commits[from]?.parents ?? []) ancestors(parent, seen);
		return seen;
	};
	const common = [...ancestors(head)].filter((sha) => ancestors(tip).has(sha));
	return common.find((sha) => !common.some((other) => other !== sha && ancestors(other).has(sha)));
}

/** Give the default branch's commit, and every branch tip the world names without one, a commit. */
function connect(repo: Repo) {
	const main = commitOf(repo);
	repo.commits[main] ??= { parents: [], tree: treeOf(repo), message: "Initial commit" };
	const tips = [...Object.values(repo.branches), ...repo.pulls.map((pull) => headOf(repo, pull))];
	for (const tip of tips) repo.commits[tip] ??= { parents: [main], tree: treeOf(repo), message: "Work" };
}

/** A tree's files and their blob IDs: `files` for the first commit's, none for any other. */
function filesOf(repo: Repo, sha: string): Record<string, string> {
	return sha === treeOf(repo) ? Object.fromEntries(repo.files.map((f) => [f.path, blob(f.content)])) : {};
}

type Permission =
	| "metadata"
	| "contents"
	| "issues"
	| "pull_requests"
	| "checks"
	| "statuses"
	| "administration"
	| "secrets"
	| "actions"
	| "environments";
/** What an installation token may do: the repositories (`owner/name`) and permissions it was minted for. */
type Grant = { repositories: Set<string>; permissions: Partial<Record<Permission, string>> };

/**
 * Answer one outbound request to GitHub's API from the world's repositories,
 * scoping each read and write to the repositories and permissions of the
 * installation token it carries.
 */
export function fakeGitHub(world: World) {
	for (const repo of world.repos) connect(repo);
	const grants = new Map<string, Grant>();
	let minted = 0;
	let events = 0;
	const nextEvent = () => ++events;
	const json = (body: unknown, status = 200) => Response.json(body, { status });
	const notFound = () => json({ message: "Not Found" }, 404);
	const missing = (method: string, url: string) => {
		console.warn(`fake GitHub: no model for ${method} ${url}`);
		return json({ message: "Not modeled by the fake GitHub" }, 501);
	};
	// A contributor's fork is readable as a PR head, but has no App installation.
	const headRepo = (repo: Repo, pull: Pull) =>
		pull.contributor
			? {
					id: repo.id * 10 + 1,
					name: repo.name,
					full_name: `${pull.contributor}/${repo.name}`,
					owner: { login: pull.contributor },
				}
			: { id: repo.id, name: repo.name, full_name: `${repo.owner}/${repo.name}`, owner: { login: repo.owner } };
	const restPull = (repo: Repo, pull: Pull) => ({
		number: pull.number,
		node_id: nodeId(repo, pull),
		html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
		state: pull.closed ? "closed" : "open",
		merged: pull.merged ?? false,
		merged_at: pull.merged ? updatedAt : null,
		merge_commit_sha: pull.mergeCommit ?? null,
		mergeable: pull.mergeable !== undefined ? pull.mergeable : pull.merge !== "DIRTY",
		mergeable_state: pull.mergeableState ?? (pull.merge === "DIRTY" ? "dirty" : "clean"),
		title: pull.title,
		body: pull.body ?? "",
		labels: (pull.labels ?? []).map((name) => ({ name })),
		draft: !!pull.draft,
		user: { login: pull.author, type: actor(pull.author).__typename },
		author_association: pull.association ?? (pull.contributor ? "NONE" : "OWNER"),
		created_at: new Date(pull.createdAt ?? Date.parse(updatedAt)).toISOString(),
		base: { ref: pull.base ?? defaultOf(repo), repo: headRepo(repo, { ...pull, contributor: undefined }) },
		head: { ref: pull.branch, sha: headOf(repo, pull), repo: pull.headDeleted ? null : headRepo(repo, pull) },
	});

	const restRepo = (repo: Repo) => ({
		id: repo.id,
		name: repo.name,
		owner: { login: repo.owner, id: world.owner },
		private: !!repo.private,
		visibility: repo.private ? "private" : "public",
		default_branch: defaultOf(repo),
		archived: !!repo.archived,
		disabled: false,
		license: repo.license === null ? null : { spdx_id: repo.license ?? "MIT" },
		allow_squash_merge: methodsOf(repo).includes("squash"),
		allow_merge_commit: methodsOf(repo).includes("merge"),
		allow_rebase_merge: methodsOf(repo).includes("rebase"),
		allow_auto_merge: true,
	});

	/** The repositories an installation token may name, by `owner/name`. */
	function grant(installation: number, input: { repository_ids?: number[]; repositories?: string[] }) {
		if (installation !== world.installation) return null;
		const names = (input.repositories ?? []).map((name) => {
			const repo = world.repos.find((r) => r.name === name);
			return repo && `${repo.owner}/${repo.name}`;
		});
		const ids = (input.repository_ids ?? []).map((id) => {
			const repo = world.repos.find((r) => r.id === id);
			return repo && `${repo.owner}/${repo.name}`;
		});
		const all = [...names, ...ids];
		return all.length && all.every(Boolean) ? new Set(all as string[]) : null;
	}

	return async function (this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		// Called like fetch, with the runtime's checks: workerd's fetch throws when
		// called as another object's method, and building the Request validates
		// RequestInit as the real fetch does, refusing `redirect: "error"`.
		if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: fetch called as a method");
		const request = new Request(input, init);
		const url = new URL(request.url);
		const method = request.method;
		const path = url.pathname;
		if (url.origin !== "https://api.github.com") return missing(method, request.url);
		const text = await request.text();
		// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
		const body = text ? (JSON.parse(text) as Record<string, any>) : {};

		const token = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
		// The App authenticates as itself with a JWT, and as an installation with a token minted from it.
		const app = token.split(".").length === 3;
		const unauthorized = () => json({ message: "Bad credentials" }, 401);
		const mint = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
		if (mint && method === "POST") {
			if (!app) return unauthorized();
			const repositories = grant(Number(mint[1]), body);
			if (!repositories) return json({ message: "Repository not in this installation" }, 422);
			const minted_token = `fake-installation-token-${++minted}`;
			grants.set(minted_token, { repositories, permissions: body.permissions ?? {} });
			return json({ token: minted_token, permissions: body.permissions }, 201);
		}
		const scope = grants.get(token);
		const byId = path.match(/^\/repositories\/(\d+)$/);
		if (byId) {
			const found = world.repos.find((r) => r.id === Number(byId[1]));
			if (!found || !scope?.repositories.has(`${found.owner}/${found.name}`)) return notFound();
			return json({ full_name: `${found.owner}/${found.name}` });
		}
		const match = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
		const fullName = match && `${match[1]}/${match[2]}`;
		const tail = match?.[3] ?? "";
		const repo = match && world.repos.find((r) => r.owner === match[1] && r.name === match[2]);
		if (match && tail === "/installation") {
			if (!app) return unauthorized();
			if (!repo) return notFound();
			const permissions = {
				...Object.fromEntries(
					["metadata", "contents", "issues", "pull_requests", "checks", "statuses"].map((p) => [p, "write"]),
				),
				...Object.fromEntries(["administration", "secrets", "actions", "environments"].map((p) => [p, "read"])),
			};
			return json({ id: world.installation, app_id: world.app.id, suspended_at: null, permissions });
		}
		if (!scope) return unauthorized();
		// An installation token reaches only its repositories, and writes only what it was granted.
		const writes = (permission: Permission) => scope.permissions[permission] === "write";
		const forbidden = () => json({ message: "Resource not accessible by integration" }, 403);

		if (path === "/graphql") {
			// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
			const { query, variables } = body as { query: string; variables: Record<string, any> };
			if (query.includes("viewer { login }")) return json({ data: { viewer: { login: `${world.app.slug}[bot]` } } });
			if (query.includes("markPullRequestReadyForReview")) {
				for (const repo of world.repos)
					for (const pull of repo.pulls)
						if (nodeId(repo, pull) === variables.id) {
							if (!scope.repositories.has(`${repo.owner}/${repo.name}`) || !writes("pull_requests"))
								return json({ errors: [{ type: "FORBIDDEN" }] });
							pull.draft = false;
							return json({ data: { markPullRequestReadyForReview: { clientMutationId: null } } });
						}
				return json({ errors: [{ type: "NOT_FOUND" }] });
			}
			// A pull request by node ID, or turning its auto-merge off.
			if (query.includes("node(id:") || query.includes("disablePullRequestAutoMerge(")) {
				for (const repo of world.repos)
					for (const pull of repo.pulls)
						if (nodeId(repo, pull) === variables.id) {
							if (!scope.repositories.has(`${repo.owner}/${repo.name}`))
								return json({ errors: [{ type: "NOT_FOUND" }] });
							// Linked issues need the token's issues permission, as GitHub's do.
							if (query.includes("closingIssuesReferences") && !scope.permissions.issues)
								return json({
									errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
								});
							if (query.includes("node(id:"))
								return json({
									data: {
										node: {
											number: pull.number,
											body: pull.body ?? "",
											author: pull.author
												? {
														login: pull.author,
														databaseId: world.users.find((user) => user.login === pull.author)?.id,
													}
												: null,
											repository: { nameWithOwner: `${repo.owner}/${repo.name}` },
											state: pull.merged ? "MERGED" : pull.closed ? "CLOSED" : "OPEN",
											baseRefName: pull.base ?? defaultOf(repo),
											headRefOid: headOf(repo, pull),
											headRefName: pull.branch,
											merged: !!pull.merged,
											mergeStateStatus: mergeState(pull),
											reviewDecision: pull.review,
											mergeQueueEntry: pull.queued ? { enqueuedAt: updatedAt } : null,
											labels: { nodes: (pull.labels ?? []).map((name) => ({ name })) },
											headRepository: pull.headDeleted ? null : { nameWithOwner: holderOf(repo, pull) },
											autoMergeRequest: autoMergeRequest(pull),
											closingIssuesReferences: {
												totalCount: (pull.closes ?? []).length,
												nodes: (pull.closes ?? []).map((number) => ({
													number,
													state: repo.issues.find((issue) => issue.number === number)?.closed ? "CLOSED" : "OPEN",
													repository: { nameWithOwner: `${repo.owner}/${repo.name}` },
												})),
											},
											reviewThreads: page(
												(pull.threads ?? []).map((thread) => ({
													isResolved: !!thread.resolved,
												})),
											),
										},
									},
								});
							if (!writes("pull_requests")) return json({ errors: [{ type: "FORBIDDEN" }] });
							// GitHub refuses a merged or closed PR's, though it still reports its auto-merge request.
							if (pull.merged || pull.closed)
								return json({
									errors: [{ message: "Can't disable auto-merge for this pull request." }],
								});
							if (!pull.landing)
								return json({
									errors: [{ message: "Auto-merge is not enabled for this pull request" }],
								});
							pull.landing = false;
							delete pull.autoMerge;
							return json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } });
						}
				return json({ errors: [{ type: "NOT_FOUND" }] });
			}
			const landing = query.match(/\b(enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest)\(/)?.[1];
			if (landing) {
				for (const repo of world.repos)
					for (const pull of repo.pulls)
						if (nodeId(repo, pull) === variables.id) {
							if (
								!scope.repositories.has(`${repo.owner}/${repo.name}`) ||
								!writes("contents") ||
								!writes("pull_requests")
							)
								return json({ errors: [{ type: "FORBIDDEN" }] });
							if (pull.closed) return json({ errors: [{ message: "Pull request is closed" }] });
							const headRefOid = headOf(repo, pull);
							if (variables.sha !== headRefOid)
								return json({ errors: [{ message: "Head sha didn't match expected head" }] });
							const ready = ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(mergeState(pull));
							if (landing === "enqueuePullRequest") {
								if (!repo.queue)
									return json({
										errors: [{ message: "Merge queue is not enabled for this branch" }],
									});
								if (pull.queued)
									return json({
										errors: [{ message: "Pull request is already in the merge queue" }],
									});
								if (!ready) return json({ errors: [{ message: "Pull request is not mergeable" }] });
								pull.queued = true;
							} else if (landing === "mergePullRequest") {
								if (!ready) return json({ errors: [{ message: "Pull Request is not mergeable" }] });
								pull.closed = pull.merged = true;
							} else {
								// A merge queue takes a ready pull request only through enqueueing it.
								if (repo.queue && ready) return json({ errors: [{ message: "Pull request is in clean status" }] });
								pull.landing = true;
								pull.autoMerge = {
									enabledAt: new Date().toISOString(),
									commitBody: typeof variables.body === "string" ? variables.body : "",
								};
								pull.timeline = [...(pull.timeline ?? []), { id: `AME_${nextEvent()}`, label: null }];
							}
							const mergeQueueEntry = pull.queued ? { pullRequest: { headRefOid } } : null;
							const pullRequest = {
								headRefOid,
								merged: !!pull.merged,
								mergeQueueEntry,
								autoMergeRequest: autoMergeRequest(pull),
							};
							return json({
								data: { [landing]: { clientMutationId: null, mergeQueueEntry, pullRequest } },
							});
						}
				return json({ errors: [{ type: "NOT_FOUND" }] });
			}
			const repo = world.repos.find(
				(r) => r.owner === variables.owner && r.name === (variables.name ?? variables.repo),
			);
			if (!repo || !scope.repositories.has(`${repo.owner}/${repo.name}`))
				return json({ errors: [{ type: "NOT_FOUND", message: "Not Found" }] });
			if (query.includes("collaborators(")) return collaborator(variables.login, roleOf(repo, variables.login) ?? 404);
			if (query.includes("query ClosedPulls(")) {
				const nodes = repo.pulls
					.filter((p) => p.closed && p.branch === variables.branch)
					.map((p) => ({
						...queueTarget(repo, p),
						state: p.merged ? "MERGED" : "CLOSED",
						baseRefName: p.base ?? defaultOf(repo),
						mergeCommit: p.mergeCommit ? { oid: p.mergeCommit } : null,
					}));
				return json({ data: { repository: { pullRequests: page(nodes) } } });
			}
			if (query.includes("query LandingComments(")) {
				const pull = repo.pulls.find((p) => p.number === variables.number)!;
				const comments = page(
					(pull.comments ?? []).map((c) => ({ author: actorOf(c.author), body: c.body, lastEditedAt: null })),
				);
				return json({ data: { repository: { pullRequest: { comments } } } });
			}
			if (query.includes("query QueueChecks(")) {
				const contexts = page(
					(repo.checkRuns ?? [])
						.filter((run) => run.head_sha === variables.oid && run.app === world.app.id)
						.map((run) => ({ name: run.name, checkSuite: { app: { slug: world.app.slug } } })),
				);
				return json({ data: { repository: { object: { statusCheckRollup: { contexts } } } } });
			}
			if (query.includes("query LandingBase(")) {
				const tip = repo.branches[variables.base.slice("refs/heads/".length)];
				const oid = variables.commit;
				const status = tip === oid ? "IDENTICAL" : mergeBaseOf(repo, tip, oid) === oid ? "BEHIND" : "DIVERGED";
				return json({ data: { repository: { ref: { compare: { status, headTarget: { oid } } } } } });
			}
			return json(graphql(repo, query, variables));
		}
		if (!repo || !scope.repositories.has(fullName!)) return notFound();

		if (tail === "") return json(restRepo(repo));
		const permission = tail.match(/^\/collaborators\/([^/]+)\/permission$/);
		if (permission) {
			const found = world.users.find((u) => u.login === permission[1]);
			const role = found && roleOf(repo, found.login);
			if (!found || !role) return notFound();
			// The legacy permission is the base role's; a custom role's is read here.
			const legacy = role === "admin" ? "admin" : ["maintain", "write"].includes(role) ? "write" : "read";
			return json({ user: { id: found.id }, permission: legacy, role_name: role });
		}
		const listed = tail.match(/^\/commits\/([0-9a-f]{40})$/)?.[1];
		if (listed && method === "GET") {
			const found = repo.commits[listed];
			if (!found) return notFound();
			return json({
				sha: listed,
				committer: found.committer ? { login: found.committer, type: actor(found.committer).__typename } : null,
			});
		}
		const trunk = `/${encodeURIComponent(defaultOf(repo))}`;
		if (tail === `/commits${trunk}`)
			return json({ sha: tipOf(repo), commit: { tree: { sha: repo.commits[tipOf(repo)]!.tree } } });
		// Read access sees whether classic protection is on and its required checks; the rest needs administration.
		if (tail === `/branches${trunk}` && method === "GET") {
			const checks = repo.protection?.required_status_checks;
			return json({
				name: defaultOf(repo),
				protection: repo.protection
					? {
							enabled: true,
							required_status_checks: {
								enforcement_level: checks ? "non_admins" : "off",
								contexts: checks?.contexts ?? [],
								checks: checks?.checks ?? [],
							},
						}
					: { enabled: false },
			});
		}
		// Any other branch has no classic protection.
		const other = /^\/branches\/([^/]+)$/.exec(tail);
		if (other && method === "GET") {
			const name = decodeURIComponent(other[1]!);
			return json({ name, protected: (repo.branchRules?.[name] ?? []).length > 0, protection: {} });
		}
		if (tail === `/branches${trunk}/protection` && method === "GET") {
			if (!scope.permissions.administration) return forbidden();
			return repo.protection ? json(repo.protection) : json({ message: "Branch not protected" }, 404);
		}
		const statuses = ["queued", "in_progress", "completed"];
		if (tail === "/check-runs" && method === "POST") {
			if (!writes("checks")) return forbidden();
			const known =
				typeof body.head_sha === "string" &&
				(repo.commits[body.head_sha] || repo.pulls.some((pull) => headOf(repo, pull) === body.head_sha));
			if (!statuses.includes(body.status) || (body.status === "completed") !== !!body.conclusion || !known)
				return json({ message: "Validation Failed" }, 422);
			repo.checkRuns ??= [];
			repo.checkRuns.push({
				name: body.name,
				head_sha: body.head_sha,
				conclusion: body.conclusion,
				status: body.status === "completed" ? undefined : body.status,
				details_url: body.details_url,
				app: world.app.id,
				output: body.output,
			});
			return json({ id: repo.checkRuns.length, name: body.name, head_sha: body.head_sha }, 201);
		}
		const checkRun = tail.match(/^\/check-runs\/(\d+)$/);
		if (checkRun && method === "PATCH") {
			if (!writes("checks")) return forbidden();
			const run = repo.checkRuns?.[Number(checkRun[1]) - 1];
			if (!run) return notFound();
			if (!statuses.includes(body.status) || (body.status === "completed") !== !!body.conclusion)
				return json({ message: "Validation Failed" }, 422);
			Object.assign(run, {
				conclusion: body.conclusion,
				status: body.status === "completed" ? undefined : body.status,
				details_url: body.details_url ?? run.details_url,
				output: body.output,
			});
			return json({ id: Number(checkRun[1]), name: run.name, head_sha: run.head_sha });
		}
		if (tail === "/actions/runs" && method === "GET") {
			if (!scope.permissions.actions) return forbidden();
			const sha = url.searchParams.get("head_sha");
			const branch = url.searchParams.get("branch");
			const workflow_runs = (repo.actionRuns ?? [])
				.filter((run) => (!sha || run.head_sha === sha) && (!branch || run.head_branch === branch))
				.map(({ jobs: _, ...run }) => run);
			return json({ total_count: workflow_runs.length, workflow_runs });
		}
		const actionRun = tail.match(/^\/actions\/runs\/(\d+)\/(jobs|cancel)$/);
		if (actionRun) {
			const run = repo.actionRuns?.find((item) => item.id === Number(actionRun[1]));
			if (!run) return notFound();
			if (actionRun[2] === "jobs" && method === "GET")
				return scope.permissions.actions
					? json({ total_count: run.jobs.length, jobs: run.jobs.map(({ log: _, ...job }) => job) })
					: forbidden();
			if (actionRun[2] === "cancel" && method === "POST") {
				if (!writes("actions")) return forbidden();
				if (run.status === "completed")
					return json({ message: "Cannot cancel a workflow run that is completed." }, 409);
				run.status = "completed";
				run.conclusion = "cancelled";
				return json({}, 202);
			}
		}
		const jobLog = tail.match(/^\/actions\/jobs\/(\d+)\/logs$/);
		if (jobLog && method === "GET") {
			if (!scope.permissions.actions) return forbidden();
			const job = (repo.actionRuns ?? []).flatMap((run) => run.jobs).find((item) => item.id === Number(jobLog[1]));
			return job?.log === undefined ? notFound() : new Response(job.log);
		}
		const conditionalJson = (payload: unknown) => {
			const encoded = JSON.stringify(payload);
			const etag = `W/"${sha1(encoded)}"`;
			if (request.headers.get("if-none-match") === etag)
				return new Response(null, { status: 304, headers: { ETag: etag } });
			return new Response(encoded, {
				status: 200,
				headers: { "Content-Type": "application/json", ETag: etag },
			});
		};
		const runs = tail.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/);
		if (runs && method === "GET") {
			if (!scope.permissions.checks) return forbidden();
			const name = url.searchParams.get("check_name");
			const app = url.searchParams.get("app_id");
			const toRest = (run: NonNullable<Pull["runs"]>[number]) => ({
				name: run.name,
				head_sha: runs[1],
				status: run.conclusion === "PENDING" ? "in_progress" : "completed",
				conclusion: run.conclusion === "PENDING" ? null : run.conclusion.toLowerCase(),
				details_url: run.url,
				app: { id: run.app ?? ACTIONS_APP },
				check_suite: run.suite !== undefined ? { id: run.suite } : null,
			});
			const commitFound = (repo.commitRuns?.[runs[1]] ?? []).filter((run) => !run.context).map(toRest);
			const found = repo.pulls.flatMap((pull) =>
				(pull.runs ?? []).filter((run) => !run.context && (run.commit ?? headOf(repo, pull)) === runs[1]).map(toRest),
			);
			// The App's own runs, newest first as `filter=latest` keeps one per name.
			const written = (repo.checkRuns ?? [])
				.filter((run) => run.head_sha === runs[1])
				.reverse()
				.filter((run, i, all) => all.findIndex((other) => other.name === run.name) === i)
				.map((run) => ({
					...run,
					status: run.status ?? "completed",
					app: { id: run.app },
				}));
			const check_runs = [...written, ...commitFound, ...found]
				.map((run, index) => ({ ...run, id: index + 1 }))
				.filter((run) => (!name || run.name === name) && (!app || String(run.app.id) === app));
			return conditionalJson({ total_count: check_runs.length, check_runs });
		}
		const commitStatus = tail.match(/^\/commits\/([0-9a-f]{40})\/status$/);
		if (commitStatus && method === "GET") {
			if (!scope.permissions.statuses) return forbidden();
			const all = [
				...(repo.commitRuns?.[commitStatus[1]] ?? []),
				...repo.pulls.flatMap((pull) =>
					(pull.runs ?? []).filter((run) => (run.commit ?? headOf(repo, pull)) === commitStatus[1]),
				),
			]
				.filter((run) => run.context)
				.map((run) => ({
					context: run.name,
					state: run.conclusion.toLowerCase(),
					target_url: run.url,
					created_at: updatedAt,
				}));
			const state = all.some((item) => item.state === "failure" || item.state === "error")
				? "failure"
				: all.length === 0 || all.some((item) => item.state === "pending")
					? "pending"
					: "success";
			return conditionalJson({ state, statuses: all });
		}
		if (tail === `/rules/branches${trunk}` && method === "GET") {
			const contexts = (repo.required ?? []).map((context) => ({ context }));
			return json([
				...(contexts.length
					? [
							{
								type: "required_status_checks",
								ruleset_id: 1,
								parameters: { required_status_checks: contexts },
							},
						]
					: []),
				...(repo.rules ?? []),
			]);
		}
		const otherRules = /^\/rules\/branches\/([^/]+)$/.exec(tail);
		if (otherRules && method === "GET") return json(repo.branchRules?.[decodeURIComponent(otherRules[1]!)] ?? []);
		const ruleset = /^\/rulesets\/(\d+)$/.exec(tail);
		if (ruleset && method === "GET") {
			const id = Number(ruleset[1]);
			return json({
				id,
				...(repo.rulesets?.[id] ?? { name: `ruleset ${id}`, current_user_can_bypass: "always" }),
			});
		}
		if (tail.startsWith(`/git/trees/${treeOf(repo)}`) && method === "GET") return json(tree(repo));
		// Upstream branches: those the world lists, and those of its pull requests that are not on a fork.
		const upstream = (name: string) => {
			const pull = upstreamPulls(repo).find((p) => p.branch === name);
			return repo.branches[name] ?? (pull ? headOf(repo, pull) : null);
		};
		const git = gitData(repo, upstream, tail, method);
		if (git) return git;
		if (tail === "/pulls" && method === "GET") {
			const head = url.searchParams.get("head");
			const state = url.searchParams.get("state") ?? "open";
			const found = repo.pulls.filter((pull) => {
				const owner = headRepo(repo, pull).owner.login;
				return (state === "all" || state === (pull.closed ? "closed" : "open")) && `${owner}:${pull.branch}` === head;
			});
			// Newest first, as GitHub lists them.
			return json(found.reverse().map((pull) => restPull(repo, pull)));
		}
		if (tail === "/pulls" && method === "POST") {
			if (!writes("pull_requests")) return forbidden();
			const [prefix, qualified] = String(body.head).split(":");
			const owner = qualified === undefined ? repo.owner : prefix;
			const branch = qualified ?? prefix;
			if (owner !== repo.owner || !branch || body.base !== defaultOf(repo) || !upstream(branch))
				return json({ message: "Validation Failed: head is invalid" }, 422);
			if (repo.pulls.some((pull) => !pull.closed && !pull.contributor && pull.branch === branch))
				return json({ message: `A pull request already exists for ${body.head}.` }, 422);
			const pull: Pull = {
				number: Math.max(0, ...repo.issues.map((i) => i.number), ...repo.pulls.map((p) => p.number)) + 1,
				title: body.title,
				author: `${world.app.slug}[bot]`,
				body: body.body,
				branch,
				draft: !!body.draft,
				checks: null,
				review: null,
				createdAt: Date.now(),
			};
			repo.pulls.push(pull);
			return json(restPull(repo, pull), 201);
		}
		const item = tail.match(/^\/(issues|pulls)\/(\d+)$/);
		if (item) {
			const list: Issue[] = item[1] === "pulls" ? repo.pulls : repo.issues;
			const found = list.find((i) => String(i.number) === item[2]);
			if (!found) return notFound();
			if (item[1] === "issues") {
				if (method === "PATCH") {
					if (!writes("issues")) return forbidden();
					if (body.state === "closed") {
						found.closed = true;
						found.reason = typeof body.state_reason === "string" ? body.state_reason : "completed";
					}
				}
				return json({ number: found.number, title: found.title, state: found.closed ? "closed" : "open" });
			}
			const pull = found as Pull;
			if (method === "PATCH") {
				if (!writes("pull_requests")) return forbidden();
				if (typeof body.title === "string") pull.title = body.title;
				if (typeof body.body === "string") pull.body = body.body;
				if (body.state === "closed") {
					pull.closed = true;
					pull.landing = pull.queued = false;
					pull.autoMerge = undefined;
				}
			}
			return json(restPull(repo, pull));
		}
		// The files a pull request changes against its base's tip, one page of up to 100.
		const changed = tail.match(/^\/pulls\/(\d+)\/files$/);
		if (changed && method === "GET") {
			const pull = repo.pulls.find((p) => String(p.number) === changed[1]);
			if (!pull) return notFound();
			const tree = (sha: string | undefined) => (sha ? filesOf(repo, repo.commits[sha]?.tree ?? "") : {});
			const before = tree(repo.branches[pull.base ?? defaultOf(repo)]);
			const after = tree(headOf(repo, pull));
			const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
				.filter((path) => before[path] !== after[path])
				.sort();
			const at = Number(url.searchParams.get("page") ?? 1);
			const size = Number(url.searchParams.get("per_page") ?? 30);
			return json(paths.slice((at - 1) * size, at * size).map((filename) => ({ filename })));
		}
		const merge = tail.match(/^\/pulls\/(\d+)\/merge$/);
		if (merge && method === "PUT") {
			if (!writes("contents")) return forbidden();
			const pull = repo.pulls.find((p) => String(p.number) === merge[1]);
			if (!pull) return notFound();
			if (pull.closed) return json({ message: "Pull Request is not open" }, 405);
			const refused = pull.mergeRefusals?.shift();
			if (refused) return json({ message: refused.message }, refused.status);
			if (body.sha !== headOf(repo, pull)) return json({ message: "Head branch was modified" }, 409);
			const methods = { merge: "Merge commits", squash: "Squash merges", rebase: "Rebase merges" } as const;
			const merging = (body.merge_method ?? "merge") as keyof typeof methods;
			if (!methodsOf(repo).includes(merging))
				return json({ message: `${methods[merging]} are not allowed on this repository.` }, 405);
			if (pull.merge !== "CLEAN") return json({ message: "Pull Request is not mergeable" }, 405);
			pull.closed = true;
			pull.merged = true;
			pull.landing = pull.queued = false;
			pull.autoMerge = undefined;
			if (pull.squash) repo.branches[pull.base ?? defaultOf(repo)] = pull.squash;
			pull.mergeCommit = pull.squash ?? commitOf(repo);
			return json({
				sha: pull.mergeCommit,
				merged: true,
				message: "Pull Request successfully merged",
			});
		}
		const comment = tail.match(/^\/issues\/(\d+)\/comments$/);
		if (comment && method === "GET") {
			const item = [...repo.pulls, ...repo.issues].find((i) => String(i.number) === comment[1]);
			if (!item) return notFound();
			const bot = `${world.app.slug}[bot]`;
			const page = Number(url.searchParams.get("page") ?? 1);
			const size = Number(url.searchParams.get("per_page") ?? 30);
			return json(
				(item.comments ?? [])
					.map((c, i) => ({
						id: item.number * 1000 + i,
						body: c.body,
						user: { login: c.author },
						performed_via_github_app: c.author === bot ? { id: world.app.id } : null,
					}))
					.slice((page - 1) * size, page * size),
			);
		}
		if (comment && method === "POST") {
			if (!writes("issues") && !writes("pull_requests")) return forbidden();
			const item = [...repo.pulls, ...repo.issues].find((i) => String(i.number) === comment[1]);
			if (!item) return notFound();
			const added: Comment = {
				author: `${world.app.slug}[bot]`,
				body: String(body.body),
				at: new Date().toISOString(),
			};
			item.comments = [...(item.comments ?? []), added];
			return json({ body: added.body, user: { login: added.author } }, 201);
		}
		const labels = tail.match(/^\/issues\/(\d+)\/labels(?:\/([^/]+))?$/);
		if (labels && (method === "POST" || method === "DELETE")) {
			if (!writes("issues")) return forbidden();
			const pull = repo.pulls.find((p) => String(p.number) === labels[1]);
			if (!pull) return notFound();
			const current = pull.labels ?? [];
			if (method === "POST" && !labels[2]) {
				for (const name of body.labels as string[]) {
					if (!current.includes(name)) current.push(name);
					pull.timeline = [...(pull.timeline ?? []), { id: `LE_${nextEvent()}`, label: name }];
				}
				pull.labels = current;
				return json(current.map((name) => ({ name })));
			}
			const name = labels[2] && decodeURIComponent(labels[2]);
			if (method !== "DELETE" || !name) return missing(method, request.url);
			if (!current.includes(name)) return json({ message: "Label does not exist" }, 404);
			pull.labels = current.filter((label) => label !== name);
			return json(pull.labels.map((label) => ({ name: label })));
		}
		// A head's diff from its merge base with a base branch, as the landing review check reads it.
		const branchCompare = tail.match(/^\/compare\/([^./][^/]*?)\.\.\.([0-9a-f]{40})$/);
		if (branchCompare && !/^[0-9a-f]{40}$/.test(branchCompare[1]!) && method === "GET") {
			const tip = repo.branches[decodeURIComponent(branchCompare[1]!)];
			const head = branchCompare[2]!;
			if (!tip || !repo.commits[head]) return notFound();
			const base = mergeBaseOf(repo, tip, head);
			const tree = (sha: string | undefined) => (sha ? filesOf(repo, repo.commits[sha]?.tree ?? "") : {});
			const [before, after] = [tree(base), tree(head)];
			const files = [...new Set([...Object.keys(before), ...Object.keys(after)])]
				.filter((path) => before[path] !== after[path])
				.sort()
				.map((filename) => ({ filename }));
			return json({ merge_base_commit: base ? { sha: base } : null, files });
		}
		const compare = tail.match(/^\/compare\/([0-9a-f]{40})\.\.\.([^/]+)$/);
		if (compare && method === "GET") {
			const from = compare[1]!;
			const base = compare[2] === encodeURIComponent(defaultOf(repo)) ? tipOf(repo) : compare[2]!;
			if (!repo.commits[from] || !repo.commits[base]) return notFound();
			const ancestors = (tip: string, seen = new Set<string>()): Set<string> => {
				if (seen.has(tip)) return seen;
				seen.add(tip);
				for (const parent of repo.commits[tip]?.parents ?? []) ancestors(parent, seen);
				return seen;
			};
			const reaches = (sha: string, target: string) => ancestors(sha).has(target);
			const status =
				from === base ? "identical" : reaches(base, from) ? "ahead" : reaches(from, base) ? "behind" : "diverged";
			// The nearest common ancestor: one no other common ancestor descends from.
			const common = [...ancestors(from)].filter((sha) => ancestors(base).has(sha));
			const nearest = common.find((sha) => !common.some((other) => other !== sha && reaches(other, sha)));
			return json({ status, merge_base_commit: nearest ? { sha: nearest } : null });
		}
		// A file at a commit or branch, the default branch's by default.
		if (tail.startsWith("/contents/")) {
			const path = decodeURIComponent(tail.slice("/contents/".length));
			const ref = url.searchParams.get("ref") ?? defaultOf(repo);
			const tree = repo.commits[repo.commits[ref] ? ref : (upstream(ref) ?? "")]?.tree;
			if (!tree) return json({ message: `No commit found for the ref ${ref}` }, 404);
			return path in filesOf(repo, tree) ? json({ type: "file", path }) : notFound();
		}
		return missing(method, request.url);
	};

	/** Git's database API reads on one repository's `branches` and object store; null when `tail` is not one. */
	function gitData(network: Repo, branchOf: (name: string) => string | null, tail: string, method: string) {
		if (!tail.startsWith("/git/") || method !== "GET") return null;
		const ref = tail.match(/^\/git\/refs?\/heads\/(.+)$/)?.[1];
		if (ref) {
			const branch = decodeURIComponent(ref);
			const sha = branchOf(branch);
			return sha ? json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } }) : notFound();
		}
		const commit = tail.match(/^\/git\/commits\/([0-9a-f]{40})$/)?.[1];
		if (commit) {
			const found = network.commits[commit];
			if (!found) return notFound();
			return json({
				sha: commit,
				message: found.message,
				tree: { sha: found.tree },
				parents: found.parents.map((sha) => ({ sha })),
			});
		}
		// Every tree but the default branch's first one, which the caller answers, is empty.
		const treeId = tail.match(/^\/git\/trees\/([0-9a-f]{40})$/)?.[1];
		if (treeId && Object.values(network.commits).some((c) => c.tree === treeId))
			return json({ sha: treeId, truncated: false, tree: [] });
		return null;
	}
}
