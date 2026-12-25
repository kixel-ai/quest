// `quest review` posts each run to Kixel Quest and attests it with a `quest review` commit status on GitHub, on its
// branch's open PR. The readers below parse the PR body's `## Review` record earlier versions wrote.
import {
	INSTRUCTIONS,
	matches,
	parseReviewDecision,
	REVIEW_DECISION_STATUSES,
	REVIEW_DECISIONS,
	REVIEW_MARK,
	type Repository,
	type ReviewedRun,
	type ReviewUpload,
	type RunOutcome,
	reviewSection,
	type SeatRole,
} from "@kixel-ai/quest-core";
import { landedHeads, openPullRequests, pullsFrom } from "@kixel-ai/quest-github/claims";
import {
	CLOCK_SKEW,
	GitHub,
	GitHubGraphQLError,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import {
	attestation,
	bodyDigest,
	flaggedDecisions,
	REVIEW_CONTEXT,
	reviewTarget,
	type Security,
	securityFinding,
	type WriterComment,
	writerComments,
} from "@kixel-ai/quest-github/review-trust";
import { authorAccess } from "@kixel-ai/quest-github/signals";
import { type ClaimDependencies, ensure, resolveRepo, same } from "../pr/claims";
import { parsePull, remoteRepository, requireRemote } from "../pr/github";
import { contains } from "../pr/land";
import { GitError, git } from "../sys/git";
import { version } from "../sys/version";
import { recorded } from "../telemetry/models-record";
import type { Fork } from "../telemetry/sessions";
import { ingestGet, requireIngest } from "../telemetry/tokens";
import { parseBase } from "./base";
import { ReviewFailure, ReviewInputError } from "./errors";
import { revises } from "./tiebreak";
import {
	type Contributor,
	type Finding,
	type Flagged,
	type IdentifiedPull,
	openCount,
	openFindings,
	type PostedOn,
	type PullModels,
	type Reviewed,
	type Round,
	SEVERITIES,
	type Tally,
	type Unneeded,
	type UnrecoveredDecisionHold,
} from "./types";
import { mergeDecisions } from "./verdict";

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
		const tally = accepted && counts !== null ? { ...counts, settled: counts.settled + counts.open, open: 0 } : counts;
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
			for (const [, severity] of text.matchAll(/^ {2}- (High|Medium|Low), /gm))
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
			if (!SEVERITIES.includes(severity as keyof typeof findings) || !/^\d+$/.test(count ?? "")) throw malformed();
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
 * closed, and no tiebreaker hand-back or revising verdict; or the findings were accepted.
 */
export const passed = ({
	rounds,
	tallies,
	accepted,
	tiebreak,
	partial,
}: Pick<Reviewed, "partial" | "rounds" | "tallies" | "accepted" | "tiebreak">) =>
	!partial &&
	(accepted !== undefined ||
		(tiebreak?.decide !== true &&
			!(revises(tiebreak?.verdict) && tiebreak?.body === undefined) &&
			rounds.every((round) => openFindings(round).length === 0) &&
			tallies.every((tally) => openCount(tally) === 0)));

/**
 * Where a run's record went: the PR it was posted for, and why its status was not set, skipped for a token that cannot
 * push, whose status would count for nothing, else refused; or why nothing was posted.
 */
export type Recorded =
	| {
			url: string;
			status?: Unattested;
			/** Why nothing was posted, so the status alone records the run. */
			post?: { skipped: string };
			/** The fork when the PR is its own rather than upstream's. */
			fork?: Fork;
	  }
	| { skipped: string };

/** Why `quest review` set no status on the head it recorded. */
type Unattested = { skipped: string } | { refused: string };

/** A GitHub commit status's numeric ID, used to compare writes. */
function statusId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("GitHub returned a review status without a valid numeric ID");
	return value;
}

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
	/** Read-only GitHub client for the repository (App read token when available, else the caller's token). */
	reader: GitHubReader;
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
	}): Promise<Unattested | { id: number; node: string }>;
	/** Post an issue comment on the PR using the caller's write-capable GitHub token. */
	comment(body: string): Promise<void>;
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

/**
 * Where reviews of the remote `name` go, or null off GitHub, each repository read live by one GraphQL query, so a spent
 * REST quota never stops a review, with its PR numbered `selection` or its branch of that name.
 */
