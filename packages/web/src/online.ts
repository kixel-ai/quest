import type { Api } from "./github";
import type { Db } from "./store";

// Online reviewers: the bots that review a PR on GitHub, such as CodeRabbit and Pullfrog. A closed PR's read keeps
// their review threads, from which each review becomes a round and each thread a bot opened a finding, settled by how
// the thread ended. A reviewer that runs in the repository's Actions also prints its seat and cost in its run's log,
// which the run's read keeps.

/** A review thread as the closed PR's read keeps it, as GitHub's GraphQL API answers. */
export interface Thread {
	path: string | null;
	originalLine: number | null;
	originalStartLine: number | null;
	comments: {
		nodes: {
			/** GitHub's id as a decimal string, since it outgrows GraphQL's 32-bit `databaseId`. */
			fullDatabaseId: string;
			author: { login: string } | null;
			body: string;
			createdAt: string;
			pullRequestReview: { fullDatabaseId: string } | null;
		}[];
	};
}

/** A review as the REST API lists it. */
export interface Review {
	id: number;
	user: { login: string; type?: string } | null;
	state: string;
	submitted_at: string | null;
	commit_id: string | null;
}

/**
 * How a finding settled: the PR changed in response, it was left to later work, it was settled without a change, or
 * its thread does not say.
 */
export type Outcome = "fixed" | "deferred" | "refuted" | "uncertain";

/** A reviewer's login as GraphQL names it: an App's REST login without `[bot]`. */
export const reviewerOf = (login: string) => login.replace(/\[bot\]$/, "");

