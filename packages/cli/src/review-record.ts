// `quest review` posts each run to Kixel Quest and attests it with a `quest review` commit status on GitHub, on its
// branch's open PR. The readers below parse the PR body's `## Review` record earlier versions wrote.
import {
	type Repository,
	type FindingOutcome,
	REVIEW_MARK,
	type CarriedRun,
	type ReviewedRun,
	type ReviewUpload,
	type RunOutcome,
	type SeatRole,
	outcomeKey,
	parseOutcomesRefused,
	parseReviews,
	reviewSection,
} from "@kixel-ai/quest-core/core";
import { recorded } from "./models-record";
import { type ClaimDependencies, ensure, same } from "./claims";
import { landedHeads, openPullRequests, pullsFrom } from "@kixel-ai/quest-core/github/claims";
import {
	CLOCK_SKEW,
	GitHub,
	GitHubGraphQLError,
	type ObjectValue,
	link,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-core/github/client";
import { authorAccess } from "@kixel-ai/quest-core/github/signals";
import {
	type Attested,
	REVIEW_CONTEXT,
	type Security,
	type WriterComment,
	attestation,
	bodyDigest,
	carriedReview,
	flaggedDecisions,
	reviewTarget,
	securityFinding,
	writerComments,
} from "@kixel-ai/quest-core/github/review-trust";
import { GitError, git } from "./git";
import { version } from "./version";
import type { Fork } from "./sessions";
import { contains } from "./land";
import { pullRequest, remoteRepository, requireRemote } from "./github";
import { type ForgeDependencies, KixelQuest } from "./forge";
import { ingestTarget, kixelUrl, requireToken, tokenFor } from "./tokens";
import {
	type Contributor,
	type Finding,
	type IdentifiedPull,
	type PostedOn,
	type PostingCheck,
	type PullModels,
	type Reviewed,
	type Round,
	SEVERITIES,
	type Tally,
	ReviewInputError,
	openFindings,
	parseBase,
} from "./review";

/** The name a PR body's review record gives each reviewer's CLI. */
export const HARNESSES: Record<Round["reviewer"], string> = {
	claude: "Claude Code",
	codex: "Codex",
	agy: "Antigravity",
};

/** A tally's counts, as the record's `Rounds:` line writes them. */
export interface Counts {
	rounds: number;
	/** The first round's findings, null when the tally began before rounds kept them. */
	first: Tally["findings"] | null;
	findings: Tally["findings"];
	fixed: number;
	refuted: number;
	/** Findings the maintainer accepted, or open ones of a merged PR's last all-low round, which the review rule once settled before merge. */
	settled: number;
	open: number;
}

/** Findings as their total, then each severity found, such as `3 (high 1, low 2)`. */
export function severityText(findings: Tally["findings"]): string {
	const total = SEVERITIES.reduce((sum, severity) => sum + findings[severity], 0);
	const severities = SEVERITIES.filter((severity) => findings[severity] > 0)
		.map((severity) => `${severity} ${findings[severity]}`)
		.join(", ");
	return `${total}${severities && ` (${severities})`}`;
}

/** The counts as the record's `Rounds:` line ends, after the rounds. */
export function findingsText(counts: Omit<Counts, "rounds">): string {
	return `${counts.first === null ? "" : `first round ${severityText(counts.first)}; `}findings ${severityText(counts.findings)}: fixed ${counts.fixed}, refuted ${counts.refuted}${counts.settled > 0 ? `, settled ${counts.settled}` : ""}, open ${counts.open}`;
}

/** A tally's counts, where a finding neither fixed nor refuted is open. */
const counted = ({ first, ...tally }: Tally): Counts => ({
	...tally,
	first: first ?? null,
	settled: 0,
	open: SEVERITIES.reduce((sum, severity) => sum + tally.findings[severity], 0) - tally.fixed - tally.refuted,
});

/** What a PR body's `## Review` record says of one reviewer, as `reviewRecord` writes it. */
export interface ReviewSummary {
	/** The reviewer's harness as the record names it, such as `Codex`. */
	harness: string;
	model: string;
	effort: string;
	/** Its seat: the pick, the shadow one effort away that gates nothing, or a multi-seat level's second or third. */
	seat: SeatRole;
	/** Its sessions the record names, which a body names only its latest of; its round, null when the latest run left it out. */
	sessions: string[];
	round: number | null;
	/** Null when the latest run left it out, or on a record written before rounds were scored. */
	score: number | null;
	/** Its findings across every round on the branch, null on a record written before tallies. */
	tally: Counts | null;
	/** The severity of each finding its latest round left open. */
	open: Tally["findings"];
}

/**
 * The reviewer sessions `body`'s `## Review` record names, read from its `Session:` lines alone, so a record whose
 * other lines this version cannot parse, as one a newer `quest review` wrote, still names them.
 */
export function reviewSessions(body: string): string[] {
	const section = reviewSection(body);
	if (!section) return [];
	const all = body.slice(section.start, section.end);
	const at = all.indexOf(REVIEW_MARK);
	if (at < 0) return [];
	return [...all.slice(at).matchAll(/^- Session: (`+) ?(.*?) ?\1(?:, round \d+)?\r?$/gm)].map((found) => found[2]!);
}

/**
 * Each reviewer's latest round `body`'s `## Review` section records, or none when `quest review` wrote none
 * there, as for an older low head's record or a section with only the land fixer's fixes.
 */
export function parseReview(body: string): ReviewSummary[] {
	const section = reviewSection(body);
	if (!section) return [];
	const all = body.slice(section.start, section.end);
	const at = all.indexOf(REVIEW_MARK);
	if (at < 0) return [];
	// Findings the maintainer accepted are settled, not open.
	const accepted = /^- Accepted by the maintainer: /m.test(all);
	// Each reviewer's block starts at its Reviewer line.
	const blocks = all
		.slice(at)
		.split(/^(?=- Reviewer: )/m)
		.slice(1);
	return blocks.map((text) => {
		const match = (pattern: RegExp) => {
			const found = pattern.exec(text);
			if (!found) throw new Error(`the ## Review record has no line matching ${pattern.source}`);
			return found;
		};
		const reviewer = match(/^- Reviewer: (.+?), (\S+), (\S+) effort(?:(, shadow)|(, second))?\r?$/m);
		const counts = parseCounts(text);
		const tally =
			accepted && counts !== null ? { ...counts, settled: counts.settled + counts.open, open: 0 } : counts;
		// A reviewer the latest run left out has its tally, and its session with no round once tallies name it.
		const session =
			tally !== null && !/^- Session: /m.test(text)
				? null
				: match(
						tally === null
							? /^- Session: (`+) ?(.*?) ?\1, round (\d+)\r?$/m
							: /^- Session: (`+) ?(.*?) ?\1(?:, round (\d+))?\r?$/m,
					);
		const score = /^- Score: (\d+)\/10,/m.exec(text);
		const open = { high: 0, medium: 0, low: 0 };
		if (!accepted)
			for (const [, severity] of text.matchAll(/^  - (High|Medium|Low), /gm))
				open[severity!.toLowerCase() as keyof typeof open]++;
		return {
			harness: reviewer[1]!,
			model: reviewer[2]!,
			effort: reviewer[3]!,
			seat: reviewer[4] !== undefined ? "shadow" : reviewer[5] !== undefined ? "second" : "pick",
			sessions: session ? [session[2]!] : [],
			round: session?.[3] === undefined ? null : Number(session[3]),
			score: score ? Number(score[1]) : null,
			tally,
			open,
		};
	});
}

/** A block's `Rounds:` line, or null without one; malformed or inconsistent counts fail. */
function parseCounts(text: string): Counts | null {
	const line = /^- Rounds: (.*?)\r?$/m.exec(text);
	if (!line) return null;
	const found =
		/^(\d+); (?:first round (\d+)(?: \(([^)]*)\))?; )?findings (\d+)(?: \(([^)]*)\))?: fixed (\d+), refuted (\d+)(?:, settled (\d+))?, open (\d+)$/.exec(
			line[1]!,
		);
	const malformed = () => new Error(`the ## Review record's Rounds line is malformed: ${line[1]}`);
	if (!found) throw malformed();
	// Each severity's count, checked against the total the line states.
	const severities = (total: string, list: string | undefined) => {
		const findings = { high: 0, medium: 0, low: 0 };
		for (const part of list?.split(", ") ?? []) {
			const [severity, count] = part.split(" ");
			if (!SEVERITIES.includes(severity as keyof typeof findings) || !/^\d+$/.test(count ?? ""))
				throw malformed();
			findings[severity as keyof typeof findings] = Number(count);
		}
		if (SEVERITIES.reduce((sum, severity) => sum + findings[severity], 0) !== Number(total))
			throw new Error(`the ## Review record's Rounds line does not add up: ${line[1]}`);
		return findings;
	};
	const findings = severities(found[4]!, found[5]);
	const counts = {
		rounds: Number(found[1]),
		first: found[2] === undefined ? null : severities(found[2], found[3]),
		findings,
		fixed: Number(found[6]),
		refuted: Number(found[7]),
		settled: Number(found[8] ?? 0),
		open: Number(found[9]),
	};
	if (counts.fixed + counts.refuted + counts.settled + counts.open !== Number(found[4]))
		throw new Error(`the ## Review record's Rounds line does not add up: ${line[1]}`);
	return counts;
}

/**
 * Whether a run passed its head: no finding open, including a reviewer's the run left out, past those the tiebreaker
 * closed, and no tiebreaker hand-back; or the maintainer accepted them.
 */
export const passed = ({
	rounds,
	tallies,
	accepted,
	tiebreak,
	partial,
}: Pick<Reviewed, "partial" | "rounds" | "tallies" | "accepted" | "tiebreak">) =>
	!partial &&
	rounds.length > 0 &&
	(accepted !== undefined ||
		(tiebreak?.decide !== true &&
			rounds.every((round) => openFindings(round).length === 0) &&
			tallies.every((tally) => counted(tally).open === 0)));

/**
 * Where a run's record went: the PR it was posted for, and why its status was not set, skipped for a token that cannot
 * push, whose status would count for nothing, else refused; or why nothing was posted.
 */
export type Recorded =
	| {
			url: string;
			status?: Unattested | Superseded;
			/** Why nothing was posted, so the status alone records the run. */
			post?: { skipped: string };
			/** The fork when the PR is its own rather than upstream's. */
			fork?: Fork;
			/** The outcomes left out of the post, for repositories Kixel Quest does not serve, to keep for a later one. */
			left?: FindingOutcome[];
	  }
	| { skipped: string };

/** Why `quest review` set no status on the head it recorded. */
type Unattested = { skipped: string } | { refused: string };

/** A `quest review` commit status as GitHub lists it. */
type ReviewStatus = {
	id: number;
	node_id: string;
	state: string;
	description: string | null;
	target_url: string | null;
	created_at: string;
};

/** A GitHub commit status's numeric ID, used to compare writes. */
function statusId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("GitHub returned a review status without a valid numeric ID");
	return value;
}

/** Why a passing run stored on Kixel Quest set no success: a newer `quest review` status on its head governs it. */
type Superseded = { superseded: string };

/** Why a status was not set, or null when it was. */
const unattested = (status: Unattested | { id: number }): Unattested | null => ("id" in status ? null : status);

/** A single PR to size, review and attest, regardless of how it was selected. */
type ReviewPull = {
	url: string;
	/** The base repository as lowercase `owner/repo`, and the PR's number, as Kixel Quest names it. */
	repository: string;
	/** The base repository's GitHub ID. */
	repositoryId: number;
	number: number;
	/** The PR's base branch. */
	base: string;
	/** A fallback PR on the head fork, a private repository isolated from its public parent, or the usual upstream. */
	location: "fork" | "isolated" | "upstream";
	/** Whether the GitHub token can push to the PR's base repository, or null when GitHub omitted permissions. */
	canPush: boolean | null;
	/** GitHub on the person's token, for the land gate's own reads. */
	reader: GitHub;
	/** The PR's body as it is now. */
	body(): Promise<string>;
	/** The tip of the PR's base branch on GitHub; null when GitHub does not name it. */
	baseTip: string | null;
	/** The merge base GitHub finds for `head` with the PR's base, as the land gate binds the status to; null when it cannot compare them. */
	mergeBase(head: string): Promise<string | null>;
	/** The PR author as the forge shows them now, with their push access; throws where the forge does not say. */
	author(): Promise<{ login: string; writer: boolean; body: string }>;
	/** Set the `quest review` status on `head`, for its diff from the merge base `from`, returning its id, or say why not. */
	attest(status: {
		head: string;
		from: string;
		state: "success" | "failure";
		description: string;
		/** Run before GitHub is asked again, as after a rate-limit wait; throwing stops the write. */
		resend?: () => Promise<void>;
		/** This very write, found stored after a failure that may have hidden it; null when it is not. */
		landed?: (started: number) => Promise<ReviewStatus | null>;
	}): Promise<Unattested | { id: number; node: string }>;
	/** The id of the newest `quest review` status GitHub lists on `head` for its diff from the merge base `from`; null when it lists none. */
	newest(head: string, from: string): Promise<number | null>;
	/** The newest `quest review` status GitHub lists on `head` for any diff, which the one context shows; null when it lists none. */
	latest(head: string): Promise<ReviewStatus | null>;
};

const PREFLIGHT = `query ReviewPreflight($owner: String!, $name: String!, $number: Int!, $pull: Boolean!, $ref: String!, $branch: Boolean!) {
	repository(owner: $owner, name: $name) {
		databaseId owner { login } name viewerPermission isPrivate isFork
		parent { owner { login } name isPrivate }
		ref(qualifiedName: $ref) @include(if: $branch) { target { oid } }
		pullRequest(number: $number) @include(if: $pull) {
			number state body author { __typename login } authorAssociation
			headRefName headRefOid baseRefName baseRef { target { oid } }
		}
	}
}`;

function notFound(error: unknown) {
	return error instanceof GitHubGraphQLError && error.types.length === 1 && error.types[0] === "NOT_FOUND";
}

/** Resolve fresh permissions and the selected ref together, following only parents that keep quests. */
async function reviewRemote(top: string, name: string, deps: ClaimDependencies, selection: number | string) {
	const remote = requireRemote(top, name);
	const fetched = remoteRepository(remote).repository;
	if (!fetched) return null;
	const client = new GitHub(deps.github());
	const read = async ({ owner, repo }: Repository, pull = typeof selection === "number") => {
		const query = (include: boolean) =>
			client.graphql(PREFLIGHT, {
				owner,
				name: repo,
				pull: include,
				number: typeof selection === "number" ? selection : 0,
				branch: typeof selection === "string",
				ref: `refs/heads/${selection}`,
			});
		// A number on the upstream need not exist on the fork. GitHub rejects the entire query in that case.
		const data = await query(pull).catch((error: unknown) => {
			if (pull && notFound(error)) return query(false);
			throw error;
		});
		const info = object(data.repository);
		const repository = (node: ObjectValue) => ({
			owner: string(object(node.owner).login),
			repo: string(node.name),
		});
		const id = info.databaseId;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
			throw new Error(`GitHub names no ID for ${owner}/${repo}`);
		const parent = info.isFork === true && info.parent != null ? object(info.parent) : null;
		const pr = info.pullRequest == null ? null : object(info.pullRequest);
		const ref = pr ? pr.baseRef : info.ref;
		return {
			repository: repository(info),
			id,
			pr,
			tip: ref == null ? null : string(object(object(ref).target).oid),
			parent: parent && repository(parent),
			isolated: info.isPrivate === true && parent !== null && parent.isPrivate !== true,
			push:
				info.viewerPermission == null
					? null
					: ["ADMIN", "MAINTAIN", "WRITE"].includes(string(info.viewerPermission)),
		};
	};
	const pushed = remoteRepository(remote, true).repository;
	// The remote's fetch URL determines the base even when it pushes to a private fork.
	const self = await read(fetched);
	const head = pushed && !same(pushed, self.repository) ? await read(pushed, false) : self;
	let up = self;
	while (up.parent && !up.isolated) {
		const data = await client
			.graphql(
				`query QuestParent($owner:String!, $repo:String!) {
			repository(owner:$owner,name:$repo) { object(expression:"HEAD:quest/README.md") { oid } }
		}`,
				{ ...up.parent },
			)
			.catch((error: unknown) => {
				if (notFound(error)) return null;
				throw error;
			});
		if (data === null || data.repository === null || object(data.repository).object === null) break;
		up = await read(up.parent);
	}
	return { client, remote: name, fetched: self.repository, head, up };
}

type GitHubRemote = NonNullable<Awaited<ReturnType<typeof reviewRemote>>>;

async function snapshot(client: GitHub, repository: Repository, number: number): Promise<ObjectValue> {
	const data = await client.graphql(
		`query ReviewPull($owner:String!, $repo:String!, $number:Int!) {
		repository(owner:$owner, name:$repo) {
			nameWithOwner
			pullRequest(number:$number) {
				number state body author { __typename login } authorAssociation
				headRefOid baseRefName mergeCommit { oid }
			}
		}
	}`,
		{ ...repository, number },
	);
	const repo = object(data.repository);
	const pull = object(repo.pullRequest);
	const name = `${repository.owner}/${repository.repo}`;
	if (pull.number !== number)
		throw new Error(`GitHub returned a different PR for https://github.com/${name}/pull/${number}`);
	return { ...pull, nameWithOwner: string(repo.nameWithOwner) };
}

function bodyOf(data: ObjectValue) {
	return data.body === "" ? "" : string(data.body);
}

async function snapshotAuthor(client: GitHub, repository: Repository, data: ObjectValue) {
	const access = await authorAccess(client, repository, data.author, data.authorAssociation);
	return { login: access?.login ?? "ghost", writer: access?.access === "write", body: bodyOf(data) };
}

/** Resolve --pr from one GitHub snapshot, without looking for a branch the checkout holds. */
export async function selectPull(
	root: string,
	value: string,
	baseRef: string | undefined,
	deps: ClaimDependencies,
	checkAccess?: (writer: boolean) => void,
) {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const base = baseRef === undefined ? undefined : parseBase(top, baseRef);
	const numeric = /^[1-9]\d*$/.test(value);
	const named = numeric ? undefined : pullRequest(value, top);
	const number = named?.number ?? Number(value);
	if (!Number.isSafeInteger(number)) throw new ReviewInputError("invalid --pr number");
	const host = async (name: string) => {
		const github = await reviewRemote(top, name, deps, number);
		if (!github) throw new ReviewInputError(`${name} is not on GitHub`);
		return github;
	};
	const initial = named === undefined ? await host(base?.remote ?? "origin") : undefined;
	const repository = named ?? initial!.up.repository;
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	const matches = (remote: string) => {
		const repo = remoteRepository(requireRemote(top, remote)).repository;
		return repo !== null && same(repo, repository);
	};
	const remote = base?.remote ?? git(top, ["remote"]).split("\n").filter(Boolean).find(matches);
	const github = initial ?? (await host(remote ?? "origin"));
	const fork = !same(github.up.repository, repository);
	if (fork && !same(github.head.repository, repository)) throw new ReviewInputError(`--base does not target ${name}`);
	const url = `https://github.com/${name}/pull/${number}`;
	const data = (fork ? github.head : github.up).pr;
	if (!data || data.state !== "OPEN") throw new ReviewInputError(`${url} is not open`);
	if (data.number !== number) throw new Error(`GitHub returned a different PR for ${url}`);
	const author = await snapshotAuthor(github.client, repository, data);
	checkAccess?.(author.writer);
	if (!remote || !matches(remote)) throw new ReviewInputError(`--pr needs a --base remote fetching from ${name}`);
	const selected = {
		head: string(data.headRefOid),
		branch: string(data.headRefName),
		base: string(data.baseRefName),
	};
	if (!/^[0-9a-f]{40}$/.test(selected.head)) throw new Error(`invalid head SHA for ${url}`);
	if (parseBase(top, `${remote}/${selected.base}`).remote !== remote || (base && base.branch !== selected.base))
		throw new ReviewInputError(`--base must target ${name}'s ${selected.base} branch`);
	const pull = reviewPull(top, github, { url, number }, selected.base, fork);
	return {
		...pull,
		ref: `${remote}/${selected.base}`,
		branch: selected.branch,
		head: selected.head,
		author: async () => author,
		body: async () => author.body,
		async verify(body: string | undefined) {
			const now = await snapshot(github.client, repository, number);
			if (string(now.nameWithOwner).toLowerCase() !== name)
				throw new Error(`GitHub returned a different PR for ${url}`);
			if (now.state !== "OPEN") throw new ReviewInputError(`${url} is not open`);
			if (now.headRefOid !== selected.head || now.baseRefName !== selected.base)
				throw new Error(`${url} changed head or base during review; review it again`);
			if (body !== undefined && now.body !== body)
				throw new Error(`the PR body changed since this run read it, so ${url} needs a review that reads it`);
		},
	};
}

type ReviewSource = ClaimDependencies & { selected?: Awaited<ReturnType<typeof selectPull>> };

/**
 * The open PR from `branch` into the base `<remote>/<branch>` names, or why there is none: the one from the repository
 * the base's remote pushes to, else the only one from any repository whose head `HEAD` contains, as a maintainer's
 * checkout of a contributor's fork PR finds it. Read the body afresh after selecting the PR.
 */
async function openPull(
	root: string,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<ReviewPull | { skipped: string; canPush: boolean | null }> {
	if (deps.selected) return deps.selected;
	// The checkout's top level: a subdirectory would look for the quest tree below it.
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const { remote, branch: base } = parseBase(top, baseRef);
	// Fresh, since push permission decides whether the review is recorded at all.
	const github = await reviewRemote(top, remote, deps, base);
	if (github === null) return { skipped: `${remote} is not on GitHub`, canPush: null };
	const head = github.head.repository;
	const repository = github.up.repository;
	const name = `${head.owner}/${head.repo}`.toLowerCase();
	if (github.head.isolated && !same(github.fetched, head))
		return {
			skipped: `for a PR into ${name}, pass a base on a remote that fetches from it`,
			canPush: github.head.push,
		};
	const candidates = pullsFrom(await openPullRequests(github.client, repository), branch).filter(
		(each) => each.base === base,
	);
	const own = candidates.find((each) => each.head?.toLowerCase() === name);
	// Another repository's PR counts only when this checkout holds its pushed head, so a stranger's PR from a
	// branch of the same name neither sets the round's size nor receives its record.
	const held = candidates.filter((each) => each.sha !== undefined && contains(top, each.sha, "HEAD"));
	let pull = own ?? (held.length === 1 ? held[0] : undefined);
	// A fork that works on itself opens its PRs there, never upstream: with none upstream, the head repository's own
	// PR from the branch into the same base takes the record, as `quest merge` on that fork reads it.
	let fork = false;
	// The base must be the fork's own branch, which the remote fetches only when it fetches from the fork itself.
	const fetchesHead = same(github.fetched, head);
	if (pull === undefined && held.length === 0 && !same(head, repository) && fetchesHead) {
		pull = pullsFrom(await openPullRequests(github.client, head), branch).find(
			(each) => each.base === base && each.head?.toLowerCase() === name,
		);
		if (pull !== undefined) {
			fork = true;
		}
	}
	if (pull === undefined)
		return {
			skipped:
				candidates.length === 0
					? `no open PR from ${branch} into ${base}${
							same(head, repository)
								? ""
								: fetchesHead
									? ` in ${repository.owner}/${repository.repo} or ${head.owner}/${head.repo}`
									: ` in ${repository.owner}/${repository.repo}; for a PR into ${head.owner}/${head.repo}, pass a base on a remote that fetches from it`
						}`
					: held.length === 0
						? `no open PR from ${branch} into ${base} from ${head.owner} or with a head this checkout holds: ${candidates.map((each) => each.url).join(", ")}`
						: `several open PRs from ${branch} into ${base} with heads this checkout holds, none from ${head.owner}: ${held.map((each) => each.url).join(", ")}`,
			canPush: github.up.push,
		};
	return reviewPull(top, github, pull, base, fork);
}

function reviewPull(
	root: string,
	github: GitHubRemote,
	pull: { url: string; number: number },
	base: string,
	fork: boolean,
): ReviewPull {
	const { repository, id, push, tip, isolated } = fork ? github.head : github.up;
	// StatusContext exposes only an opaque node ID. Our write supplies its numeric ordering ID.
	let written: { id: number; node: string } | undefined;
	const latest = async (sha: string, target?: string): Promise<ReviewStatus | null> => {
		const data = await github.client.graphql(
			`query LatestReview($owner:String!, $repo:String!, $sha:GitObjectID!) {
			repository(owner:$owner, name:$repo) {
				object(oid:$sha) { ... on Commit { status { context(name:"${REVIEW_CONTEXT}") {
					id state description targetUrl createdAt
				} } } }
			}
		}`,
			{ ...repository, sha },
		);
		const status = object(object(data.repository).object).status;
		if (status === null || object(status).context === null) return null;
		const context = object(object(status).context);
		if (written && context.id === written.node && (target === undefined || context.targetUrl === target))
			return {
				id: written.id,
				node_id: written.node,
				state: string(context.state).toLowerCase(),
				description: context.description === null ? null : string(context.description),
				target_url: context.targetUrl === null ? null : string(context.targetUrl),
				created_at: string(context.createdAt),
			};
		// Another diff can hide ours. Another node can also be an older write still visible during replication.
		// Only REST exposes history and numeric order, including two writes within the same second.
		for (
			let next: string | undefined = `${repositoryPath(repository)}/commits/${sha}/statuses?per_page=100`;
			next;
		) {
			const { rows, response } = await github.client.list(next);
			const found = rows.find(
				(each) => each.context === REVIEW_CONTEXT && (target === undefined || each.target_url === target),
			);
			if (found !== undefined) return { ...(found as ReviewStatus), id: statusId(found.id) };
			next = link(response, "next");
		}
		return null;
	};
	return {
		url: pull.url,
		repository: `${repository.owner}/${repository.repo}`.toLowerCase(),
		repositoryId: id,
		number: pull.number,
		base,
		location: fork ? "fork" : isolated ? "isolated" : "upstream",
		canPush: push,
		reader: github.client,
		body: async () => bodyOf(await snapshot(github.client, repository, pull.number)),
		baseTip: tip,
		// GraphQL Comparison exposes no merge base. Use the fork's live tip, even when the fetch URL is a mirror.
		mergeBase: async (sha) => {
			const data = await github.client.graphql(
				`query ReviewBase($owner:String!, $repo:String!, $ref:String!) {
				repository(owner:$owner, name:$repo) { ref(qualifiedName:$ref) { target { oid } } }
			}`,
				{ ...repository, ref: `refs/heads/${base}` },
			);
			const ref = object(data.repository).ref;
			if (ref === null) return null;
			const oid = string(object(object(ref).target).oid);
			ensure(root, github.remote, oid);
			try {
				return git(root, ["merge-base", oid, sha]);
			} catch (error) {
				if (error instanceof GitError && error.status === 1) return null;
				throw error;
			}
		},
		author: async () =>
			snapshotAuthor(github.client, repository, await snapshot(github.client, repository, pull.number)),
		// The status goes on the person's own token, which the land gate counts only when it can push.
		attest: async ({ head: sha, from, state, description, resend, landed }) => {
			const { client } = github;
			const response = await client.request(`${repositoryPath(repository)}/statuses/${sha}`, {
				body: { state, context: REVIEW_CONTEXT, description, target_url: reviewTarget(repository, from, sha) },
				allow: [403, 404, 422],
				// The latest status per context wins, so setting it again leaves the same state, unless the caller must know
				// whether an earlier attempt landed.
				repeat:
					landed === undefined
						? true
						: async (started) => {
								const found = await landed(started);
								return found === null
									? undefined
									: new Response(JSON.stringify(found), { status: 201 });
							},
				...(resend && { resend }),
			});
			if (response.ok) {
				const result = object(await response.json());
				written = { id: statusId(result.id), node: string(result.node_id) };
				return written;
			}
			const message = String(object(await response.json()).message);
			if (response.status === 422)
				return { refused: `GitHub refused the status on ${sha}: ${message}; push it, then review it again` };
			const name = `${repository.owner}/${repository.repo}`;
			const permissions = object(await (await client.request(repositoryPath(repository))).json()).permissions;
			return permissions != null && object(permissions).push === true
				? {
						refused: `GitHub refused the status (HTTP ${response.status}: ${message}); the token needs write access to ${name}'s commit statuses`,
					}
				: { skipped: `you cannot push to ${name}, so only a maintainer's round counts` };
		},
		// A PR sharing the head with another merge base has its own diff, which its target names.
		newest: async (sha, from) => (await latest(sha, reviewTarget(repository, from, sha)))?.id ?? null,
		latest,
	};
}

/**
 * Whether `pull`, as Kixel Quest names it, landed ({@link landedHeads}), read from the PR itself on the person's token, as its body is, since
 * the forge's list holds only open PRs; it throws where GitHub cannot say.
 */
export async function pullMerged(pull: PostedOn, deps: ClaimDependencies): Promise<boolean> {
	const [owner, repo] = pull.repository.split("/");
	const github = new GitHub(deps.github());
	const data = await snapshot(github, { owner, repo }, pull.number);
	return (await landedHeads(github, { owner, repo }, data)).length > 0;
}

/** The `## Models` record of `branch`'s open PR into `baseRef`, or null when it has no PR. */
export async function pullModels(
	root: string,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<PullModels | null> {
	const pull = await openPull(root, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	return recorded(await pull.body());
}

/** `branch`'s open PR into `baseRef`, or null when it has none, for a run that posts nothing to name it by. */
export async function pullOn(
	root: string,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<IdentifiedPull | null> {
	const pull = await openPull(root, baseRef, branch, deps);
	return "skipped" in pull
		? null
		: { repository: pull.repository, repositoryId: pull.repositoryId, number: pull.number };
}

/**
 * Read the author and PR body together so an acceptance can check the context of the last review, with the comments,
 * review bodies, and inline review comments writers left on the PR, oldest first, which a reviewer's sandbox cannot
 * verify.
 */
export async function reviewAuthor(
	root: string,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<(Contributor & { writer: boolean; comments: WriterComment[] }) | null> {
	const pull = await openPull(root, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	const [owner, repo] = pull.repository.split("/") as [string, string];
	const author = await pull.author();
	const comments =
		pull.canPush === false ? [] : await writerComments(pull.reader, { owner, repo, number: pull.number });
	return { ...author, comments };
}

/**
 * The URL, body, repository, and number of `branch`'s open PR into `baseRef`, with the fork when it is a fork's own,
 * or null when it has none.
 */
export async function pullBody(
	root: string,
	baseRef: string,
	branch: string,
	deps: ClaimDependencies,
): Promise<{ url: string; body: string; repository: string; number: number; fork?: Fork } | null> {
	const pull = await openPull(root, baseRef, branch, deps);
	return "skipped" in pull
		? null
		: {
				url: pull.url,
				body: await pull.body(),
				repository: pull.repository,
				number: pull.number,
				...(pull.location !== "upstream" && { fork: { repository: pull.repository, id: pull.repositoryId } }),
			};
}

/** How long a non-writer's optional `/forge` probe waits before falling back to a local-only review. */
const OPTIONAL_PROBE_MS = 5_000;

/**
 * Fail unless this host can record a run on `branch`'s open PR into `baseRef` before any reviewer spends a round: it
 * must be signed in to Kixel Quest, and Kixel Quest must serve the PR's repository, since it stores no post for one it
 * does not. A fork's own PR needs only its GitHub status once `baseRef` is at the fork's base, and a caller who cannot
 * push to the repository skips recording and needs no Kixel Quest sign-in. A branch with no open PR needs only the
 * sign-in when the caller can push. Returns the PR, or null without one.
 */
export async function requirePosting(
	root: string,
	baseRef: string,
	branch: string,
	baseSha: string,
	deps: ReviewSource & Omit<ForgeDependencies, "warn">,
): Promise<PostingCheck | null> {
	const url = kixelUrl(deps.env);
	const pull = await openPull(root, baseRef, branch, deps);
	if ("skipped" in pull) {
		if (pull.canPush !== false) requireToken(url, deps.env);
		return null;
	}
	const at = { repository: pull.repository, repositoryId: pull.repositoryId, number: pull.number };
	if (pull.canPush === false) {
		const token = tokenFor(url, deps.env);
		if (token === null) return { ...at, localOnly: true };
		const [owner, repo] = pull.repository.split("/") as [string, string];
		try {
			const served = await new KixelQuest(url, token, deps).serves(
				{ owner, repo },
				deps.now() + OPTIONAL_PROBE_MS,
			);
			return served ? at : { ...at, localOnly: true };
		} catch {
			return { ...at, localOnly: true };
		}
	}
	const token = pull.location === "upstream" ? requireToken(url, deps.env) : null;
	if (token === null) {
		// The fork's base is the remote's configured name, which a rewritten fetch URL, such as a mirror, may serve behind
		// the fork, so the base this checkout reviewed against could be one the fork's land gate no longer reads.
		const tip = pull.baseTip;
		if (tip !== null && tip !== baseSha)
			throw new Error(
				`${baseRef} is at ${baseSha}, but ${pull.repository}'s ${pull.base} is at ${tip}; fetch ${pull.base} from ${pull.repository} itself, then review again`,
			);
		// A fork's own PR that Kixel Quest does not serve records its status alone.
		return at;
	}
	const [owner, repo] = pull.repository.split("/") as [string, string];
	if (!(await new KixelQuest(url, token, deps).serves({ owner, repo })))
		throw new Error(
			`${url} does not serve ${pull.repository}, so it would store no review of it; install its GitHub App on the repository first`,
		);
	return at;
}

/**
 * Attest a run with a `quest review` status on its head, which the land gate counts only when the token's user can push,
 * and post it to Kixel Quest for its branch's open PR, which counts it only when its poster can push. Either failing
 * fails the run. The status goes first as a failure, which a passing run turns to success only once the post is stored,
 * so a post that fails leaves the head failing, never an earlier pass or a pending status the land gate would pass over.
 * A fork's own PR that Kixel Quest does not serve gets no post, so its status, set once as the run ends, records it.
 * A caller who cannot push to the repository skips recording when not signed in to Kixel Quest or when Kixel Quest does
 * not serve the repository to them (a signed-in member with a read-only GitHub token still posts non-governing runs).
 */
export async function recordRounds(
	root: string,
	reviewed: Reviewed,
	deps: ReviewSource & Omit<ForgeDependencies, "warn">,
): Promise<Recorded> {
	// A clean lone retry cannot supersede a full review's status or settle its posted findings.
	if (reviewed.partial && reviewed.rounds.every((round) => openFindings(round).length === 0))
		return { skipped: "complete the review without --harness to record it" };
	// Checked first, so a host that cannot post sets no status for a run it never records.
	const url = kixelUrl(deps.env);
	const pull = await openPull(root, reviewed.base.ref, reviewed.branch, deps);
	if ("skipped" in pull) {
		if (pull.canPush !== false) requireToken(url, deps.env);
		return { skipped: pull.skipped };
	}
	// A PR that replaced the one the run was sized and seated for, as one opened upstream during the round, may need more
	// review than it got.
	if (
		reviewed.pull !== undefined &&
		(reviewed.pull.repository !== pull.repository || reviewed.pull.number !== pull.number)
	)
		throw new Error(
			`the round was sized for ${reviewed.pull.repository}#${reviewed.pull.number}, but ${reviewed.branch}'s open PR is now ${pull.url}; review it again`,
		);
	if (reviewed.localOnly !== undefined && pull.canPush === false)
		return { skipped: `you cannot push to ${pull.repository}, so only a maintainer's round counts` };
	const token =
		pull.location === "upstream" && pull.canPush !== false ? requireToken(url, deps.env) : tokenFor(url, deps.env);
	// A fork's own PR, and a run by someone who cannot push, post only where Kixel Quest serves the repository;
	// elsewhere a fork's status alone records the run, and a non-writer skips both.
	const [owner, repo] = pull.repository.split("/") as [string, string];
	let unservedTarget = false;
	if (token !== null && (pull.location !== "upstream" || pull.canPush === false)) {
		try {
			const deadline = pull.canPush === false ? deps.now() + OPTIONAL_PROBE_MS : Infinity;
			unservedTarget = !(await new KixelQuest(url, token, deps).serves({ owner, repo }, deadline));
		} catch (error) {
			// A non-writer needs no Kixel Quest sign-in and cannot govern the merge gate, so a revoked token or
			// unreachable Kixel Quest skips recording instead of failing the run.
			if (pull.canPush === false) unservedTarget = true;
			else throw error;
		}
	}
	const { moved, body } = reviewed;
	await deps.selected?.verify(body);
	const outcome = runOutcome(reviewed);
	const mergeBase = git(root, ["merge-base", reviewed.base.sha, reviewed.head]);
	const security = await securityOf(reviewed);
	// The fork's base is the remote's configured name, which a rewritten fetch URL, such as a mirror, may not serve, so
	// the merge base this checkout reviewed from must be the one the fork's land gate binds the status to.
	if (pull.location !== "upstream") {
		const theirs = await pull.mergeBase(reviewed.head);
		if (theirs !== null && theirs !== mergeBase)
			return {
				url: pull.url,
				fork: { repository: pull.repository, id: pull.repositoryId },
				status: {
					refused: `GitHub's merge base of ${reviewed.head} with ${pull.repository}'s ${pull.base} is ${theirs}, but this checkout reviewed it from ${mergeBase}; fetch ${pull.base} from ${pull.repository} itself, then review it again`,
				},
			};
	}
	// The branch's flagged decisions stay pending until the maintainer's pick, so every pass attests them, including
	// those a writer's earlier status on the PR attests that this checkout's state never saw, as from another clone. A
	// token that cannot push sets no status that counts, so it reads none.
	const decisions =
		(reviewed.decisions?.length ?? 0) > 0 ||
		(outcome !== "findings open" &&
			pull.canPush !== false &&
			(await flaggedDecisions(pull.reader, { owner, repo, number: pull.number, base: pull.base })));
	const attest = (state: "success" | "failure", unrecorded = false) =>
		pull.attest({
			head: reviewed.head,
			from: mergeBase,
			state,
			description: attestation(outcome, unrecorded, security, decisions),
		});
	const at = { repository: pull.repository, number: pull.number };
	// Pin sessions to the PR repository so upload never walks from a private fork to its public parent.
	const on = {
		url: pull.url,
		...(pull.location !== "upstream" && { fork: { repository: pull.repository, id: pull.repositoryId } }),
	};
	// With nothing to post, a non-writer skips recording altogether and a fork's status is set once, as it ends.
	if (token === null || unservedTarget) {
		if (pull.canPush === false) {
			return { skipped: `you cannot push to ${pull.repository}, so only a maintainer's round counts` };
		}
		const unposted =
			token === null ? `this host is not signed in to ${url}` : `${url} does not serve ${pull.repository}`;
		const status = unattested(await attest(outcome === "findings open" ? "failure" : "success"));
		// A token that cannot push sets no status, which leaves nothing at all recording the run.
		if (status !== null && "skipped" in status)
			return { skipped: `nothing recorded on ${pull.url}: ${status.skipped}, and ${unposted}` };
		const post = { post: { skipped: unposted } };
		return status === null ? { ...on, ...post } : { ...on, status, ...post };
	}
	// Resolved only for a run that posts, so a status-only one needs no ingest configuration.
	const ingest = ingestTarget(deps.env);
	const destination = ingest ? ingest.url + "/ingest" : url;
	const kixel = new KixelQuest(url, token, deps);
	// Ingest refuses an uncovered repository only once a status names the run, and the round's preflight checked only a
	// PR it already had, so one opened during the round is checked here first.
	if (ingest && pull.location === "upstream" && reviewed.pull === undefined && !(await kixel.serves({ owner, repo })))
		throw new Error(
			`${url} does not serve ${pull.repository}, so it would store no review of it; install its GitHub App on the repository first`,
		);
	const failed = await attest("failure", true);
	const status = unattested(failed);
	// An acceptance no status records has not happened, so nothing posts it.
	if (status !== null && reviewed.accepted !== undefined) return { ...on, status };
	// Kixel Quest refuses a whole upload naming a repository it does not serve, so an outcome kept for a PR there, as a
	// fork's no longer served, is left out rather than failing this post and every later one, and kept for a post once
	// that repository is served again.
	const outcomes = reviewed.outcomes(at);
	const unserved = new Set<string>();
	for (const other of new Set(outcomes.map((each) => each.repository))) {
		if (other === at.repository) continue;
		const [owner, repo] = other.split("/") as [string, string];
		if (!(await kixel.serves({ owner, repo }))) unserved.add(other);
	}
	// Reposting a session and round replaces its stored row. Keep it on the commit the reviewer actually read.
	const run = reviewRun(reviewed, {
		...at,
		base: pull.base,
		mergeBase: moved?.mergeBase ?? mergeBase,
		...("id" in failed && reviewed.accepted === undefined && { order: failed.id }),
	});
	const recorded = "id" in failed ? { status: failed.node } : {};
	let upload: ReviewUpload = {
		repositoryId: pull.repositoryId,
		runs: moved
			? [
					{
						...at,
						...recorded,
						head: reviewed.head,
						base: { ref: pull.base, sha: mergeBase },
						outcome: "findings accepted",
						rulesVersion: version,
						rounds: [],
						carried: { from: moved.head, reason: reviewed.accepted! },
					},
					run,
				]
			: [{ ...run, ...recorded }],
		outcomes: outcomes.filter((each) => !unserved.has(each.repository)),
	};
	const left = outcomes.filter((each) => unserved.has(each.repository));
	// Another checkout's review of the diff during a Retry-After wait governs it, so this run's post would overturn it,
	// a PR that replaced this one during it needs its own, and a contributor's body edited during it needs a security
	// pass that reads it.
	let waited = false;
	const superseded = async () => {
		if (waited) {
			if (deps.selected) await deps.selected.verify(body);
			else {
				const moved =
					(await replaced(root, reviewed.base.ref, reviewed.branch, pull, deps)) ??
					(await edited(pull, body));
				if (moved !== null) return moved;
			}
		}
		waited = true;
		if (!("id" in failed)) return null;
		return newerReview(reviewed.head, await pull.newest(reviewed.head, mergeBase), failed.id);
	};
	let sending: { superseded: string } | null;
	for (;;) {
		try {
			sending = await sendReviews(destination, ingest?.token ?? token, deps, upload, superseded);
			break;
		} catch (error) {
			// Ingest refuses outcomes on rounds of repositories its App does not cover, even ones Kixel Quest still serves,
			// so those wait with the rest left out and the run posts again without them.
			const refused = new Set(error instanceof PostFailure ? error.refused.map(outcomeKey) : []);
			const kept = upload.outcomes.filter((each) => !refused.has(outcomeKey(each)));
			if (kept.length === upload.outcomes.length) throw error;
			left.push(...upload.outcomes.filter((each) => refused.has(outcomeKey(each))));
			upload = { ...upload, outcomes: kept };
		}
	}
	if (sending !== null) throw new Error(`${sending.superseded}, so the run is not sent`);
	reviewed.posted?.(at, left);
	const sent = { ...on, ...(left.length > 0 && { left }) };
	// A status the token could not set before would fail the same way again.
	if ("id" in failed && outcome !== "findings open") {
		const passed = await attestPass(pull, {
			head: reviewed.head,
			from: mergeBase,
			failure: failed.id,
			description: attestation(outcome, false, security, decisions),
		});
		if (passed !== null) return { ...sent, status: passed };
	}
	return status === null ? sent : { ...sent, status };
}

/** What `quest review --carry` read from the checkout: the head and the reviewed head it carries. */
export interface Carry {
	baseRef: string;
	branch: string;
	head: string;
	/** The reviewed head whose pass carries, an ancestor of `head`. */
	from: string;
	/** The commits after `from` up to and including `head`. */
	commits: string[];
	mergeBase: string;
	reason: string;
}

/** A recorded carry: the PR's URL, the pass it carried, and why no status was set, if none was. */
export type CarryRecord = { url: string; attested: Attested; status?: Unattested | Superseded };

/**
 * Carry the passing review of `carry.from` to `carry.head` on the branch's open PR, running no reviewer: only a
 * writer, on the PR of an author who can push, from a pass the land gate itself counts. Sets the `quest review` status
 * on the head naming the carried commit, failing and unrecorded until the carry's run is stored on Kixel Quest, then
 * success, as {@link recordRounds} does. Any refusal throws.
 */
export async function recordCarry(
	root: string,
	carry: Carry,
	deps: ClaimDependencies &
		Omit<ForgeDependencies, "warn"> & {
			/** Reads what the reviewed head's status attests, as the land gate does. */
			trust?: typeof carriedReview;
		},
): Promise<CarryRecord> {
	const url = kixelUrl(deps.env);
	const pull = await openPull(root, carry.baseRef, carry.branch, deps);
	if ("skipped" in pull) throw new Error(`--carry records on the branch's open PR, but there is ${pull.skipped}`);
	// A fork's own PR is gated by the fork's own writers, which a carry from upstream's reviews cannot speak for.
	if (pull.location === "fork")
		throw new Error(`--carry records only on a PR into ${pull.repository} itself, not a fork's own PR`);
	if (pull.canPush !== true)
		throw new Error(
			`--carry needs a token that can push to ${pull.repository}, since only a writer's status counts`,
		);
	const author = await pull.author();
	// A contributor's head needs a security pass of its own every time, which a carry would skip.
	if (!author.writer)
		throw new Error(
			`${author.login} cannot push to ${pull.repository}, so each of their heads needs its own review with a security pass`,
		);
	const token = requireToken(url, deps.env);
	const [owner, repo] = pull.repository.split("/") as [string, string];
	const kixel = new KixelQuest(url, token, deps);
	if (!(await kixel.serves({ owner, repo })))
		throw new Error(`${url} does not serve ${pull.repository}, so it would store no carry of its review`);
	const trusted = await (deps.trust ?? carriedReview)(
		pull.reader,
		{ owner, repo, number: pull.number, base: pull.base },
		carry.from,
		carry.commits,
	);
	if ("refused" in trusted) throw new Error(trusted.refused);
	const { attested } = trusted;
	const outcome = attested.outcome;
	// A trivial edit after the review cannot drop the decisions it flagged, nor those any other writer's status on the
	// PR attests, as a pass of a later diff that flagged one, since the carried pass may predate them.
	const decisions =
		attested.decisions === true ||
		(await flaggedDecisions(pull.reader, { owner, repo, number: pull.number, base: pull.base }));
	const failed = await pull.attest({
		head: carry.head,
		from: carry.mergeBase,
		state: "failure",
		description: attestation(outcome, true, { carried: carry.from }, decisions),
	});
	if (!("id" in failed)) return { url: pull.url, attested, status: failed };
	const run: CarriedRun = {
		repository: pull.repository,
		number: pull.number,
		head: carry.head,
		base: { ref: pull.base, sha: carry.mergeBase },
		outcome,
		rounds: [],
		rulesVersion: version,
		status: failed.node,
		carried: { from: carry.from, reason: carry.reason },
	};
	const ingest = ingestTarget(deps.env);
	const superseded = async () => newerReview(carry.head, await pull.newest(carry.head, carry.mergeBase), failed.id);
	const sending = await sendReviews(
		ingest ? ingest.url + "/ingest" : url,
		ingest?.token ?? token,
		deps,
		{ repositoryId: pull.repositoryId, runs: [run], outcomes: [] },
		superseded,
	);
	if (sending !== null) throw new Error(`${sending.superseded}, so the carry is not sent`);
	const passed = await attestPass(pull, {
		head: carry.head,
		from: carry.mergeBase,
		failure: failed.id,
		description: attestation(outcome, false, { carried: carry.from }, decisions),
	});
	return passed === null ? { url: pull.url, attested } : { url: pull.url, attested, status: passed };
}

/**
 * A contributor PR's security pass as a run left it, bound to the PR body it read; none for a writer's PR. It is clear
 * only when a reviewer ran and left no `Security pass:` finding open, whatever else stays open, so a maintainer's
 * acceptance never clears one: it must be fixed and reviewed again.
 */
export async function securityOf(
	reviewed: Pick<Reviewed, "partial" | "body" | "rounds">,
): Promise<Security | undefined> {
	if (reviewed.body === undefined) return undefined;
	const failed = reviewed.rounds.some((round) =>
		openFindings(round).some((finding) => securityFinding(finding.title)),
	);
	return {
		body: await bodyDigest(reviewed.body),
		pass: !reviewed.partial && reviewed.rounds.length > 0 && !failed ? "clear" : "failed",
	};
}

/** Why `branch`'s open PR into `baseRef` is no longer `pull`, as after a Retry-After wait; null while it still is. */
async function replaced(
	root: string,
	baseRef: string,
	branch: string,
	pull: { url: string; repository: string; number: number },
	deps: ClaimDependencies,
): Promise<string | null> {
	const now = await openPull(root, baseRef, branch, deps);
	if (!("skipped" in now) && now.repository === pull.repository && now.number === pull.number) return null;
	return `${branch}'s open PR is now ${"skipped" in now ? "none" : now.url}, not ${pull.url}`;
}

/** Why a contributor's PR body is no longer `body`, the one the run read, as after a Retry-After wait; null while it is. */
async function edited(
	pull: { url: string; body(): Promise<string> },
	body: string | undefined,
): Promise<string | null> {
	if (body === undefined || (await pull.body()) === body) return null;
	return `the PR body changed since this run read it, so ${pull.url} needs a review that reads it`;
}

/** A newer `quest review` status found while setting a pass, which stops the write; only {@link attestPass} catches it. */
class NewerStatus extends Error {}

/**
 * Turn a passing run's head to success once its post is stored, the only success written after a post, and only while
 * no `quest review` status set after `failure`, the one it set before posting, is on the head for any diff: the
 * context is one per head, so success would replace a newer review of this diff or of another PR sharing the head.
 * Checked before the write and again before GitHub is asked again, as after a rate limit. What remains is the one
 * GitHub request between the read and the write, as on a first-try send, since statuses have no compare-and-set.
 * Returns why no success was set, or null once it is. Never throws for a newer status, as the post is already stored.
 */
async function attestPass(
	pull: Pick<ReviewPull, "attest" | "latest" | "repository">,
	{ head, from, failure, description }: { head: string; from: string; failure: number; description: string },
): Promise<Unattested | Superseded | null> {
	const [owner, repo] = pull.repository.split("/") as [string, string];
	const target = reviewTarget({ owner, repo }, from, head);
	const check = async () => {
		if (newer((await pull.latest(head))?.id, failure))
			throw new NewerStatus(`a newer quest review status on ${head} than the one this run set governs it`);
	};
	// GitHub may have stored this very write before a failure hid its answer: the newest status, matching it, set since
	// the attempt began.
	const landed = async (started: number) => {
		const newest = await pull.latest(head);
		return newest !== null &&
			newer(newest.id, failure) &&
			newest.state === "success" &&
			newest.description === description &&
			newest.target_url === target &&
			Date.parse(newest.created_at) >= started - CLOCK_SKEW
			? newest
			: null;
	};
	try {
		await check();
		return unattested(await pull.attest({ head, from, description, state: "success", resend: check, landed }));
	} catch (error) {
		if (error instanceof NewerStatus) return { superseded: `${error.message}, so this run's pass is not set` };
		throw error;
	}
}

/**
 * Why a run that set the failing status `failure` on `head`, for its diff from `from`, no longer governs it: a newer
 * status of the same diff, as from another checkout's review; null while none is.
 */
function newerReview(head: string, listed: number | null, failure: number): string | null {
	return newer(listed, failure)
		? `a newer quest review status on ${head} for the same diff than the one this run set governs it`
		: null;
}

/**
 * Whether `listed`, the id of the newest status GitHub lists, if any, was set after `failure`. GitHub numbers statuses as it stores them,
 * and its listing can lag a write, so a read just after setting `failure` may hold only older statuses or none.
 */
function newer(listed: number | null | undefined, failure: number): boolean {
	return listed != null && listed > failure;
}

/** How a run left its head, as its status and post name it. */
function runOutcome(reviewed: Reviewed): RunOutcome {
	if (!passed(reviewed)) return "findings open";
	if (reviewed.accepted !== undefined) return "findings accepted";
	return "passed";
}

function postedFinding({ file, line, severity, title, body }: Finding) {
	return { path: file, start: line, end: line, severity, title, body };
}

/**
 * A run as Kixel Quest stores it, for PR `number` of `repository` into `base`, its head diffed from `mergeBase`, ordered
 * by the id of the status it set before posting, where it set one.
 */
export function reviewRun(
	reviewed: Reviewed,
	pull: { repository: string; number: number; base: string; mergeBase: string; order?: number },
): ReviewedRun {
	return {
		repository: pull.repository,
		number: pull.number,
		head: reviewed.moved?.head ?? reviewed.head,
		base: { ref: pull.base, sha: pull.mergeBase },
		outcome: runOutcome(reviewed),
		rulesVersion: version,
		level: reviewed.level,
		disputes: reviewed.disputes,
		rounds: reviewed.rounds.map((round) => ({
			harness: round.reviewer,
			model: round.model,
			effort: round.effort,
			seat: round.seat ?? "pick",
			session: round.session,
			round: round.round,
			score: round.score,
			rationale: round.rationale,
			findings: round.findings.map(postedFinding),
			notes: round.notes.map(postedFinding),
		})),
		...(pull.order !== undefined && { order: pull.order }),
	};
}

/** The longest `Retry-After` a run waits out to send its post again; a longer one fails the run. */
export const RETRY_LIMIT_MS = 60_000;
/** How long a run waits to send again when the refusal names no `Retry-After`, as a dropped connection does not. */
export const RETRY_DEFAULT_MS = 5_000;

/** Kixel Quest's refusal of a post, and whether it is one a later send may get past: a 429, a 503, or no answer. */
class PostFailure extends Error {
	constructor(
		message: string,
		/** The HTTP status, null where no answer came. */
		readonly status: number | null,
		readonly temporary: boolean,
		/** How long the answer asked to wait, null where it named nothing. */
		readonly retryAfter: number | null,
		/** The outcomes an ingest server refused alone, for a post without them; empty where it refused the whole post. */
		readonly refused: FindingOutcome[] = [],
	) {
		super(message);
	}
}

/**
 * Send `upload` to Kixel Quest at `url` with `token`, once more after the `Retry-After` of a temporary refusal, unless
 * that is past {@link RETRY_LIMIT_MS}, asking `superseded` before each attempt why it must not go at all. Returns null
 * once it is stored, or why `superseded` stopped it. Throws for any refusal, a temporary one still refused included.
 */
export async function sendReviews(
	url: string,
	token: string,
	deps: Pick<ForgeDependencies, "fetch" | "now" | "sleep">,
	upload: ReviewUpload,
	superseded: () => Promise<string | null> = async () => null,
): Promise<{ superseded: string } | null> {
	try {
		parseReviews(upload);
	} catch (error) {
		throw new Error(`this quest built a review post its own parseReviews refuses: ${(error as Error).message}`);
	}
	let retried = false;
	for (;;) {
		const newer = await superseded();
		if (newer !== null) return { superseded: newer };
		try {
			await postReviews(url, token, deps, upload);
			return null;
		} catch (error) {
			if (!(error instanceof PostFailure) || !error.temporary) throw error;
			const wait = error.retryAfter ?? RETRY_DEFAULT_MS;
			if (retried || wait > RETRY_LIMIT_MS) throw error;
			retried = true;
			await deps.sleep(wait);
		}
	}
}

/** The wait a `Retry-After` header names, as seconds or an HTTP date, in milliseconds; null where it names none. */
function retryAfter(header: string | null, now: number): number | null {
	if (header === null) return null;
	if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
	const at = Date.parse(header);
	return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** POST `upload` to Kixel Quest at `url` with `token`, throwing a {@link PostFailure} unless it is stored. */
async function postReviews(
	url: string,
	token: string,
	deps: Pick<ForgeDependencies, "fetch" | "now">,
	upload: ReviewUpload,
): Promise<void> {
	const endpoint = `${url}/reviews`;
	// The legacy Worker, whose URL is no ingest server's, predates repository IDs and refuses fields outside its format.
	const { repositoryId: _repositoryId, ...worker } = upload;
	let response: Response;
	let text: string;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			// The token is Kixel Quest's alone, so it follows no redirect elsewhere.
			redirect: "error",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
				"Content-Type": "application/json",
				"User-Agent": "quest",
			},
			body: JSON.stringify(url.endsWith("/ingest") ? upload : worker),
		});
		text = await response.text();
	} catch (error) {
		throw new PostFailure(
			`posting the run to ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`,
			null,
			true,
			null,
		);
	}
	if (response.ok) return;
	let why = text.slice(0, 500);
	let body: unknown = null;
	try {
		body = JSON.parse(text);
		const error = (body as { error?: unknown } | null)?.error;
		if (typeof error === "string") why = error;
	} catch {}
	const refused = url.endsWith("/ingest") && response.status === 422 ? parseOutcomesRefused(body) : null;
	const wait = retryAfter(response.headers.get("retry-after"), deps.now());
	throw new PostFailure(
		`${endpoint} answered HTTP ${response.status}: ${why}${wait === null ? "" : `; try again in ${Math.ceil(wait / 1000)} seconds`}`,
		response.status,
		response.status === 429 || response.status === 503 || (url.endsWith("/ingest") && response.status === 502),
		wait,
		refused?.outcomes,
	);
}