async function reviewRemote(top: string, name: string, deps: ClaimDependencies, selection: number | string) {
	let opened: GitHub | undefined;
	const client = () => (opened ??= new GitHub(deps.github()));
	const pull = typeof selection === "number";
	const source = {
		async info({ owner, repo }: Repository) {
			const query = (include: boolean) =>
				client().graphql(PREFLIGHT, {
					owner,
					name: repo,
					pull: include,
					number: pull ? selection : 0,
					branch: !pull,
					ref: `refs/heads/${selection}`,
				});
			// A number on the upstream need not exist on the fork. GitHub rejects the entire query in that case.
			const data = await query(pull).catch((error: unknown) => {
				if (pull && notFound(error)) return query(false);
				throw error;
			});
			const info = object(data.repository);
			const named = (node: ObjectValue) => ({ owner: string(object(node.owner).login), repo: string(node.name) });
			const id = info.databaseId;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
				throw new Error(`GitHub names no ID for ${owner}/${repo}`);
			const parent = info.isFork === true && info.parent != null ? object(info.parent) : null;
			const pr = info.pullRequest == null ? null : object(info.pullRequest);
			const ref = pr ? pr.baseRef : info.ref;
			return {
				repository: named(info),
				id,
				pr,
				/** The tip of the PR's base, or of the selected branch. */
				tip: ref == null ? null : string(object(object(ref).target).oid),
				parent: parent && named(parent),
				isolated: info.isPrivate === true && parent !== null && parent.isPrivate !== true,
				push:
					info.viewerPermission == null ? null : ["ADMIN", "MAINTAIN", "WRITE"].includes(string(info.viewerPermission)),
			};
		},
		async has(repository: Repository, path: string) {
			const data = await client()
				.graphql(
					`query QuestParent($owner:String!, $repo:String!, $file:String!) {
				repository(owner:$owner,name:$repo) { object(expression:$file) { oid } }
			}`,
					{ ...repository, file: `HEAD:${path}` },
				)
				.catch((error: unknown) => {
					if (notFound(error)) return { repository: null };
					throw error;
				});
			return data.repository !== null && object(data.repository).object !== null;
		},
	};
	// The remote's fetch URL determines the base even when it pushes to a private fork.
	const context = await resolveRepo(top, requireRemote(top, name), source, { fetches: true });
	return context && { ...context, client: client(), remote: name };
}

type GitHubRemote = NonNullable<Awaited<ReturnType<typeof reviewRemote>>>;