// What a reply that settles a finding opens with.
const OPENS: [Outcome, RegExp][] = [
	["fixed", /^(fixed|addressed|done|removed|settled by removal)\b/i],
	["deferred", /^deferred\b/i],
	["refuted", /^(refuted|declined|won't fix|not fixing|not changing|leaving|accepted as is|kept as is|no change)\b/i],
];
// What it says further in, after an acknowledgement such as `Agreed:` or `Valid:`.
const SAYS: [Outcome, RegExp][] = [
	// Unless negated or still to come, as `Not fixed in this PR` or `this will be fixed in #123`.
	["fixed", /(?<!\b(not|never|isn't|wasn't|be) )\b(fixed|addressed) (in|at)\b/i],
	["deferred", /\bdeferred\b/i],
	["refuted", /\b(no change on this head|not changing this)\b/i],
];
// A fix the reply says a commit made, its hash bare, in backticks, or after `commit`, which alone outweighs a deferral or refutation in the same reply.
const COMMITTED = /(?<!\b(not|never|isn't|wasn't|be) )\b(fixed|addressed) (in|at) (commit )?`?[0-9a-f]{7,40}\b/i;
// The reviewer withdrawing its finding, as CodeRabbit does on a refutation it accepts.
const WITHDRAWN = /\bwithdraw (the|this|my) finding\b/i;
// The mark CodeRabbit adds to its finding once a later commit addressed it.
const ADDRESSED = /✅ Addressed in commits? [0-9a-f]{7,40}/;

/** What one reply says of the finding, or null when it says nothing. */
function verdict(body: string, reviewer: boolean): Outcome | null {
	if (reviewer) return WITHDRAWN.test(body) ? "refuted" : null;
	// Past any quote of the finding and any mention of its reviewer.
	const text = body
		.replace(/^(\s*>.*\n)+/, "")
		.trim()
		.replace(/^@\S+\s*/, "");
	const said = (outcomes: [Outcome, RegExp][]) => outcomes.find(([, pattern]) => pattern.test(text))?.[0];
	const opens = said(OPENS);
	if (opens === "fixed") return "fixed";
	// A deferral or refutation stands unless a commit fixed it after all, as in `Declined at first. Fixed in 3ff26a1.`,
	// since `Deferred: this will be fully fixed in #123` promises a fix the PR never made.
	const other = opens ?? said(SAYS.filter(([outcome]) => outcome !== "fixed"));
	if (other !== undefined) return COMMITTED.test(text) ? "fixed" : other;
	return said(SAYS) ?? null;
}

/**
 * How the finding that opens `thread` settled. Fixed when any reply says the PR changed in response, or its reviewer
 * marked it addressed: a finding the PR changed for was accepted, whatever its thread said before or after. Otherwise
 * the last reply that defers or refutes it decides, and uncertain when none does. The reply that decided it comes back
 * as the reason. On 2026-11-25 it agreed with a hand-labelled sample of 194 CodeRabbit and Pullfrog threads from five
 * repositories on 189, and on 106 of the 109 labelled after it was written. Four misses were uncertain where a reply
 * settled the finding in other words; the fifth, a refutation CodeRabbit later marked addressed, counts as fixed.
 */
export function settle(thread: Thread): { outcome: Outcome; reason: string | null } {
	const [first, ...replies] = thread.comments.nodes;
	const reviewer = first?.author?.login ?? null;
	let last: { outcome: Outcome; body: string } | null = null;
	for (const reply of replies) {
		const said = verdict(reply.body, reply.author?.login === reviewer);
		if (said === "fixed") return { outcome: "fixed", reason: excerpt(reply.body) };
		if (said !== null) last = { outcome: said, body: reply.body };
	}
	const addressed = first === undefined ? null : ADDRESSED.exec(first.body);
	if (addressed) return { outcome: "fixed", reason: addressed[0] };
	return last === null ? { outcome: "uncertain", reason: null } : { outcome: last.outcome, reason: excerpt(last.body) };
}

/** The longest reason or title a finding keeps, in characters. */
const EXCERPT = 300;

/** A comment's text as one line, without markup a reader never sees, cut short. */
function excerpt(body: string): string {
	const text = body
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<details>[\s\S]*?<\/details>/g, "")
		.replace(/<[^>]+>/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const chars = [...text];
	return chars.length <= EXCERPT ? text : `${chars.slice(0, EXCERPT - 1).join("")}…`;
}

// CodeRabbit opens a finding with its severity in bold, then its title in bold: `**Major** · ... **Title.**`.
const SEVERITY = /^\s*\*\*(?:<picture>[\s\S]*?<\/picture>\s*)?(critical|major|minor|trivial|nitpick|info)\*\*/i;
const BOLD = /^\s*\*\*([^*\n]+)\*\*\s*$/m;
// Pullfrog titles its technical details with a heading.
const HEADING = /^# (.+)$/m;

/** A finding's severity and title, where its text gives them. */
export function describe(body: string): { severity: string | null; title: string } {
	const text = body.replace(/<!--[\s\S]*?-->/g, "").trim();
	const severity = SEVERITY.exec(text)?.[1]?.toLowerCase() ?? null;
	const rest = severity === null ? text : text.slice(text.indexOf("\n") + 1);
	const title = BOLD.exec(rest)?.[1] ?? HEADING.exec(text)?.[1] ?? text.split(/(?<=\.)\s|\n/)[0] ?? "";
	return { severity, title: excerpt(title) };
}

/** A round an online reviewer submitted, and the findings it opened. */
export interface Round {
	id: string;
	reviewer: string;
	head: string | null;
	round: number;
	at: number;
	findings: {
		id: string;
		path: string | null;
		start: number | null;
		end: number | null;
		severity: string | null;
		title: string;
		outcome: Outcome;
		reason: string | null;
	}[];
}

/**
 * Each review a bot submitted on a PR, as a round of that bot, and each thread it opened in one, as a finding. A thread
 * whose review GitHub no longer names joins the bot's round submitted last before it.
 */
export function rounds(reviews: Review[], threads: Thread[]): Round[] {
	const found: Round[] = [];
	const count = new Map<string, number>();
	const sorted = reviews
		.filter((r) => r.user?.type === "Bot" && r.submitted_at !== null && r.state !== "PENDING")
		.sort((a, b) => Date.parse(a.submitted_at as string) - Date.parse(b.submitted_at as string));
	for (const review of sorted) {
		const reviewer = reviewerOf(review.user?.login ?? "");
		const round = (count.get(reviewer) ?? 0) + 1;
		count.set(reviewer, round);
		found.push({
			id: `github:${review.id}`,
			reviewer,
			head: review.commit_id,
			round,
			at: Date.parse(review.submitted_at as string),
			findings: [],
		});
	}
	const byId = new Map(sorted.map((review, i) => [String(review.id), found[i] as Round]));
	for (const thread of threads) {
		const first = thread.comments.nodes[0];
		if (first === undefined) continue;
		const reviewer = reviewerOf(first.author?.login ?? "");
		const review = first.pullRequestReview?.fullDatabaseId;
		const at = Date.parse(first.createdAt);
		const round =
			(review === undefined ? undefined : byId.get(review)) ??
			found.filter((r) => r.reviewer === reviewer && r.at <= at).at(-1);
		if (round === undefined || round.reviewer !== reviewer) continue;
		const end = thread.originalLine;
		round.findings.push({
			id: `github:${first.fullDatabaseId}`,
			path: thread.path,
			start: thread.originalStartLine ?? end,
			end,
			...describe(first.body),
			...settle(thread),
		});
	}
	return found;
}

const COMMENT = "fullDatabaseId author { login } body createdAt pullRequestReview { fullDatabaseId }";

const THREADS = `query ReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			reviewThreads(first: 50, after: $after) {
				pageInfo { hasNextPage endCursor }
				nodes {
					id path originalLine originalStartLine
					comments(first: 100) {
						pageInfo { hasNextPage endCursor }
						nodes { ${COMMENT} }
					}
				}
			}
		}
	}
}`;

// The comments of one thread past its first page.
const COMMENTS = `query ThreadComments($id: ID!, $after: String) {
	node(id: $id) {
		... on PullRequestReviewThread {
			comments(first: 100, after: $after) {
				pageInfo { hasNextPage endCursor }
				nodes { ${COMMENT} }
			}
		}
	}
}`;

type Comments = Thread["comments"] & { pageInfo: { hasNextPage: boolean; endCursor: string | null } };

/** Every review thread on a PR. */
export async function threads(client: Api, repo: { owner: string; name: string }, number: number): Promise<Thread[]> {
	const found: Thread[] = [];
	for (let after: string | null = null; ; ) {
		const data: {
			repository: {
				pullRequest: {
					reviewThreads: {
						pageInfo: { hasNextPage: boolean; endCursor: string | null };
						nodes: (Omit<Thread, "comments"> & { id: string; comments: Comments })[];
					};
				} | null;
			} | null;
		} = await client.graphql(THREADS, { owner: repo.owner, repo: repo.name, number, after });
		const page = data.repository?.pullRequest?.reviewThreads;
		if (!page) throw new Error(`GitHub has no pull request ${repo.owner}/${repo.name}#${number}`);
		for (const { id, path, originalLine, originalStartLine, comments } of page.nodes) {
			const nodes = [...comments.nodes];
			for (let more = comments.pageInfo; more.hasNextPage; ) {
				const next: { node: { comments: Comments } | null } = await client.graphql(COMMENTS, {
					id,
					after: more.endCursor,
				});
				if (!next.node) throw new Error(`GitHub has no review thread ${id}`);
				nodes.push(...next.node.comments.nodes);
				more = next.node.comments.pageInfo;
			}
			found.push({ path, originalLine, originalStartLine, comments: { nodes } });
		}
		if (!page.pageInfo.hasNextPage) return found;
		after = page.pageInfo.endCursor;
	}
}

/** What an online reviewer's run log says of its seat and cost. */
export interface Spent {
	harness: string | null;
	model: string | null;
	effort: string | null;
	input: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	output: number | null;
	cost: number | null;
}

/** An online reviewer that runs in a repository's Actions: which runs are its, and what its log says. */
interface Runner {
	/** Its name, as its reviews name it. */
	reviewer: string;
	/** The PR a run of it reviews, from the run's name. */
	pull(name: string): number | null;
	/** Its seat and cost, from its log; null when the log reports neither, as when it failed before starting. */
	spent(log: string): Spent | null;
}

// Each line of an Actions log opens with its timestamp.
const LINES = /^(?:\S+Z )?(.*)$/gm;

/** Pullfrog's: its own lines name the seat it resolved, and a table closes the run with its tokens and cost. */
const PULLFROG: Runner = {
	reviewer: "pullfrog",
	pull: (name) => {
		const found = /#(\d+)\b/.exec(name);
		return found ? Number(found[1]) : null;
	},
	spent(log) {
		const lines = [...log.matchAll(LINES)].map((m) => m[1] ?? "");
		const said = (key: string) =>
			lines
				.find((line) => line.startsWith(`» ${key}:`))
				?.slice(`» ${key}:`.length)
				.trim() ?? null;
		// `anthropic/claude-opus-5-5 (resolved from anthropic/claude-opus)`
		const model =
			said("model")
				?.split(/\s/)[0]
				?.replace(/^[^/]+\//, "") ?? null;
		const harness = said("agent")?.split(/\s/)[0] ?? null;
		const effort = said("effort");
		const cells = (line: string) =>
			line
				.replace(/^║|║$/g, "")
				.split("│")
				.map((cell) => cell.trim());
		const header = lines.findIndex((line) => line.startsWith("║") && line.includes("Cost ($)"));
		const names = header < 0 ? [] : cells(lines[header] as string);
		const rows = header < 0 ? [] : lines.slice(header + 1).filter((line) => line.startsWith("║"));
		// A cell that is not a number leaves its total unknown, never a smaller one.
		const sum = (name: string) => {
			const at = names.indexOf(name);
			if (at < 0 || rows.length === 0) return null;
			const values = rows.map((row) => Number(cells(row)[at] || Number.NaN));
			return values.every(Number.isFinite) ? values.reduce((total, n) => total + n, 0) : null;
		};
		const spent: Spent = {
			harness,
			model,
			effort,
			input: sum("Input"),
			cacheRead: sum("Cache Read"),
			cacheWrite: sum("Cache Write"),
			output: sum("Output"),
			cost: sum("Cost ($)"),
		};
		return model === null && spent.cost === null ? null : spent;
	},
};

/** The online reviewers that run in Actions, by the login that starts their runs. */
const RUNNERS = new Map<string, Runner>([["pullfrog[bot]", PULLFROG]]);

/** The online reviewer whose run this is, from who started its first attempt, since a person may rerun it. */
export const runnerOf = (run: { actor?: { login: string } | null }): Runner | null =>
	RUNNERS.get(run.actor?.login ?? "") ?? null;

/** An online reviewer's work on one closed PR: its rounds, its findings by how they settled, and what its runs cost. */
export interface Work {
	repositoryId: number;
	number: number;
	reviewer: string;
	rounds: number;
	findings: Record<Outcome, number>;
	/** What its runs on the PR reported they cost in US dollars; null when none of them did, or it reports none. */
	cost: number | null;
	/** Whether every run of it on the PR reported its cost, so `cost` is not a lower bound. */
	complete: boolean;
}

/** Each online reviewer's work on each PR that closed in [`since`, `until`), from one repository's `db`. */
export async function work(db: Db, since: number, until: number): Promise<Work[]> {
	const { results } = await db
		.prepare(
			`WITH closed AS (
			SELECT repository_id, number FROM closed_pulls WHERE closed_at >= ?1 AND closed_at < ?2
		),
		-- A reviewer charged for a run that submitted no review still worked on the PR, so its runs name it too.
		pulls AS (
			SELECT o.repository_id, o.number, o.reviewer FROM review_rounds o
			JOIN closed c ON c.repository_id = o.repository_id AND c.number = o.number WHERE o.origin = 'forge'
			UNION
			SELECT u.repository_id, u.number, u.reviewer FROM review_runs u
			JOIN closed c ON c.repository_id = u.repository_id AND c.number = u.number
		)
		SELECT w.repository_id, w.number, w.reviewer,
			(SELECT COUNT(*) FROM review_rounds o WHERE o.repository_id = w.repository_id AND o.number = w.number
				AND o.reviewer = w.reviewer AND o.origin = 'forge') AS rounds,
			(SELECT json_group_object(outcome, n) FROM (SELECT f.outcome, COUNT(*) AS n FROM review_findings f
				JOIN review_rounds o ON o.repository_id = f.repository_id AND o.number = f.number AND o.id = f.round_id
				WHERE f.repository_id = w.repository_id AND f.number = w.number AND o.reviewer = w.reviewer
					AND f.origin = 'forge' GROUP BY f.outcome)) AS findings,
			(SELECT sum(cost) FROM review_runs u WHERE u.repository_id = w.repository_id AND u.number = w.number
				AND u.reviewer = w.reviewer) AS cost,
			(SELECT COUNT(*) FROM review_runs u WHERE u.repository_id = w.repository_id AND u.number = w.number
				AND u.reviewer = w.reviewer AND u.cost IS NULL) AS unpriced
		FROM pulls w`,
		)
		.bind(since, until)
		.all<{
			repository_id: number;
			number: number;
			reviewer: string;
			rounds: number;
			findings: string | null;
			cost: number | null;
			unpriced: number;
		}>();
	return results.map((row) => {
		const counted = JSON.parse(row.findings ?? "{}") as Partial<Record<Outcome, number>>;
		return {
			repositoryId: row.repository_id,
			number: row.number,
			reviewer: row.reviewer,
			rounds: row.rounds,
			findings: {
				fixed: counted.fixed ?? 0,
				deferred: counted.deferred ?? 0,
				refuted: counted.refuted ?? 0,
				uncertain: counted.uncertain ?? 0,
			},
			cost: row.cost,
			complete: row.cost !== null && row.unpriced === 0,
		};
	});
}
