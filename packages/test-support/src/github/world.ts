// The in-memory world the fake answers from, and what every domain derives from it.

import { createHash } from "node:crypto";

type User = { id: number; login: string; name: string; email: string };
/** A comment or review thread reply; a null author is a deleted account. */
export type Comment = { author: string | null; body: string; at: string };
type Issue = {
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
type Thread = { path: string; line: number | null; resolved?: boolean; outdated?: boolean; comments: Comment[] };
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
	/**
	 * What the maintainer's passing `quest review` status on the head of a writer's PR attests, after `Review: passed`:
	 * no `Ask first` gate tripped by default, or null for a head without one.
	 */
	reviewed?: string | null;
	/** A contributor's PR nobody picked: by default the maintainer's comment picks its head, as `quest pr land` posts it. */
	unpicked?: boolean;
	/** The pushes of its branch, newest first; by default its author created it at its head. */
	pushes?: { type: string; before: string; after: string; by: string }[];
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
	autoMerge?: { enabledAt: string; commitBody: string; enabledBy?: { login: string; __typename: string } | null };
	/** A fork's head branch accepts pushes from the upstream's maintainers. */
	maintainerCanModify?: boolean;
};
type Commit = {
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

export const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
/** The Git object ID of a file's content. */
export const blob = (content: string | Uint8Array) => {
	const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
};
/** The default branch's first commit, whose tree is `files`. Objects derive from the ID, which a rename keeps. */
export const commitOf = (repo: Repo) => sha1(`commit ${repo.id}`);
export const treeOf = (repo: Repo) => sha1(`tree ${repo.id}`);
export const defaultOf = (repo: Repo) => repo.defaultBranch ?? "main";
export const methodsOf = (repo: Repo) => repo.mergeMethods ?? ["merge", "squash", "rebase"];
/** The default branch's commit. */
export const tipOf = (repo: Repo) => repo.branches[defaultOf(repo)] ?? commitOf(repo);
/** A login's role: its listed one, else maintain or write as `maintainers` and `writers` say, else read. */
export const roleOf = (repo: Repo, login: string) =>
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
export const updatedAt = "2026-10-20T12:00:00Z";
export const nodeId = (repo: Repo, pull: Pull) => `PR_${databaseId(repo, pull.number)}`;
// The open pull requests whose branch is on the upstream itself.
const upstreamPulls = (repo: Repo) => repo.pulls.filter((pull) => !pull.closed && !pull.contributor);

export const actor = (login: string) => ({ __typename: login.endsWith("[bot]") ? "Bot" : "User", login });

export const page = <T>(nodes: T[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });

/** The repository holding a pull request's head branch, as `owner/name`. */
export const holderOf = (repo: Repo, pull: Pull) => `${pull.contributor ?? repo.owner}/${repo.name}`;

/** An account as GraphQL names it: a bot without its `[bot]` suffix. */
export const actorOf = (login: string | null) =>
	login === null
		? null
		: login.endsWith("[bot]")
			? { __typename: "Bot", login: login.slice(0, -5) }
			: { __typename: "User", login };

/** Give the default branch's commit, and every branch tip the world names without one, a commit. */
export function connect(repo: Repo) {
	const main = commitOf(repo);
	repo.commits[main] ??= { parents: [], tree: treeOf(repo), message: "Initial commit" };
	const tips = [...Object.values(repo.branches), ...repo.pulls.map((pull) => headOf(repo, pull))];
	for (const tip of tips) repo.commits[tip] ??= { parents: [main], tree: treeOf(repo), message: "Work" };
}

/** An upstream branch's commit: one the world lists, or one of its pull requests that is not on a fork. */
export const upstream = (repo: Repo, name: string) => {
	const pull = upstreamPulls(repo).find((p) => p.branch === name);
	return repo.branches[name] ?? (pull ? headOf(repo, pull) : null);
};