async function snapshot(client: GitHubReader, repository: Repository, number: number): Promise<ObjectValue> {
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

async function snapshotAuthor(client: GitHubReader, repository: Repository, data: ObjectValue) {
	const access = await authorAccess(client, repository, data.author, data.authorAssociation);
	return { login: access?.login ?? "ghost", writer: access?.access === "write", body: bodyOf(data) };
}

/** Resolve --pr from one GitHub snapshot, without looking for a branch the checkout holds. */
export async function selectPull(root: string, value: string, baseRef: string | undefined, deps: ClaimDependencies) {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const base = baseRef === undefined ? undefined : parseBase(top, baseRef);
	const numeric = /^[1-9]\d*$/.test(value);
	const named = parsePull(value) ?? undefined;
	if (!numeric && named === undefined)
		throw new ReviewInputError("--pr takes a GitHub pull request URL or a PR number");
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
	if (data?.state !== "OPEN") throw new ReviewInputError(`${url} is not open`);
	if (data.number !== number) throw new Error(`GitHub returned a different PR for ${url}`);
	const pullReader = await deps.reader(repository);
	const author = await snapshotAuthor(pullReader, repository, data);
	if (!remote || !matches(remote)) throw new ReviewInputError(`--pr needs a --base remote fetching from ${name}`);
	const selected = {
		head: string(data.headRefOid),
		branch: string(data.headRefName),
		base: string(data.baseRefName),
	};
	if (!/^[0-9a-f]{40}$/.test(selected.head)) throw new Error(`invalid head SHA for ${url}`);
	if (parseBase(top, `${remote}/${selected.base}`).remote !== remote || (base && base.branch !== selected.base))
		throw new ReviewInputError(`--base must target ${name}'s ${selected.base} branch`);
	const pull = reviewPull(top, github, pullReader, { url, number }, selected.base, fork);
	return {
		...pull,
		ref: `${remote}/${selected.base}`,
		branch: selected.branch,
		head: selected.head,
		author: async () => author,
		body: async () => author.body,
		async verify(body: string | undefined) {
			const now = await snapshot(pullReader, repository, number);
			if (string(now.nameWithOwner).toLowerCase() !== name)
				throw new Error(`GitHub returned a different PR for ${url}`);
			if (now.state !== "OPEN") throw new ReviewInputError(`${url} is not open`);
			if (now.headRefOid !== selected.head || now.baseRefName !== selected.base)
				throw new ReviewFailure(
					"head or base changed, rerun",
					`${url} changed head or base during review; review it again`,
				);
			if (body !== undefined && now.body !== body)
				throw new ReviewFailure(
					"PR body changed, rerun",
					`the PR body changed since this run read it, so ${url} needs a review that reads it`,
				);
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
	if (github.head.isolated && !same(github.fetched.repository, head))
		return {
			skipped: `for a PR into ${name}, pass a base on a remote that fetches from it`,
			canPush: github.head.push,
		};
	const upReader = await deps.reader(repository);
	const candidates = pullsFrom(await openPullRequests(upReader, repository), branch).filter(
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
	let pullReader: GitHubReader = upReader;
	// The base must be the fork's own branch, which the remote fetches only when it fetches from the fork itself.
	const fetchesHead = same(github.fetched.repository, head);
	if (pull === undefined && held.length === 0 && !same(head, repository) && fetchesHead) {
		const headReader = await deps.reader(head);
		pull = pullsFrom(await openPullRequests(headReader, head), branch).find(
			(each) => each.base === base && each.head?.toLowerCase() === name,
		);
		if (pull !== undefined) {
			fork = true;
			pullReader = headReader;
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
	return reviewPull(top, github, pullReader, pull, base, fork);
}

function reviewPull(
	root: string,
	github: GitHubRemote,
	reader: GitHubReader,
	pull: { url: string; number: number },
	base: string,
	fork: boolean,
): ReviewPull {
	const { repository, id, push, tip, isolated } = fork ? github.head : github.up;
	return {
		url: pull.url,
		repository: `${repository.owner}/${repository.repo}`.toLowerCase(),
		repositoryId: id,
		number: pull.number,
		base,
		location: fork ? "fork" : isolated ? "isolated" : "upstream",
		canPush: push,
		reader,
		body: async () => bodyOf(await snapshot(reader, repository, pull.number)),
		baseTip: tip,
		// GraphQL Comparison exposes no merge base. Use the fork's live tip, even when the fetch URL is a mirror.
		mergeBase: async (sha) => {
			const data = await reader.graphql(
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
		author: async () => snapshotAuthor(reader, repository, await snapshot(reader, repository, pull.number)),
		// The status goes on the person's own token, which the land gate counts only when it can push.
		attest: async ({ head: sha, from, state, description }) => {
			const { client } = github;
			const target = reviewTarget(repository, from, sha);
			const response = await client.request(`${repositoryPath(repository)}/statuses/${sha}`, {
				body: { state, context: REVIEW_CONTEXT, description, target_url: target },
				allow: [403, 404, 422],
				// A lost response can hide a successful write. A prior failure can still be within clock skew.
				repeat: async (started) => {
					const { rows } = await client.list(`${repositoryPath(repository)}/commits/${sha}/statuses?per_page=100`);
					const latest = rows.find((row) => row.context === REVIEW_CONTEXT);
					if (!latest || Date.parse(string(latest.created_at)) < started - CLOCK_SKEW) return undefined;
					if (latest.state === state && latest.description === description && latest.target_url === target)
						return Response.json(latest, { status: 201 });
					return undefined;
				},
			});
			if (response.ok) {
				const result = object(await response.json());
				return { id: statusId(result.id), node: string(result.node_id) };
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
		comment: async (body) => {
			await github.client.request(`${repositoryPath(repository)}/issues/${pull.number}/comments`, {
				body: { body },
			});
		},
	};
}

/**
 * Whether `pull`, as Kixel Quest names it, landed ({@link landedHeads}), read from the PR itself on the person's token, as its body is, since
 * the forge's list holds only open PRs; it throws where GitHub cannot say.
 */
export async function pullMerged(pull: PostedOn, deps: ClaimDependencies): Promise<boolean> {
	const [owner, repo] = pull.repository.split("/");
	const repository = { owner, repo };
	const reader = await deps.reader(repository);
	return landed(reader, repository, pull.number);
}

async function landed(github: GitHubReader, repository: Repository, number: number): Promise<boolean> {
	return (await landedHeads(github, repository, await snapshot(github, repository, number))).length > 0;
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

/** Validate the GitHub PR and its base before starting reviewers. */
export async function requirePosting(
	root: string,
	baseRef: string,
	branch: string,
	baseSha: string,
	deps: ReviewSource,
): Promise<IdentifiedPull | null> {
	const pull = await openPull(root, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	if (pull.location !== "upstream") {
		// The fork's base is the remote's configured name, which a rewritten fetch URL, such as a mirror, may serve behind
		// the fork, so the base this checkout reviewed against could be one the fork's land gate no longer reads.
		const tip = pull.baseTip;
		if (tip !== null && tip !== baseSha)
			throw new Error(
				`${baseRef} is at ${baseSha}, but ${pull.repository}'s ${pull.base} is at ${tip}; fetch ${pull.base} from ${pull.repository} itself, then review again`,
			);
	}
	return { repository: pull.repository, repositoryId: pull.repositoryId, number: pull.number };
}

/**
 * Only a verified post for the same status and head can account for a GitHub hold. A branch reused after its PR landed
 * inherits that PR's holds, which the landing settled; an inherited hold of any other PR is recovered as the PR's own.
 */
async function recoverDecisions(
	pull: ReviewPull,
	repository: Repository,
	reviewed: Reviewed,
	deps: { env: NodeJS.ProcessEnv; fetch: typeof fetch } & Pick<ClaimDependencies, "warn">,
) {
	const recovered: Flagged[] = [];
	const historical = new Map<string, string>();
	const unreadable = new Set<string>();
	let holds: Map<string, string> | undefined;
	let lookupFailed = false;
	let released = false;
	let settled = false;
	const requested = new Set(reviewed.releaseMissingUpload);
	const releases = new Map<string, string>();
	try {
		const history = await flaggedDecisions(pull.reader, { ...repository, number: pull.number, base: pull.base });
		holds = history.holds;
		const statuses = [...holds.keys()];
		const flagged = holds.size > 0;
		for (const id of reviewed.decisionStatuses ?? []) holds.delete(id);
		if (!holds.size) {
			if (requested.size)
				throw new ReviewInputError(`cannot release status(es) not held as missing: ${[...requested].join(", ")}`);
			if (flagged && !reviewed.decisions?.length) reviewed.incompleteDecisions = [];
			return;
		}
		const target = requireIngest(deps.env);
		const rows: ObjectValue[] = [];
		for (let i = 0; i < statuses.length; i += REVIEW_DECISION_STATUSES) {
			const params = new URLSearchParams({
				repositoryId: String(pull.repositoryId),
				number: String(pull.number),
				unrecorded: "1",
				statuses: statuses.slice(i, i + REVIEW_DECISION_STATUSES).join(","),
			});
			const response = await ingestGet(target, `${REVIEW_DECISIONS}?${params}`, deps.fetch, 5000);
			const page: unknown = await response.json();
			if (!Array.isArray(page)) throw new Error("invalid decision response");
			rows.push(...page.map(object));
		}
		const landings = new Map<number, Promise<boolean>>();
		/** Whether the row's PR is another one that landed, or null when GitHub cannot say. */
		const landedElsewhere = async (row: ObjectValue): Promise<boolean | null> => {
			// An older server names no PR and returns only this one's rows.
			if (row.number === undefined || row.number === pull.number) return false;
			const number = Number(row.number);
			if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid decision PR number");
			let landing = landings.get(number);
			if (!landing) {
				landing = landed(pull.reader, repository, number);
				landings.set(number, landing);
			}
			try {
				return await landing;
			} catch (error) {
				if (requested.size) throw error;
				deps.warn(`cannot tell whether PR #${number}, which recorded ${String(row.status)}, landed: ${String(error)}`);
				return null;
			}
		};
		const covered = new Set<string>();
		const closed = new Set<string>();
		for (const row of rows) {
			const status = string(row.status);
			const head = string(row.head);
			const held = holds.get(status) === head;
			const elsewhere = held || history.acceptances.get(status) === head ? await landedElsewhere(row) : false;
			if (elsewhere === null) {
				if (held) unreadable.add(status);
				continue;
			}
			if (
				history.acceptances.get(status) === head &&
				Array.isArray(row.decisions) &&
				row.coveredStatuses !== undefined
			) {
				if (!Array.isArray(row.coveredStatuses)) throw new Error("invalid covered statuses");
				for (const id of row.coveredStatuses) (elsewhere ? closed : covered).add(string(id));
			}
			if (!held) {
				if (requested.has(status))
					throw new ReviewInputError(`cannot release ${status}: a verified upload already exists`);
				continue;
			}
			if (elsewhere) {
				holds.delete(status);
				settled = true;
				continue;
			}
			if (row.decisions === null) {
				historical.set(status, head);
				continue;
			}
			if (!Array.isArray(row.decisions)) throw new Error("invalid decision list");
			const choices = row.decisions.map((choice) => parseReviewDecision(choice));
			for (const { path, start, title, body, seats } of choices)
				recovered.push({ file: path, line: start, title, body, seats });
			reviewed.decisionStatuses?.push(status);
			holds.delete(status);
			historical.delete(status);
		}
		// The landing also settled the missing uploads its PR released.
		for (const id of closed) if (!historical.has(id) && !unreadable.has(id)) holds.delete(id);
		// A late upload takes precedence over a release, including a historical record.
		for (const id of covered) {
			if (!historical.has(id) && !unreadable.has(id) && holds.delete(id)) released = true;
		}
	} catch (error) {
		// With no known hold, an unreadable history must still prevent publishing a plain pass.
		if (requested.size || (!holds && !reviewed.decisions?.length)) throw error;
		lookupFailed = true;
		settled = false;
		deps.warn(`cannot recover review decisions: ${String(error)}`);
	}
	if (recovered.length) reviewed.decisions = mergeDecisions(reviewed.decisions ?? [], recovered);
	for (const status of requested) {
		if (!holds?.has(status)) throw new ReviewInputError(`cannot release ${status}: not held as missing`);
		if (historical.has(status)) throw new ReviewInputError(`cannot release ${status}: its upload is historical`);
		releases.set(status, holds.get(status)!);
		holds.delete(status);
	}
	const empty = !reviewed.decisions?.length && !requested.size && !released;
	// Any empty list left only repeated the holds a landing settled, so nothing still waits on the maintainer.
	if (holds?.size === 0 && empty && settled) return;
	if (!holds || holds.size || empty) {
		const missing: UnrecoveredDecisionHold[] = [];
		if (holds) {
			for (const [status, head] of holds) {
				const cause = historical.has(status)
					? "historical"
					: lookupFailed || unreadable.has(status)
						? "unreadable"
						: "missing";
				missing.push({ head, status, cause });
			}
		}
		reviewed.incompleteDecisions = missing;
	}
	return releases;
}

/** Publish the final GitHub verdict once, then hand the telemetry to the records queue. */
export async function recordRounds(
	root: string,
	reviewed: Reviewed,
	deps: ReviewSource & { env: NodeJS.ProcessEnv; fetch: typeof fetch } & {
		enqueue(upload: ReviewUpload, hold: boolean): Promise<string | null>;
	},
): Promise<Recorded> {
	// A clean or accepted lone retry cannot supersede a full review's status or settle its posted findings.
	if (
		reviewed.partial &&
		(reviewed.accepted !== undefined || reviewed.rounds.every((round) => openFindings(round).length === 0))
	)
		return { skipped: "complete the review without --harness to record it" };
	const pull = await openPull(root, reviewed.base.ref, reviewed.branch, deps);
	if ("skipped" in pull) return { skipped: pull.skipped };
	// A PR that replaced the one the run was sized and seated for, as one opened upstream during the round, may need more
	// review than it got.
	if (
		reviewed.pull !== undefined &&
		(reviewed.pull.repository !== pull.repository || reviewed.pull.number !== pull.number)
	)
		throw new Error(
			`the round was sized for ${reviewed.pull.repository}#${reviewed.pull.number}, but ${reviewed.branch}'s open PR is now ${pull.url}; review it again`,
		);
	// A contributor PR opened after preflight missed the review of its body and the contributor rules.
	if (reviewed.pull === undefined && reviewed.body === undefined && !(await pull.author()).writer)
		throw new Error(`${pull.url} opened during review and needs a contributor security pass; review it again`);
	const [owner, repo] = pull.repository.split("/") as [string, string];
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
	const releases =
		outcome !== "findings open" && pull.canPush !== false
			? await recoverDecisions(pull, { owner, repo }, reviewed, deps)
			: undefined;
	// Even when a release completes an empty list the maintainer still owes the PR a pick.
	const decisions =
		releases !== undefined || reviewed.incompleteDecisions !== undefined || !!reviewed.decisions?.length;
	const verdict =
		pull.canPush === false
			? { skipped: `you cannot push to ${pull.repository}, so only a maintainer's round counts` }
			: await pull.attest({
					head: reviewed.head,
					from: mergeBase,
					state: outcome === "findings open" ? "failure" : "success",
					description: attestation(outcome, security, { decisions, locked: reviewed.checkpoint }),
				});
	const at = { repository: pull.repository, number: pull.number };
	// Pin sessions to the PR repository so upload never walks from a private fork to its public parent.
	const on = {
		url: pull.url,
		...(pull.location !== "upstream" && { fork: { repository: pull.repository, id: pull.repositoryId } }),
	};
	const explicitAccept = reviewed.acceptedBy === "maintainer";
	const attested = "id" in verdict;
	// Explicit --accept and moved-head carries have no review order. A new head's status cannot order source rounds.
	const order = attested && !explicitAccept && !moved ? (reviewed.replayOrder ?? verdict.id) : undefined;
	const result = attested ? on : { ...on, status: verdict };
	// Explicit `--accept` ran no new reviewer rounds, so if GitHub did not attest it, upload nothing.
	if (!attested && explicitAccept) return result;
	// For an advisor-accepted run whose status could not be attested, upload the real rounds as `findings open` without
	// deferring findings, and commit acceptance to local state only when attested.
	const recordedOutcome: RunOutcome = !attested && reviewed.acceptedBy === "advisor" ? "findings open" : outcome;
	// Reposting a session and round replaces its stored row. Keep it on the commit the reviewer actually read.
	const run = {
		...reviewRun(root, reviewed, {
			...at,
			base: pull.base,
			mergeBase: moved?.mergeBase ?? mergeBase,
			...(order !== undefined && { order }),
		}),
		outcome: recordedOutcome,
		...(recordedOutcome === "findings accepted" && reviewed.acceptedBy && { acceptedBy: reviewed.acceptedBy }),
	};
	const hold = attested && recordedOutcome !== "findings open" && decisions;
	const recorded: Pick<ReviewedRun, "status" | "decisions" | "coveredStatuses"> = attested
		? { status: verdict.node }
		: {};
	if (hold || reviewed.decisions?.length) {
		if (releases?.size) recorded.coveredStatuses = [...releases.keys()];
		// An explicit empty list on a hold attests propagation only.
		recorded.decisions = (reviewed.decisions ?? []).map(({ file, line, title, body, seats }) => ({
			path: file,
			start: line,
			end: line,
			title,
			body,
			seats,
		}));
	}
	if (hold && "id" in verdict) reviewed.decisionStatuses?.push(verdict.node);
	const upload: ReviewUpload = {
		repositoryId: pull.repositoryId,
		runs: moved
			? [
					{
						...at,
						...recorded,
						head: reviewed.head,
						...reviewMetadata(root, reviewed, mergeBase, reviewed.head),
						base: { ref: pull.base, sha: mergeBase },
						outcome: explicitAccept ? "findings accepted" : "passed",
						...(explicitAccept && { acceptedBy: "maintainer" as const }),
						rulesVersion: version,
						rounds: [],
						carried: {
							from: moved.head,
							reason: reviewed.accepted ?? "Identical diff from the merge base.",
						},
					},
					{ ...run, ...recorded },
				]
			: [{ ...run, ...recorded }],
		outcomes: reviewed.outcomes(at, attested),
	};
	const skipped = await deps.enqueue(upload, hold);
	if (skipped === null || (attested && reviewed.accepted !== undefined) || hold)
		reviewed.recorded?.(skipped === null ? at : null, reviewed, order);
	if (releases?.size && "id" in verdict) {
		const lines = [...releases].map(([id, head]) => `- \`${id}\` on ${head}`);
		const body = [
			`Missing review uploads released on ${reviewed.head} by \`${verdict.node}\`.`,
			"",
			...lines,
			"",
			`Reason: ${reviewed.accepted}`,
		].join("\n");
		try {
			await pull.comment(body);
		} catch (error) {
			deps.warn(`could not post release comment (${String(error)}):\n${body}`);
		}
	}
	return skipped === null ? result : { ...result, post: { skipped } };
}

/**
 * A contributor PR's security pass as a run left it, bound to the PR body it read; none for a writer's PR. It is clear
 * only when every reviewer reported it clear on this very head and none left a `Security pass:` finding open, whatever
 * else stays open, so a round of another head never clears this one, nor does a maintainer's acceptance: it must be
 * fixed and reviewed again.
 */
export async function securityOf(
	reviewed: Pick<Reviewed, "partial" | "body" | "head" | "rounds">,
): Promise<Security | undefined> {
	if (reviewed.body === undefined) return undefined;
	const clear = reviewed.rounds.every(
		(round) =>
			round.head === reviewed.head &&
			round.securityPass === "clear" &&
			!openFindings(round).some((finding) => securityFinding(finding.title)),
	);
	return {
		body: await bodyDigest(reviewed.body),
		pass: !reviewed.partial && reviewed.rounds.length > 0 && clear ? "clear" : "failed",
	};
}

/** How a run left its head, as its status and post name it. */
function runOutcome(reviewed: Reviewed): RunOutcome {
	if (!passed(reviewed)) return "findings open";
	if (reviewed.accepted !== undefined) return "findings accepted";
	return "passed";
}

/** The second reviewer a run did not need, as its post names it. */
function spared({ harness, model, effort }: Unneeded) {
	return { harness, model, effort };
}

function postedFinding({ file, line, severity, title, body }: Finding) {
	return { path: file, start: line, end: line, severity, title, body };
}

const RULES = [
	...INSTRUCTIONS,
	"**/CONTRIBUTING.md",
	"**/.codex/rules/",
	"**/.codex/skills/",
	"packages/cli/assets/CONTEXT.md",
	"packages/cli/assets/context/",
	"packages/cli/assets/skills/",
];

function reviewMetadata(root: string, reviewed: Reviewed, base: string, head: string) {
	// A rename out of a guarded path counts as much as a rename into one.
	const paths = git(root, ["diff", "--no-renames", "--name-only", "-z", base, head, "--"]).split("\0");
	return {
		authorAccess: reviewed.body === undefined ? ("write" as const) : ("read" as const),
		changedCodeowners: paths.some((path) => path === "CODEOWNERS" || path === "docs/CODEOWNERS"),
		changedGithub: paths.some((path) => path.startsWith(".github/")),
		changedRules: paths.some((path) => RULES.some((pattern) => matches(pattern, path))),
	};
}

/**
 * A run as Kixel Quest stores it, for PR `number` of `repository` into `base`, its head diffed from `mergeBase`, ordered
 * by the id of the status it set before posting, where it set one.
 */
function reviewRun(
	root: string,
	reviewed: Reviewed,
	pull: { repository: string; number: number; base: string; mergeBase: string; order?: number },
): ReviewedRun {
	// Ingest keys a run by its first turn. Leave the CLI's finding order alone.
	const rounds = [...reviewed.rounds];
	const index = rounds.findIndex((round) => round.seat === reviewed.runSeat);
	if (index > 0) rounds.unshift(...rounds.splice(index, 1));
	return {
		repository: pull.repository,
		number: pull.number,
		head: reviewed.moved?.head ?? reviewed.head,
		...reviewMetadata(root, reviewed, pull.mergeBase, reviewed.moved?.head ?? reviewed.head),
		checkpoint: reviewed.postedCheckpoint,
		base: { ref: pull.base, sha: pull.mergeBase },
		outcome: runOutcome(reviewed),
		rulesVersion: version,
		level: reviewed.level,
		disputes: reviewed.disputes,
		...(reviewed.unneeded && { unneeded: spared(reviewed.unneeded) }),
		rounds: rounds.map((round) => ({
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
