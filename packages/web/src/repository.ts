import { DurableObject } from "cloudflare:workers";
import {
	addsPlans,
	branchQuest,
	type ChangedFile,
	changedPaths,
	forgeJson,
	handBackWaits,
	handedBack,
	isHoldLabel,
	isQuest,
	type OpenPull,
	onMaintainer,
	parse,
	questBranch,
	RISK_FILE,
	refused,
	type Status,
	waits,
} from "@kixel-ai/quest-core/core";
import {
	type BaseNeeds,
	type GitHubReadDependencies,
	GitHubReader,
	held,
	pullRequestStatus,
	requiredOf,
} from "@kixel-ai/quest-core/github";
import { Access, holds } from "./access";
import * as alert from "./alert";
import * as auth from "./auth";
import { Cache } from "./cache";
import * as cards from "./cards";
import * as coverage from "./coverage";
import { fromBase64, randomToken } from "./crypto";
import * as decisions from "./decisions";
import { closed, type Reader, recordedSize, reopened, scores, stream } from "./forge";
import { Api, type Cached, GitHubError, GitHubGraphQLError } from "./github";
import * as inbox from "./inbox";
import { installationClient } from "./installation";
import { COMPARE_FILES } from "./lists";
import { notify, viewers } from "./live";
import * as milestones from "./milestones";
import * as own from "./own";
import * as queues from "./queue";
import * as raw from "./raw";
import * as reads from "./reads";
import { type Checked, derived, indexFix, POSTS, posted, postIndexBackfilling } from "./records";
import * as rederive from "./rederive";
import { DERIVATION } from "./rederive.gen";
import * as release from "./release";
import { SCHEMA } from "./reread.gen";
import { linked, localReviews } from "./review";
import {
	covering,
	type Rules,
	readRisk,
	readRules,
	returnBranch,
	returning,
	riskEntry,
	rulesOf,
	unmergeable,
	withoutLow,
} from "./risk";
import * as rounds from "./rounds";
import { type Read, Reads, readKey, type Unread } from "./runs";
import { Shared } from "./shared";
import * as slugs from "./slugs";
import * as spend from "./spend";
import * as store from "./store";
import * as treeRows from "./tree";
import * as workflow from "./workflow";

/** Whether person `?1` maintains the repository whose id `id` binds, as SQL, for a write that acts for them. */
const maintained = (id: string) =>
	`EXISTS (SELECT 1 FROM repositories r WHERE r.id = ${id} AND ${holds(Access.maintain)})`;

/** A repository the App is installed on, as its installation lists it. */
export interface Info {
	id: number;
	installationId: number;
	owner: string;
	name: string;
	defaultBranch: string;
	private: boolean;
}

/** What a webhook says changed. */
interface Change {
	tree?: boolean;
	claims?: boolean;
	statuses?: boolean;
	pulls?: number[];
	heads?: string[];
	runs?: Read[];
	/** A branch a push moved, which marks the status of the open PRs based on it. */
	base?: string;
	/** A commit a check finished or a status settled on, which marks the status of the open PRs at it. */
	commit?: string;
	/**
	 * The status on `commit` is a `quest review` one, which also marks each open PR that had the commit as its head: a
	 * review record carried to a later head names an older one, whose status decides whether it counts.
	 */
	reviewed?: boolean;
	/**
	 * A writer's review post named `pulls`, not a webhook, so a number may be no pull request's, as an issue's: a read
	 * that finds no pull request at a number only posts marked clears its mark.
	 */
	posted?: true;
}

/** The trigger of a mark a review post made, which tells it from a webhook's. */
const POSTED = "review_post";

/** What kind of delivery can ask the index to do this work. */
function webhookTrigger(marks: Change): string {
	if (marks.posted) return POSTED;
	if (marks.pulls?.length) return "pull_request_activity";
	if (marks.tree || marks.claims || marks.base !== undefined) return "push";
	if (marks.runs?.some((read) => read.kind === "run")) return "workflow_run";
	if (marks.heads?.length) return marks.commit === undefined ? "workflow_job" : "check_suite";
	if (marks.commit !== undefined) return marks.reviewed ? "review_status" : "check_run_or_status";
	return "rules_change";
}

/** What webhooks said changed since the last read. */
interface Marks {
	/** Bumped by every mark, so a read clears only the marks it saw. */
	version: number;
	/** Read everything again, as for a repository just added. */
	all: boolean;
	tree: boolean;
	/** Re-derive which quests are claimed, as when a `quest/` branch is created or deleted or a PR opens or closes. */
	claims: boolean;
	/** Read every open pull request's status again, as when the checks its base requires may have changed. */
	statuses: boolean;
	pulls: number[];
	/**
	 * Pull requests whose checks finished or whose base moved, which changes only what their status reads: each is read
	 * again by its status alone. Marks stored before these were kept have none.
	 */
	checked?: number[];
	/** Every marked SHA, so a Worker rolled back before handoff can still read scoped deliveries. */
	heads?: string[];
	/** Only commit-wide reads. Older Workers stored them in `heads`. */
	unscopedHeads?: string[];
	/** Runs or suites whose webhooks queued a read. */
	runs?: Read[];
	/** By pending work item, the version that last asked for it; a read's cleanup keeps only those newer than it. */
	due?: Record<string, number>;
	/**
	 * By pending work item, each trigger that asked for it and the version it last did: for route accounting, and to
	 * tell a pull request only review posts marked, which may be no pull request's number, from one a webhook marked.
	 */
	triggers?: Record<string, Record<string, number>>;
	/**
	 * The version of the newest mark that is more than CI progress, whose read waits only `BURST`; any newer is CI
	 * progress alone, which waits `PROGRESS`. Marks stored before it was kept count as activity.
	 */
	activity?: number;
}

/** The version of the newest mark in `marks` that is more than CI progress. */
const activityOf = (marks: Marks) => marks.activity ?? marks.version;

function markedRuns(marks?: Marks): Read[] {
	return [
		...(marks?.unscopedHeads ?? marks?.heads ?? []).map((sha) => ({ kind: "head" as const, sha })),
		...(marks?.runs ?? []),
	];
}

/** When each trigger last marked something, so a re-mark is charged to every one that came since a read began. */
type Stamps = Record<string, number>;

/** The time of the newest mark in `stamps`, or 0. */
const latest = (stamps: Stamps | undefined) => Math.max(0, ...Object.values(stamps ?? {}));

/** `stamps` with each of `triggers` marking at `at`. */
const stamp = (stamps: Stamps | undefined, triggers: readonly string[], at: number): Stamps => ({
	...stamps,
	...Object.fromEntries(triggers.map((trigger) => [trigger, at])),
});

/** The units of work a mark asks for. */
function markKeys(marks: Partial<Marks>): string[] {
	return [
		...(["all", "tree", "claims", "statuses"] as const).filter((key) => marks[key]),
		...(marks.pulls ?? []).map((number) => `pull:${number}`),
		...(marks.checked ?? []).map((number) => `check:${number}`),
		...runKeys(marks),
	];
}

/** The units of run-read work a mark asks for, which a read hands to the run queue before it reads anything else. */
function runKeys(marks: Partial<Marks>): string[] {
	return [
		...(marks.heads ?? []).map((sha) => `head:${sha}`),
		...(marks.unscopedHeads ?? []).map((sha) => `unscoped:${sha}`),
		...(marks.runs ?? []).map((read) => `read:${readKey(read)}`),
	];
}

/** Whether only review posts marked pull request `number` in `marks`; a mark with no trigger kept may be a webhook's. */
function postedOnly(marks: Marks, number: number): boolean {
	const triggers = Object.keys(marks.triggers?.[`pull:${number}`] ?? {});
	return triggers.length > 0 && triggers.every((trigger) => trigger === POSTED);
}

/** `marks` with `lists` replaced and the work `keys` name no longer due. */
function forget(marks: Marks, lists: Partial<Marks>, keys: string[]): Marks {
	const due = { ...marks.due };
	const triggers = { ...marks.triggers };
	for (const key of keys) {
		delete due[key];
		delete triggers[key];
	}
	return { ...marks, ...lists, due, triggers };
}

/** The quest tree last indexed: the commit it was read from, its files, and the day its states were derived on. */
/** The commit a repository with no commits is held at. */
const EMPTY = "";

interface Tree {
	/** {@link EMPTY} in a repository with no commits. */
	commit: string;
	files: { path: string; sha: string }[];
	/** Every path at the top of the tree and under `quest/`, so a link there is checked against what exists; absent on a tree
	 * indexed before it was kept. */
	paths?: string[];
	/**
	 * Whether its risk file's `## High` and `## Low` lists were read into `repositories.risk`; absent on a tree indexed
	 * before they were.
	 */
	lowPaths?: true;
	day: string;
}

/**
 * A Merge tap: the person who tapped, the pull request with the head and base its card showed, what else it showed
 * as `cards.shown` writes it, and the follow-ups' answers.
 */
export interface Tap {
	number: number;
	person: number;
	head: string;
	base: string;
	shown: string;
	answered: cards.Answered[];
}

/** A Delete's close not yet checked against a push that beat it: the head its card showed, and who tapped it. */
interface Closing {
	head: string;
	login: string;
}

/** A pull request as GitHub's REST API gives it. */
export interface Pull {
	number: number;
	title: string;
	html_url: string;
	state: string;
	draft: boolean;
	body: string | null;
	created_at: string;
	updated_at: string;
	closed_at: string | null;
	merged_at: string | null;
	merge_commit_sha: string | null;
	user: { id: number; login: string; type?: string } | null;
	labels: { name: string }[];
	head: { ref: string; sha: string; repo: { id: number; full_name: string } | null };
	base: { ref: string };
}

/** An open issue or pull request as GitHub's REST issues listing gives it: a pull request's has `pull_request`. */
interface Issue {
	number: number;
	title: string;
	html_url: string;
	created_at: string;
	user: { login: string } | null;
	labels: ({ name: string } | string)[];
	pull_request?: unknown;
}

/** The label `/quest-import` puts on an issue once a quest tracks it. */
const QUEST_LABEL = "quest";

interface TreeEntry {
	path: string;
	type: string;
	sha: string;
}

interface Ref {
	ref: string;
	object: { sha: string };
}

/** A commit as GitHub's git database returns it. */
interface GitCommit {
	tree: { sha: string };
	parents: { sha: string }[];
}

/** Each list's page ETags, by the list's path. */
type Pages = Record<string, Record<string, string>>;

/** The open pull request rows' fields a sweep compares against the listing. */
interface Known {
	number: number;
	head_sha: string;
	updated_at: string;
	marked_at: number | null;
	status_at: number | null;
}

/** Whether a webhook marked the row since its last read, as a check starting does without asking for one. */
const marked = (row: Known) => row.marked_at !== null && (row.status_at === null || row.marked_at >= row.status_at);

/**
 * A read of every open pull request's status not yet finished: when its first attempt began, under which schema, and
 * each open pull request it or a later read recorded in full, which a retry skips while it is still as recorded.
 */
interface Resumable {
	at: number;
	/** A number when written before the revision was a string. */
	schema: string | number;
	done: Record<number, Recorded>;
}

/** When an open pull request was read for a row recorded in full, and the head and `updated_at` it was read at. */
interface Recorded {
	at: number;
	head: string;
	updated: string;
}

const NO_MARKS: Marks = { version: 0, all: false, tree: false, claims: false, statuses: false, pulls: [] };

/** How long a failed read waits before the alarm tries it again; the sweep also corrects it. */
export const RETRY = 60 * 1000;

/**
 * The work the object's one alarm runs, each at its own time: the index's reads and what follows them, a batch of the
 * run reads waiting, what follows a batch that read any, the workflow series posts marked, the sweep, and each base's
 * queue pass. Each keeps when it is next due under {@link DUE} and its name.
 */
type Task = "index" | "runs" | "ran" | "workflow" | "sweep" | `queue:${string}`;

/** The storage key prefix under which each {@link Task} keeps when it is next due. */
const DUE = "due:";

/**
 * A task under way, which keeps its key until it ends, so one cut short, as by a restart, runs again: whether it was
 * scheduled again meanwhile, which keeps that time, and its end.
 */
interface Run {
	rescheduled: boolean;
	done: Promise<unknown>;
}

/** What a release head's posted check is kept as while it shows pending. */
const PENDING = "pending";
const PENDING_SUMMARY =
	"Kixel Quest is reading this repository's Actions runs, which may hold this release, and reports the check once it has.";

/** The most held attempts a pending release check names, so its summary stays within what GitHub accepts. */
const HELD_SHOWN = 10;

/** Changed with `heldSummary`'s wording, so each head already held is reported again with the new one. */
const HELD_WORDING = 2;

/** What a pending release check shows while `held`, default-branch run attempts it gave up reading, hold it. */
function heldSummary(info: Info, held: Unread[]): string {
	// Text a repository's authors or GitHub control goes into code spans, which no markup in it can leave.
	const code = (text: string) => `\`${text.replaceAll(/[`\r\n]+/g, " ")}\``;
	const lines = held.slice(0, HELD_SHOWN).map((u) => {
		const run = `https://github.com/${info.owner}/${info.name}/actions/runs/${u.run}/attempts/${u.attempt}`;
		return `- [run ${u.run} attempt ${u.attempt}](${run}), ${code(u.workflow || "a workflow")} on ${code(u.branch || "the default branch")}: ${code(u.error)}`;
	});
	if (held.length > HELD_SHOWN) lines.push(`- and ${held.length - HELD_SHOWN} more`);
	return `${PENDING_SUMMARY}\n\nThese runs on the default branch could not be read for a day, so Kixel Quest cannot tell whether they hold this release. Each holds it until a read of it succeeds. A run that had not finished is read again once GitHub reports it changed; a finished one waits for a maintainer to Retry or Clear it under Unread runs on Kixel Quest's factory page.\n\n${lines.join("\n")}`;
}

/**
 * How long a mark waits for the rest of its burst before it is read. Deliveries come in bursts, such as a review's
 * comments, and a read takes seconds, so reading at once read each pull request again after nearly every delivery.
 */
const BURST = 10 * 1000;

/**
 * How long a mark that is only CI progress, a check, a status, or a finished suite, waits instead: a run of many
 * jobs sends deliveries as each starts and ends for as long as it runs.
 */
const PROGRESS = 30 * 1000;

/**
 * How long the workflow series wait after a replay of posts marked them, so a burst of uploads derives them once.
 */
const REFRESH = 60 * 1000;

/**
 * How long after a person's last answer in a repository its answers wait to travel in one pull request: one sitting.
 */
export const SITTING = 5 * 60 * 1000;

/** The characters of answers a decision pull request's body lists, well under GitHub's 65,536 with its fixed text. */
const SUMMARY = 60_000;

/** Each base branch's required checks, read once for a read of many pull requests. */
type Bases = Map<string, { needs: BaseNeeds; at: number }>;

/** A read of one open pull request to write as its row. */
interface Write {
	/** As GitHub answered it when `fetched` began. */
	pull: Pull;
	fetched: number;
	/** The ETags from a probe of this head, when they differ from those already recorded. */
	checks: Pages | null;
	/**
	 * Shares the listed base's required checks across one read of many pull requests; the status read refuses them, and
	 * the read is retried, when the pull request moved to another base since it was listed.
	 */
	bases?: Bases;
	/** Only its checks or its base may have moved since `pull` was read. */
	statusOnly: boolean;
}

/**
 * Whether a repository read everything under the index's current revision, which a marker in src/reread/ changes when
 * the index gains or changes a fact, so each repository reads everything again once rather than keep old rows. That read
 * comes at the first sweep after a deploy, up to 15 minutes later, so cards from old rows show until then; Merge and
 * landing on its own read Quest's status again, but Delete acts on such a card as shown. `String` matches the integer
 * revisions stored before markers to the base the revision keeps.
 */
const current = (stored: unknown) => String(stored) === SCHEMA;

/**
 * The most closed PRs recorded before scores that one sweep reads again, a request each, so an installation's
 * thousands of them fill in over a day or two well within its hourly rate limit.
 */
const SCORES = 20;

/**
 * Records on repository `id`'s row why `err` failed, from when failures began, until a read succeeds; true when the row
 * changed. Its runs object's failures are kept apart, `runs`, so each reader clears only its own.
 */
export async function failed(env: Env, id: number, err: unknown, runs = false): Promise<boolean> {
	const message = err instanceof Error ? err.message : String(err);
	const [error, since] = runs ? ["runs_error", "runs_errored_at"] : ["error", "errored_at"];
	const row = await env.DB.prepare(
		`UPDATE repositories SET ${error} = ?1, ${since} = coalesce(${since}, ?3) WHERE id = ?2 AND ${error} IS NOT ?1`,
	)
		.bind(message, id, Date.now())
		.run();
	return row.meta.changes > 0;
}

/** Clears the failure `failed` recorded on repository `id`'s row for its reader once it reads again; true when there was one. */
export async function cleared(env: Env, id: number, runs = false): Promise<boolean> {
	const [error, since] = runs ? ["runs_error", "runs_errored_at"] : ["error", "errored_at"];
	const row = await env.DB.prepare(
		`UPDATE repositories SET ${error} = NULL, ${since} = NULL WHERE id = ? AND ${error} IS NOT NULL`,
	)
		.bind(id)
		.run();
	return row.meta.changes > 0;
}

/** What Quest's GitHub readers need: the client's `fetch`, its installation's token, and the clock. */
export function deps(client: Api): GitHubReadDependencies {
	return {
		fetch: client.fetch,
		now: () => Date.now(),
		// A wait, such as for a rate limit, longer than the alarm's own retry fails the read instead of holding
		// this object, which runs one operation at a time.
		sleep: (ms) =>
			ms > RETRY
				? Promise.reject(new Error(`GitHub asked to wait ${Math.ceil(ms / 1000)} seconds`))
				: new Promise((resolve) => setTimeout(resolve, ms)),
		readToken: client.token,
		warn: (message) => console.warn(message),
		// A spent quota fails the read, which the alarm retries, rather than holding this object for up to an hour.
		quota: "fail",
	};
}

/** An open pull request as Quest's claim reader lists it. */
function openPull(pull: Pull): OpenPull {
	return {
		number: pull.number,
		url: pull.html_url,
		branch: pull.head.ref,
		sha: pull.head.sha,
		base: pull.base.ref,
		head: pull.head.repo?.full_name ?? null,
		draft: pull.draft,
		created: Date.parse(pull.created_at),
		updated: Date.parse(pull.updated_at),
		handedBack: pull.body !== null && handedBack(pull.body),
		body: pull.body ?? "",
	};
}

/** Whether a statement names a view of the logs here, which must hold them before it reads. */
const VIEWING = new RegExp(`\\b(${[...store.RECORD_TABLES, ...store.METRIC_VIEWS].join("|")})\\b`);

/** Where the object keeps what follows the batches of run reads until it runs. */
const RAN = "runs:ran";

/** The batches of run reads since what follows them last ran: how many, and whether one changed what a page shows. */
interface Ran {
	changed: boolean;
	batches: number;
}

/**
 * The derivation of the posts log the views here last derived it under, once they first derived both logs whole, which
 * a read waits for until then; `true` from a Worker before derivations were named.
 */
const DERIVED = "raw:derived";

/**
 * The slug tracking repository ?1 named ?4 gives it, as `available`: the one it holds or chose, else ?7, its name
 * normalized, unless another repository without a slug shares that name; none while another repository or choice holds
 * it.
 */
const SLUG = `WITH chosen(slug) AS (SELECT coalesce(
	(SELECT slug FROM repositories WHERE id = ?1),
	(SELECT slug FROM repository_slug_choices WHERE repository_id = ?1),
	(SELECT ?7 WHERE NOT EXISTS (SELECT 1 FROM repositories WHERE id <> ?1 AND slug IS NULL AND name = ?4 COLLATE NOCASE)))),
available(slug) AS (SELECT slug FROM chosen
	WHERE NOT EXISTS (SELECT 1 FROM repositories r WHERE r.slug = chosen.slug AND r.id <> ?1)
	AND NOT EXISTS (SELECT 1 FROM repository_slug_choices c WHERE c.slug = chosen.slug AND c.repository_id <> ?1))`;

/** Where the object notes the derivation whose rebuild last failed, and when, which it tries again after a while. */
const REDERIVE_FAILED = "raw:rederive-failed";

/** Where the object notes the report of its last derivation of the posts log until D1 holds it. */
const REPORT = "raw:derived-report";

/** How the views here last derived the posts log, as `posts_derived` holds it. */
interface Report {
	derivation: string;
	unkept: number;
	error: string | null;
	at: number;
}

/** A rebuild of the views of the posts log that failed. */
interface Failed {
	derivation: string;
	at: number;
}

/** The calendar day `## Scheduled` dates are compared against, in UTC. */
function day(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

/**
 * One repository's index: its quest tree with each quest's claim, and its open pull requests with their
 * `quest status` facts, kept in its own SQLite and served through `sql`.
 * For a GitHub repository it is the only writer of its rows, and runs one operation at a time, so a webhook's read,
 * the sweep, and a removal never interleave.
 * Webhooks only mark what changed and an alarm reads it, so a burst of deliveries costs one read; a failed read
 * keeps its marks and the alarm tries again. Its GETs revalidate by ETag, so a read pays only for what changed.
 * It also runs the repository's merge queues, one pass at a time beside those operations, each when poked.
 */
export class Repository extends DurableObject<Env> {
	#tail: Promise<unknown> = Promise.resolve();
	/** An operation changed a row, so whoever can read the repository is told once it ends. */
	#changed = false;
	/** The last time `#tick` gave. */
	#ticked = 0;
	/**
	 * When `#mark` last marked every status, each pull request whole, and each one's status, so a row a read first
	 * inserts is marked too, and a read does not clear a mark that matched an older head.
	 */
	#markedAll: Stamps = {};
	#marked = new Map<number, Stamps>();
	#statusMarked = new Map<number, Stamps>();
	/**
	 * When a push last moved each base branch, and a check or status last came for each commit, which marks the PRs on
	 * that base or at that head, even one whose row a read has yet to write. Each op drops those older than itself.
	 */
	#moved = new Map<string, Stamps>();
	#checked = new Map<string, Stamps>();
	/**
	 * The repository's log in the raw store, which the index's operations append its closed pull requests to, and the
	 * batches of run reads its runs, each through a writer of its own: neither decides anything from the other's rows.
	 */
	#raw?: raw.Writer;
	#runsLog?: raw.Writer;
	/** The posts log as this repository's views derive it, in its own lane, so a post's check never waits on a read. */
	#posted?: raw.Stream;
	#postsTail: Promise<unknown> = Promise.resolve();
	/** The first derivation of the views here under way, which calls that overlap it share. */
	#deriving: Promise<void> | null = null;
	/** The GitHub answers people's reads share, which the webhooks this hears stop serving. */
	#shared = new Shared(this.env);
	/** The answers to this object's own GETs, revalidated by ETag. */
	#cache = new Cache(this.ctx.storage.sql);
	/** The repository's index, in this object's own SQLite. */
	#db = store.local(this.ctx.storage);
	/** The same database as D1's API runs it, where the repository's logs derive their views. */
	#views = store.asD1(this.#db);
	/** The run reads waiting, in this object's own SQLite. */
	#reads = new Reads(this.ctx.storage);
	/** Whether the rows the deploy window may have left in D1 were caught up, so no op asks again. */
	#caughtUp = false;
	/** The catch-up under way, which calls that overlap it share rather than each writing its older read of D1. */
	#catchingUp: Promise<boolean> | null = null;
	/**
	 * Each task the alarm under way runs: a task never runs twice at once, so each base's passes run one at a time,
	 * beside the index's operations.
	 */
	#running = new Map<Task, Run>();
	/** Has the alarm under way look again for tasks due, as when one fell due while others ran. */
	#kick: (() => void) | null = null;
	/** The removal under way, which a pass waits for, so none writes the queue's rows after they are gone. */
	#removal: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(() => this.#openIndex());
	}

	/** Opens the repository's tables and initializes the index from D1 when needed. */
	async #openIndex(): Promise<void> {
		const id = this.#id();
		const unmoved = store.open(this.ctx.storage);
		store.openQueue(this.ctx.storage);
		if (unmoved) await store.copy(this.env, this.ctx.storage, id, Date.now());
		if ((await this.ctx.storage.get<Info>("info")) !== undefined) coverage.begin(this.ctx.storage, Date.now());
		const unverified = this.ctx.storage.sql
			.exec<{ number: number }>(
				`SELECT number FROM pulls WHERE repository_id = ? AND json_extract(review_record, '$.source') = 'post'
				AND json_extract(review_record, '$.pushVerified') IS NOT 1`,
				id,
			)
			.toArray();
		if (unverified.length > 0) await this.#mark({ pulls: unverified.map((row) => row.number) });
	}

	/** The repository this object holds, as its name says. */
	#id(): number {
		const id = Number(this.ctx.id.name);
		if (!Number.isSafeInteger(id))
			throw new Error(`repository object ${this.ctx.id.name ?? this.ctx.id} names no repository`);
		return id;
	}

	/** Once the deploy window has passed, copies the index rows a Worker from before the move wrote to D1 during it. */
	async #catchUp(): Promise<void> {
		if (this.#caughtUp) return;
		this.#catchingUp ??= (async () => {
			const id = this.#id();
			return store.catchUp(this.env, this.ctx.storage, id, Date.now());
		})().finally(() => {
			this.#catchingUp = null;
		});
		this.#caughtUp = await this.#catchingUp;
	}

	/**
	 * Derives the views here from the repository's log and the posts log until the first time both finish, as after the
	 * move or a removal, so a read never answers from views that were never derived, or derived only in part. The log's
	 * view here held only what its runs measured before the record views joined it, so that first time rebuilds it whole.
	 * Once a deploy changes what the posts log derives, as a marker in src/rederive/ says, the first read after it
	 * rebuilds the views of the posts log here from the whole log and swaps them in, so none keeps rows the old derivation
	 * wrote. A rebuild that fails leaves the old views serving, so the index and the queue go on, and is tried again
	 * after {@link rederive.RETRY}; the reviews read refuses any run they hold in part meanwhile.
	 */
	async #ready(): Promise<void> {
		// Read synchronously, as every read of the views asks, without waiting on storage.
		const kv = this.ctx.storage.kv;
		const derived = kv.get<string | boolean>(DERIVED);
		if (kv.get(REPORT) !== undefined) await this.#publish();
		if (derived === DERIVATION) return;
		if (derived !== undefined) {
			const failed = kv.get<Failed>(REDERIVE_FAILED);
			if (failed?.derivation === DERIVATION && Date.now() < failed.at + rederive.RETRY) return;
		}
		this.#deriving ??= (async () => {
			const id = this.#id();
			// Rebuilt whole even the first time, since a Worker may have replayed posts here, under an older derivation,
			// before any read derived the views.
			if (derived === undefined) {
				await this.#log(id).rebuild();
				await this.#posts(() => raw.rebuild(this.env, this.#postsStream()));
			} else
				try {
					await this.#posts(() => raw.rebuild(this.env, this.#postsStream()));
				} catch (err) {
					console.error(`repository ${id} failed to rebuild its views of the posts log under ${DERIVATION}`, err);
					await this.ctx.storage.put(REDERIVE_FAILED, { derivation: DERIVATION, at: Date.now() } satisfies Failed);
					await this.#recordDerived(id, err instanceof Error ? err.message : String(err));
					return;
				}
			await this.#derivedUnder(id);
		})().finally(() => {
			this.#deriving = null;
		});
		await this.#deriving;
	}

	/** Notes that the views here derived both logs whole under the current derivation, here and in D1. */
	async #derivedUnder(id: number): Promise<void> {
		await this.#recordDerived(id, null);
		await this.ctx.storage.put(DERIVED, DERIVATION);
		await this.ctx.storage.delete(REDERIVE_FAILED);
	}

	/**
	 * Records how many review runs the views here hold in part under the current derivation, and why deriving it failed,
	 * if it did, for the deploy's check: noted here first, then published to D1's `posts_derived` by `#publish`,
	 * which a later read tries again while D1 refuses it, so no read of the repository fails for it.
	 */
	async #recordDerived(id: number, error: string | null): Promise<void> {
		const unkept =
			(await this.#db.prepare("SELECT count(*) AS n FROM review_records WHERE run IS NULL").first<number>("n")) ?? 0;
		if (unkept > 0) console.error(`repository ${id} holds ${unkept} review runs in part after deriving the posts log`);
		await this.ctx.storage.put(REPORT, { derivation: DERIVATION, unkept, error, at: Date.now() } satisfies Report);
		await this.#publish();
	}

	/** Publishes the report `#recordDerived` noted to D1, if one waits, dropping it once D1 holds it. */
	async #publish(): Promise<void> {
		const report = await this.ctx.storage.get<Report>(REPORT);
		if (report === undefined) return;
		try {
			const id = this.#id();
			await this.env.DB.prepare(rederive.RECORD)
				.bind(id, report.derivation, report.unkept, report.error, report.at)
				.run();
			// Unless another report took its place meanwhile.
			if ((await this.ctx.storage.get<Report>(REPORT))?.at === report.at) await this.ctx.storage.delete(REPORT);
		} catch (err) {
			console.error("publishing how the repository derived the posts log failed, and is owed to a later read", err);
		}
	}

	/** Runs statements on the repository's index for a reader or writer outside this object, a batch in one transaction. */
	async sql(queries: store.Query[]): Promise<store.Result[]> {
		const [query] = queries;
		if (queries.length === 1 && query?.questDocument !== undefined) {
			const { commit, path } = query.questDocument;
			const tree = await this.ctx.storage.get<Tree>("tree");
			const results: { text: string | null }[] = [];
			if (tree?.commit === commit) {
				const file = tree.files.find((file) => file.path === path);
				const text = file ? await this.ctx.storage.get<string>(`blob:${file.sha}`) : null;
				if (text !== undefined) results.push({ text });
			}
			return [{ results, meta: { changes: 0, last_row_id: 0 } }];
		}
		if (queries.length === 1 && query?.coverage === true)
			return store.execute(this.ctx.storage, [{ sql: coverage.READ, params: [] }]);
		await this.#catchUp();
		// Only a read of the views waits on them, so the index answers while the raw store is down.
		if (queries.some((query) => VIEWING.test(query.sql))) await this.#ready();
		return store.execute(this.ctx.storage, queries);
	}

	/** A client on the repository's installation token; indexing can reuse Git objects by SHA. */
	async #client(info: Info, now: number, mode?: "index"): Promise<Cached> {
		return (await installationClient(this.env, info.installationId, now)).cached(this.#cache, mode);
	}

	/**
	 * The time now, epoch ms, later than any it gave before, so a mark and a status read are never stamped alike and
	 * whichever began first is the earlier. Restarting the object takes longer than a millisecond.
	 */
	#tick(): number {
		this.#ticked = Math.max(Date.now(), this.#ticked + 1);
		return this.#ticked;
	}

	/**
	 * When `#mark` last marked `number`'s status, a push moved its `base`, or a check or status came for its `head`; null
	 * when none has since this object started.
	 */
	#lastMark(number: number, base: string, head: string): number | null {
		const at = Math.max(...this.#sources(number, base, head).map(latest));
		return at === 0 ? null : at;
	}

	/** The marks `#lastMark` weighs for `number` at `base` and `head`. */
	#sources(number: number, base: string, head: string): Stamps[] {
		return [
			this.#markedAll,
			this.#marked.get(number),
			this.#statusMarked.get(number),
			this.#moved.get(base),
			this.#checked.get(head),
		].filter((stamps) => stamps !== undefined);
	}

	/** Drops the marks made before an op began, which no read in it or after can predate. */
	#forget(): void {
		const began = this.#tick();
		const all: Map<unknown, Stamps>[] = [this.#marked, this.#statusMarked, this.#moved, this.#checked];
		for (const marks of all)
			for (const [key, stamps] of marks) {
				const kept = Object.entries(stamps).filter(([, at]) => at >= began);
				if (kept.length === 0) marks.delete(key);
				else marks.set(key, Object.fromEntries(kept));
			}
	}

	/** Runs `op` after every operation before it, charging its GitHub requests to `caller`. */
	#serial<T>(op: () => Promise<T>, caller: Exclude<spend.Caller, "forge"> = "action", derived = true): Promise<T> {
		const told = async () => {
			this.#forget();
			try {
				await this.#catchUp();
				// Unless `op` drops them, the views here hold the logs before it reads them.
				if (derived) await this.#ready();
				const info = await this.ctx.storage.get<Info>("info");
				// Before any op reads a row: the views hold every read the log does, even one whose rows a failed op or a
				// rebuild cut short left underived. D1 restored from an older copy is behind without a note of it, so
				// what decides an append reads through the log's `read`, which catches that.
				if (info) await this.#log(info.id).settle();
				const attribution = caller === "webhook" ? { storage: this.ctx.storage, trigger: "index" } : caller;
				return await spend.charged(this.env, attribution, op);
			} finally {
				const changed = this.#changed;
				this.#changed = false;
				const info = await this.ctx.storage.get<Info>("info");
				if (changed && info) await notify(this.env, await viewers(this.env, info.id));
			}
		};
		const run = this.#tail.then(told, told);
		this.#tail = run.catch(() => {});
		return run;
	}

	/**
	 * Whether `person` maintains repository `id` now, as {@link holds} says. Asked inside the operation that acts for
	 * them, since a move may end what admitted their request while it waited behind another; its write asks again.
	 */
	async #maintains(id: number, person: number): Promise<boolean> {
		const yes = await this.env.DB.prepare(`SELECT ${maintained("?2")} AS yes`)
			.bind(person, id)
			.first<number>("yes");
		return yes === 1;
	}

	/**
	 * Runs `statement` on the index only while `person` maintains the repository, as D1 says just before it with nothing
	 * between; how many rows it changed, 0 when they do not.
	 */
	async #maintaining(info: Info, person: number, statement: store.Statement): Promise<number> {
		if (!(await this.#maintains(info.id, person))) return 0;
		return (await statement.run()).meta.changes;
	}

	/**
	 * Reads the person's membership from GitHub again once {@link auth.ACCESS_AGE} old, as their own request would, for
	 * work done in their name after they left, which would otherwise keep a membership GitHub dropped.
	 */
	async #readAccess(person: number, now: number): Promise<void> {
		const at = await this.env.DB.prepare("SELECT members_at FROM people WHERE github_id = ?")
			.bind(person)
			.first<number | null>("members_at");
		await auth.current(this.env, person, at, now);
	}

	/** The log of repository `id`, which names this object, as the index's operations write it. */
	#log(id: number): raw.Writer {
		this.#raw ??= new raw.Writer(this.env, this.ctx.storage, stream(id, this.#db));
		return this.#raw;
	}

	/** What a read of the repository works with, writing through `log`, the index's writer unless given. */
	#reader(info: Info, client: Api, log = this.#log(info.id)): Reader {
		return { repo: info, client, log, db: this.#db, defaultBranch: info.defaultBranch };
	}

	/** The posts log as this repository derives it. */
	#postsStream(): raw.Stream {
		this.#posted ??= posted(this.#id(), this.#views);
		return this.#posted;
	}

	/** Runs `op` in the posts lane, after every op before it there. */
	#posts<T>(op: () => Promise<T>): Promise<T> {
		const run = this.#postsTail.then(op, op);
		this.#postsTail = run.catch(() => {});
		return run;
	}

	/**
	 * Derives the posts log into the views here, and tells whoever can read the repository when it derived an entry a
	 * page shows. Once the views were first derived, each PR a governing review it derives names is read again, since a
	 * read its post marked may have run before the review was here, as when the upload's own replay failed.
	 */
	async #replayPosts(): Promise<raw.Replayed> {
		const stream = this.#postsStream();
		const reviewed = new Set<number>();
		const watched: raw.Stream =
			(await this.ctx.storage.get<string | boolean>(DERIVED)) !== undefined
				? {
						...stream,
						derive: (env, entry, shadow, location) => {
							// Possibly for an entry the replay then fails to commit, which only reads the PR once more.
							if (entry.kind === rounds.KIND) for (const n of rounds.governed(entry, this.#id())) reviewed.add(n);
							return stream.derive(env, entry, shadow, location);
						},
					}
				: stream;
		try {
			const done = await raw.replay(this.env, watched);
			if (done.shown > 0) await notify(this.env, await viewers(this.env, this.#id()));
			return done;
		} finally {
			// Batches that committed before a failure keep their reviews, which no later replay derives again. A post's mark,
			// since a review run may name a number that is no pull request's.
			if (reviewed.size > 0) await this.changed({ pulls: [...reviewed], posted: true });
		}
	}

	/**
	 * Checks post `entry` against the views here of the posts log: why the database would refuse its rows, and what each
	 * of `queries` reads, while the views hold the log through the key it returns.
	 */
	posting(entry: raw.Entry, queries: store.Query[]): Promise<Checked> {
		return this.#posts(async () => {
			for (;;) {
				const { key } = await this.#replayPosts();
				const refusal = await raw.refusal(this.env, this.#postsStream(), entry);
				const found = await raw.reading<Record<string, store.Value>>(
					this.env,
					this.#postsStream(),
					key,
					queries.map((query) => this.#views.prepare(query.sql).bind(...query.params)),
				);
				if (found !== null) return { key, refusal, results: found, reviewVerification: true };
			}
		});
	}

	/**
	 * Derives the posts log into the views here, as after a post naming the repository was appended. The series the
	 * posts marked derive in their own task, since a reconcile may have derived them before owed posts arrived, and an
	 * upload waiting on this never waits behind a reconcile.
	 */
	async replayPosts(): Promise<{ key: string }> {
		await this.#catchUp();
		// Before deriving the views under a changed derivation, whose rebuild would apply owed governing reviews without
		// marking their PRs for a read, as the replay does.
		const { key } = await this.#posts(() => this.#replayPosts());
		// So a first derivation that fails, as on R2 refusing a read, fails this, which the reviews read retries, rather
		// than its view reads.
		await this.#ready();
		const marked = await this.#db
			.prepare("SELECT 1 FROM workflow_marks WHERE repository_id = ? LIMIT 1")
			.bind(this.#id())
			.first();
		if (marked !== null) await this.#schedule("workflow", Date.now() + REFRESH);
		return { key };
	}

	/**
	 * Derives the views of repository `id`, which names this object, again from its log and the posts log in the raw
	 * store, and replaces them at once. Returns how many entries of its log it derived, which the posts log's own
	 * rebuild already counts for its, and how many of either it skipped. One cut short, as by a deploy, leaves the rows
	 * as they were.
	 */
	async rebuild(id: number): Promise<{ entries: number; skipped: number }> {
		// Not after deriving them first, which this replaces whole anyway.
		return this.#serial(
			async () => {
				const rebuilt = await this.#log(id).rebuild();
				const posts = await this.#posts(() => raw.rebuild(this.env, this.#postsStream())).catch(
					async (err: unknown) => {
						// So the deploy check reads the failure, not an earlier success.
						await this.#recordDerived(id, err instanceof Error ? err.message : String(err));
						throw err;
					},
				);
				await this.#derivedUnder(id);
				return { entries: rebuilt.entries, skipped: rebuilt.skipped + posts.skipped };
			},
			"action",
			false,
		);
	}

	/**
	 * Names each entry of the posts log in `skipped` a loss meant here, as an admin named it in D1, so a rebuild that no
	 * longer derives it here swaps. Kept here, since D1's own rebuild of the posts log replaces its list.
	 */
	skipPosts(skipped: { key: string; error: string }[]): Promise<void> {
		return this.#posts(async () => {
			for (const { key, error } of skipped)
				this.ctx.storage.sql.exec(
					"INSERT INTO raw_skipped (stream, key, error) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
					POSTS.name,
					key,
					error,
				);
		});
	}

	/** Starts indexing the repository, or records its new name, default branch, or visibility. */
	async track(info: Info): Promise<void> {
		// The cron tracks every repository before it requests their sweeps, so one already tracked as `info` says returns
		// without waiting behind an operation under way, as a sweep, which would hold the cron for every other.
		if (await this.#tracked(info)) return;
		const track = async () => {
			const old = await this.ctx.storage.get<Info>("info");
			const before = await viewers(this.env, info.id);
			// A move to another installation changes which account's members read it, so its row is replaced in place.
			const known = await this.env.DB.prepare("SELECT slug FROM repositories WHERE id = ?")
				.bind(info.id)
				.first<{ slug: string | null }>();
			const [written, assigned] = await this.env.DB.batch([
				this.env.DB.prepare(
					`${SLUG} INSERT INTO repositories (id, installation_id, owner, name, default_branch, private, slug)
				SELECT ?1, ?2, ?3, ?4, ?5, ?6, (SELECT slug FROM available)
				WHERE (SELECT slug FROM available) IS NOT NULL OR EXISTS (SELECT 1 FROM repositories WHERE id = ?1)
				ON CONFLICT (id) DO UPDATE SET installation_id = ?2, owner = ?3, name = ?4, default_branch = ?5,
					private = ?6, slug = excluded.slug
				WHERE (installation_id, owner, name, default_branch, private, repositories.slug)
					IS NOT (?2, ?3, ?4, ?5, ?6, excluded.slug)`,
				).bind(
					info.id,
					info.installationId,
					info.owner,
					info.name,
					info.defaultBranch,
					info.private ? 1 : 0,
					slugs.normalize(info.name),
				),
				this.env.DB.prepare("SELECT slug FROM repositories WHERE id = ?").bind(info.id),
				this.env.DB.prepare(
					`INSERT INTO repository_slug_choices (repository_id, slug, assigned)
					SELECT id, slug, 1 FROM repositories WHERE id = ? AND slug IS NOT NULL
					ON CONFLICT (repository_id) DO UPDATE SET assigned = 1 WHERE assigned = 0`,
				).bind(info.id),
				this.env.DB.prepare("DELETE FROM repository_slug_blocks WHERE repository_id = ?").bind(info.id),
				this.env.DB.prepare(
					`INSERT INTO repository_slug_blocks (repository_id, installation_id, owner, name)
					SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM repositories WHERE id = ?1 AND slug IS NOT NULL)`,
				).bind(info.id, info.installationId, info.owner, info.name),
			]);
			// A new repository with no available slug stays off the index. A previous Worker's row still updates access.
			if (!assigned?.results.length) return;
			// Indexed anew, D1 having held no row for it: whatever this object still keeps is from a removal that never
			// reached it, and D1's references would have dropped it with the row, so it starts over as a removal would have
			// left it.
			const anew = known === null;
			if (anew) await this.#clear(true);
			// Stored only once its row is, so a failed write is tracked again in full.
			await this.ctx.storage.put("info", info);
			if (old !== undefined && old.installationId !== info.installationId)
				coverage.restart(this.ctx.storage, Date.now());
			else coverage.begin(this.ctx.storage, Date.now());
			if (written && written.meta.changes > 0) {
				this.#changed = true;
				await notify(this.env, before);
			}
			if (anew || !old || old.defaultBranch !== info.defaultBranch || old.installationId !== info.installationId) {
				this.#shared.drop({ name: `${info.owner}/${info.name}`, id: info.id }, "all");
				await this.#mark({ all: true });
			}
		};
		// Tracking does not read the views and may clear them.
		return this.#serial(track, "action", false);
	}

	/**
	 * Whether tracking `info` would change nothing: this object and D1's rows already hold it, with the slug it would be
	 * given, and its coverage begun.
	 */
	async #tracked(info: Info): Promise<boolean> {
		const old = await this.ctx.storage.get<Info>("info");
		if (
			old?.id !== info.id ||
			old.installationId !== info.installationId ||
			old.owner !== info.owner ||
			old.name !== info.name ||
			old.defaultBranch !== info.defaultBranch ||
			old.private !== info.private ||
			!coverage.begun(this.ctx.storage)
		)
			return false;
		// What each statement of the tracking batch checks, so it would write nothing: the row as it is, with the slug it
		// would be given; that slug's choice assigned; and a block exactly when it has none, as it would write it.
		const row = await this.env.DB.prepare(
			`${SLUG} SELECT 1 AS yes FROM repositories r WHERE r.id = ?1 AND r.installation_id = ?2 AND r.owner = ?3
			AND r.name = ?4 AND r.default_branch = ?5 AND r.private = ?6 AND r.slug IS (SELECT slug FROM available)
			AND (r.slug IS NULL OR EXISTS (SELECT 1 FROM repository_slug_choices c WHERE c.repository_id = ?1 AND c.assigned = 1))
			AND (SELECT count(*) FROM repository_slug_blocks b WHERE b.repository_id = ?1) = (r.slug IS NULL)
			AND (r.slug IS NOT NULL OR EXISTS (SELECT 1 FROM repository_slug_blocks b WHERE b.repository_id = ?1
				AND b.installation_id = ?2 AND b.owner = ?3 AND b.name = ?4))`,
		)
			.bind(
				info.id,
				info.installationId,
				info.owner,
				info.name,
				info.defaultBranch,
				info.private ? 1 : 0,
				slugs.normalize(info.name),
			)
			.first<number>("yes");
		return row === 1;
	}

	/**
	 * Answers a person's read the index could not, from GitHub, sharing what it reads with everyone else's reads here.
	 * It runs beside any operation, since it writes nothing the index holds.
	 */
	async forge(read: reads.Fallthrough): Promise<reads.Served> {
		return spend.charged(this.env, { asker: read.asker.githubId }, () =>
			reads.fromGitHub(this.env, this.#db, this.#shared, read),
		);
	}

	/**
	 * A webhook says the default branch moved, a claim may have changed, or pull requests changed; read them soon, and
	 * stop sharing the answers to people's reads it may have changed. It does not wait behind a read in progress, so the
	 * delivery is acknowledged at once.
	 */
	async changed(marks: Change): Promise<void> {
		const info = await this.ctx.storage.get<Info>("info");
		if (!info) return;
		// Dropped at once, then again with the pull requests on its base or at its commit, once those are found.
		const own = { name: `${info.owner}/${info.name}`, id: info.id };
		// A push may change whether any pull request on its branch merges, including one the index has not read yet or
		// holds at its old base, so it drops everything; a REST answer then costs only a free 304 to confirm.
		this.#shared.drop(own, marks.statuses || marks.base !== undefined ? "all" : (marks.pulls ?? []));
		const marked = await this.#ask(info, marks, webhookTrigger(marks));
		// A check or status on a commit no pull request is indexed at, as one just pushed, may be on any of them.
		this.#shared.drop(own, marks.commit !== undefined && marked.length === 0 ? "all" : marked);
	}

	/**
	 * A webhook says a check started, or a status is pending, on `commit`: the open PRs at it stop being served from the
	 * index, as does every shared answer about them, but are not read until one settles, since their status would show
	 * only that CI runs.
	 */
	async started(commit: string): Promise<void> {
		const info = await this.ctx.storage.get<Info>("info");
		if (!info) return;
		const at = this.#tick();
		// Remembered before the rows are found, as `#ask` does, so a read writing a row meanwhile still sees the mark.
		this.#checked.set(commit, stamp(this.#checked.get(commit), [webhookTrigger({ commit })], at));
		const { results } = await this.#db
			.prepare("UPDATE pulls SET marked_at = ? WHERE repository_id = ? AND head_sha = ? RETURNING number")
			.bind(at, info.id, commit)
			.all<{ number: number }>();
		const own = { name: `${info.owner}/${info.name}`, id: info.id };
		this.#shared.drop(own, results.length === 0 ? "all" : results.map((pull) => pull.number));
	}

	/** Asks for a read of what `marks` names soon, though no webhook said it changed, as when the index holds it too long. */
	async reread(marks: { claims?: boolean; pulls?: number[] }): Promise<void> {
		const info = await this.ctx.storage.get<Info>("info");
		if (info) await this.#ask(info, marks);
	}

	/** Something the queues `which` names read may have changed: each runs a pass soon. */
	async poke(which: queues.Poke): Promise<void> {
		for (const base of await queues.poked(this.#db, this.#id(), which)) await this.#poke(base);
	}

	/** Has `base`'s queue run a pass now, unless one is due already, as after a failure, which is never hurried. */
	async #poke(base: string): Promise<void> {
		if ((await this.#due(`queue:${base}`)) === undefined) await this.#schedule(`queue:${base}`, Date.now());
	}

	/** Runs a pass of `base`'s queue once any removal under way ends, charging its GitHub requests to the queue. */
	async #pass(base: string): Promise<void> {
		await this.#removal;
		// Its guards read the posted reviews, which the views here hold only once first derived.
		await this.#ready();
		await spend.charged(this.env, "queue", () => this.#queue(base));
	}

	/**
	 * A pass of `base`'s queue, which runs beside the index's operations, as it did in an object of its own: it reads the
	 * index only to decide, and writes only the queue's rows. A failure is kept on the queue's row and tried again after
	 * {@link queues.RETRY}; whoever can see the queue page is told when the pass changed what it shows.
	 */
	async #queue(base: string): Promise<void> {
		await this.#catchUp();
		const info = await this.ctx.storage.get<Info>("info");
		if (!info) return;
		const now = Date.now();
		// What the queue page shows of this queue; null when the read fails, which neither stops the pass nor keeps its
		// viewers from being told.
		const shown = () =>
			queues.view(this.#db, info, base).then(JSON.stringify, (err) => {
				console.error(`${info.owner}/${info.name} ${base} queue view:`, err);
				return null;
			});
		const before = await shown();
		const reread = new Set<number>();
		let wake: number | null;
		let rulesRead = false;
		try {
			const client = await installationClient(this.env, info.installationId, now);
			const pass = new queues.Pass({ env: this.env, db: this.#db, client, repo: info, base, now });
			try {
				wake = await pass.run();
			} finally {
				for (const number of pass.reread) reread.add(number);
				rulesRead = pass.rulesRead;
			}
		} catch (err) {
			console.error(`${info.owner}/${info.name} ${base} queue:`, err);
			const message = err instanceof Error ? err.message : String(err);
			// A failed read of the rules keeps a base another app's queue lands as its last read found it: this queue acts on
			// nothing there, so the failure is no fault of its own, and its owner is not forgotten. Once the rules were read,
			// any later failure shows, since it is no longer a question of whose queue it is.
			await this.#db
				.prepare(
					`UPDATE queues SET error = ?, updated_at = ? WHERE repository_id = ? AND base = ?
					AND (? OR NOT (error IS NULL AND refusal IS NOT NULL))`,
				)
				.bind(message, now, info.id, base, rulesRead ? 1 : 0)
				.run();
			wake = now + queues.RETRY;
		}
		// Its read pokes this queue again.
		if (reread.size > 0) await this.#ask(info, { pulls: [...reread] });
		const after = await shown();
		if (before === null || after === null || after !== before) await notify(this.env, await viewers(this.env, info.id));
		if (wake !== null) await this.#schedule(`queue:${base}`, wake);
	}

	/** Marks what `marks` names, and the open PRs on its base or at its commit; returns every pull request it marked. */
	async #ask(info: Info, marks: Change, trigger = "index"): Promise<number[]> {
		const { base, commit, reviewed, posted: _, ...given } = marks;
		const rest: Partial<Marks> = given;
		// Remembered before the rows are found, so a read writing a row meanwhile still sees the mark.
		for (const [column, key, at] of [
			["base", base, this.#moved],
			["head_sha", commit, this.#checked],
		] as const) {
			if (key === undefined) continue;
			at.set(key, stamp(at.get(key), [trigger], this.#tick()));
			const where =
				column === "base"
					? "base = ?2"
					: reviewed
						? "(head_sha = ?2 OR number IN (SELECT number FROM pull_heads WHERE repository_id = ?1 AND head_sha = ?2))"
						: "head_sha = ?2";
			const { results } = await this.#db
				.prepare(`SELECT number FROM pulls WHERE repository_id = ?1 AND ${where}`)
				.bind(info.id, key)
				.all<{ number: number }>();
			rest.checked = [...(rest.checked ?? []), ...results.map((pull) => pull.number)];
			// A review carried to a PR first indexed after its diff-identical push names a head the index never saw, so a
			// review status that matches no row reads every open PR's status again; one comes only once per review round.
			if (column === "head_sha" && reviewed && results.length === 0) rest.statuses = true;
		}
		// Only CI progress: a check or status on a commit, or a finished suite.
		const progress = !marks.tree && !marks.claims && !rest.statuses && !marks.pulls?.length && base === undefined;
		if (Object.values(rest).some((mark) => (Array.isArray(mark) ? mark.length > 0 : mark)))
			await this.#mark(rest, progress, [trigger]);
		return [...(rest.pulls ?? []), ...(rest.checked ?? [])];
	}

	/**
	 * A webhook says someone commented on a commit, which `quest wait` reports for any PR containing it. The delivery
	 * names only the commit, so it stops every watch of the repository being answered from the index for a read, and
	 * every shared answer being served, rather than marking PRs whose statuses it does not change.
	 */
	async commitCommented(): Promise<void> {
		const info = await this.ctx.storage.get<Info>("info");
		if (!info) return;
		this.#shared.drop({ name: `${info.owner}/${info.name}`, id: info.id }, "all");
		await this.env.DB.prepare("UPDATE repositories SET commit_commented_at = ? WHERE id = ?")
			.bind(this.#tick(), info.id)
			.run();
	}

	/**
	 * The slow reconcile: first pokes the queues the webhooks may have missed, as {@link queues.swept} names them, then
	 * reads only what changed since the last read, by ETag, and rederives states on a new day.
	 * Each new day it also reads every open pull request's status and the claims again, since GitHub does not
	 * guarantee a webhook arrives, and a missed ruleset delivery would otherwise leave required checks stale until
	 * the PR next changes. After the index gains a fact it reads everything once. Whether or not GitHub answers, it then
	 * derives the workflow series from what is stored.
	 * It only asks for one, due at `now`, and returns: the alarm runs it, so a request while one is due changes nothing,
	 * and one while it runs has it run once more after, however many come, rather than each queueing another behind it.
	 */
	async sweep(now: number): Promise<void> {
		await this.#schedule("sweep", now);
	}

	/**
	 * The sweep task. A failure is logged here and recorded on the repository's row by the read that failed; the next
	 * sweep, not the alarm's retry, tries again, so a sweep that fails is never repeated faster than one that succeeds.
	 */
	async #sweep(): Promise<void> {
		const now = Date.now();
		try {
			await this.#sweepIndex(now);
			await this.#readScores(now);
		} catch (err) {
			const info = await this.ctx.storage.get<Info>("info");
			console.error(`${info ? `${info.owner}/${info.name}` : `repository ${this.#id()}`} sweep:`, err);
		}
	}

	/** The sweep's operation on the index: the queues' pokes, the logs' replay, the reconcile, and the workflow series. */
	async #sweepIndex(now: number): Promise<void> {
		await this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info) return;
			for (const base of await queues.swept(this.#db, info.id)) await this.#poke(base);
			try {
				// Wherever the cursor stands: the first copies the rows from before the raw store into the log, so they
				// survive losing D1 even if nothing is read first, and D1 restored from an older copy is brought forward.
				await this.#log(info.id).replay();
				await this.#reconcile(info, now);
			} finally {
				await this.#workflow(info.id, now);
			}
		}, "reconcile");
	}

	async #workflow(id: number, now?: number): Promise<void> {
		try {
			await workflow.derive(this.env, this.#db, id, now);
		} catch (err) {
			console.error(`repository ${id} workflow series:`, err);
		}
	}

	/**
	 * The sweep's reads, then the decisions and release checks due.
	 */
	async #reconcile(info: Info, now: number): Promise<void> {
		await this.#sweepReads(info, now);
		await this.#decisions(info, now, true);
		await this.#releases(info, now);
	}

	/** The sweep's reads of GitHub, which write only the index. */
	async #sweepReads(info: Info, now: number): Promise<void> {
		const full = !current(await this.ctx.storage.get("schema"));
		if (full) await this.ctx.storage.delete("tree");
		const today = day(now);
		const daily = full || (await this.ctx.storage.get<string>("statuses")) !== today;
		await this.#reporting(info, async () => {
			// Reconcile the run reads once a day; otherwise read again any parked attempt the old read code enqueued.
			if (daily) await this.#enqueueRuns(info.id, [{ kind: "reconcile", day: today }]);
			else await this.#runReads();
			const client = await this.#client(info, now, "index");
			if (full) await this.ctx.storage.put("prompts:stale", true);
			// Kept until the claims and prompts are derived again, so a later read that fails does not leave them
			// skipped as unchanged next time.
			const stale = { "claims:stale": true, "prompts:stale": true };
			if (await this.#readTree(info, client, now, !full)) await this.ctx.storage.put(stale);
			// A daily pass resumed on a new day reads again what the last day's attempts wrote.
			if (await this.#readPulls(info, client, daily ? "daily" : "conditional", Date.parse(today)))
				await this.ctx.storage.put(stale);
			if (daily) await this.#readClosed(info, client, full);
			await this.#readIssues(info, client);
			const claims = daily || (await this.ctx.storage.get<boolean>("claims:stale")) === true;
			await this.#readClaims(info, client, claims ? "always" : "changed");
			await this.#quests(info, now);
			await this.#prompts(info);
		});
		await this.ctx.storage.put({ schema: SCHEMA, statuses: today });
		if (daily) await this.ctx.storage.delete("pulls:since");
	}

	/**
	 * Drops every row of the repository and everything this object kept, unless another installation has since
	 * taken it over, as when the App is reinstalled before the old installation's cleanup runs.
	 */
	remove(id: number, installationId: number): Promise<void> {
		return this.#serial(
			async () => {
				const info = await this.ctx.storage.get<Info>("info");
				if (info && info.installationId !== installationId) return;
				// No pass or batch of run reads runs until the removal ends, and then it finds no repository, so none acts on
				// GitHub or writes the rows once they are gone.
				let removed!: () => void;
				this.#removal = new Promise((resolve) => {
					removed = resolve;
				});
				try {
					// The index's task, what follows a batch of run reads, the workflow series, and the sweep's next op wait for
					// this op, so waiting for them would deadlock.
					const queued = new Set<Task>(["index", "ran", "workflow", "sweep"]);
					await Promise.allSettled([...this.#running].filter(([task]) => !queued.has(task)).map(([, run]) => run.done));
					await this.#drop(id, installationId);
				} finally {
					removed();
				}
			},
			"action",
			false,
		);
	}

	/** Drops what {@link remove} drops, once no pass runs. */
	async #drop(id: number, installationId: number): Promise<void> {
		// Even with no info stored, as for a row a delivery indexed hidden. Its readers' rows go with it, so they are found
		// first.
		const readers = await viewers(this.env, id);
		const removed = await this.env.DB.prepare("DELETE FROM repositories WHERE id = ? AND installation_id = ?")
			.bind(id, installationId)
			.run();
		if (removed.meta.changes > 0) await notify(this.env, readers);
		await this.#clear(removed.meta.changes > 0);
	}

	/**
	 * Drops everything this object kept, as `store.clear` says, and what it remembers of it; the views derive again from
	 * the logs once it is indexed anew.
	 */
	async #clear(removed: boolean): Promise<void> {
		// A first derivation a read began outside the ops would otherwise mark the views derived over the cleared tables.
		await this.#deriving?.catch(() => {});
		await store.clear(this.ctx.storage, removed, Date.now());
		this.#shared = new Shared(this.env);
		this.#cache = new Cache(this.ctx.storage.sql);
	}

	/**
	 * Stores the person's answer to one of the repository's prompts while its item still waits. A draft's item is
	 * answered first in a comment on the draft, in the person's name with their token, where the session that
	 * iterates it looks. A comment GitHub took is marked before it is sent, so if recording the answer then fails, the
	 * next answer finds it on the draft and records it instead of posting again, `kept` when that answer differs from
	 * this one. A quest's item is recorded in its quest by a pull request once the sitting ends, and is refused, with
	 * why, when that edit would fail `quest check`. `gone` when the prompt was answered, its item removed, or it no
	 * longer asks as the `kind` the answer was chosen for meanwhile, and `signed-out` when GitHub refused the token.
	 */
	answer(asked: {
		id: number;
		person: number;
		answer: inbox.Answer;
		kind: inbox.Kind;
		token: string | null;
		now: number;
	}): Promise<"answered" | "kept" | "gone" | "signed-out" | { refused: string }> {
		const { id, person, answer, token, now } = asked;
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await this.#maintains(info.id, person))) return "gone";
			const row = await this.#db
				.prepare(
					`SELECT quest, pull, message, options, sending FROM prompts
				WHERE id = ? AND repository_id = ? AND present = 1 AND answered_at IS NULL AND kind = ?`,
				)
				.bind(id, info.id, asked.kind)
				.first<{
					quest: string | null;
					pull: number | null;
					message: string;
					options: string;
					sending: string | null;
				}>();
			if (!row) return "gone";
			// Only while the person still maintains the repository, which a move or a change of visibility may end while
			// this reads GitHub. An earlier sender since removed from kixel.quest is recorded as no one, as D1's reference
			// to them was.
			const record = async (answer: inbox.Answer, by: number) => {
				const known = (await store.people(this.env, [by])).has(by);
				return this.#maintaining(
					info,
					person,
					this.#db
						.prepare(
							`UPDATE prompts SET answer = ?, answered_by = ?, answered_at = ?, sending = NULL, returned = NULL
							WHERE id = ?`,
						)
						.bind(JSON.stringify(answer), known ? by : null, now, id),
				);
			};
			if (row.pull !== null) {
				if (token === null) throw new Error("answering a draft's item needs the person's token");
				const api = new Api(token);
				const comments = `${this.#path(info)}/issues/${row.pull}/comments`;
				try {
					// An earlier send GitHub took, though recording its answer failed, is that answer. Each send has a marker of
					// its own, so an older comment with the same words is never mistaken for it.
					if (row.sending !== null) {
						const sent = JSON.parse(row.sending) as { answer: inbox.Answer; person: number; send: string };
						const { items } = await api.all<{ body: string }>(`${comments}?per_page=100`);
						if (items.some((comment) => comment.body.includes(inbox.marker(sent.send)))) {
							if ((await record(sent.answer, sent.person)) === 0) return "gone";
							this.#changed = true;
							return JSON.stringify(sent.answer) === JSON.stringify(answer) ? "answered" : "kept";
						}
					}
					const send = randomToken();
					const body = inbox.comment(row.message, answer, send);
					// Posted only once the person is found to maintain the repository still, in the same write that marks the send.
					const marked = await this.#maintaining(
						info,
						person,
						this.#db
							.prepare("UPDATE prompts SET sending = ? WHERE id = ?")
							.bind(JSON.stringify({ answer, person, send }), id),
					);
					if (marked === 0) return "gone";
					await api.post(comments, { body });
				} catch (err) {
					if (err instanceof GitHubError && err.status === 401) return "signed-out";
					throw err;
				}
			} else if (row.quest !== null) {
				// Refused now rather than once the sitting ends, so the person sees why while they are still here.
				const decision = { message: row.message, options: JSON.parse(row.options), answer, by: "", day: day(now) };
				const { texts, paths } = await this.#held(info);
				const edited = decisions.record(texts, new Map([[row.quest, [decision]]]), paths);
				if (typeof edited === "string") return { refused: edited };
			}
			if ((await record(answer, person)) === 0) return "gone";
			this.#changed = true;
			if (row.quest !== null) {
				await this.ctx.storage.put("decisions:due", now + SITTING);
				await this.#wake(now + SITTING);
			}
			return "answered";
		});
	}

	/** Forgets a quest's answer that was returned because its item changed, once the person has seen why. */
	dismiss(id: number, person: number): Promise<boolean> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info) return false;
			const gone = await this.#maintaining(
				info,
				person,
				this.#db
					.prepare("DELETE FROM prompts WHERE id = ? AND repository_id = ? AND present = 0 AND returned IS NOT NULL")
					.bind(id, info.id),
			);
			if (gone > 0) this.#changed = true;
			return gone > 0;
		});
	}

	/**
	 * A tap on a merge card at `head`, as the person. A gated base gets a pick, at the answers commit when the tap
	 * records one. An ungated base gets an immediate merge, or a preflight and answers commit for a second tap.
	 * The pushed commit is noted first so the next card carries its answers. `shown` is the reviewed
	 * head and state, risk tier and reason, review record, and follow-ups the card showed, as `cards.shown` writes them,
	 * checked here against the card as it stands now so no read between the tap and this turn can pair a tap with a
	 * review, tier, or question the person never saw. `gone` when the pull request no longer has a card at the tap's
	 * head and base, and `signed-out` when GitHub refused the token.
	 */
	merge(tap: Tap, token: string, now: number): Promise<"picked" | "gone" | "signed-out" | { refused: string }> {
		const { number, person, head, shown, answered } = tap;
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await this.#maintains(info.id, person))) return "gone";
			let card = await cards.find(this.env, this.#db, info.id, number, "waiting");
			if (!card || card.head !== head || card.base !== tap.base) return "gone";
			const asked = cards.asked(card);
			const changed = cards.changed(card, shown, answered);
			if (changed !== null) return { refused: changed };
			const blocked = cards.blocked(card);
			if (blocked !== null) return { refused: blocked };
			// The row's review can be stale: a new run may have changed its tier or taken it away since, so a tap picks only
			// a review that counts now, as the card showed it.
			const client = await this.#client(info, now);
			const fresh = (
				await rounds.counted(
					this.#db,
					rounds.onGitHub(new GitHubReader(deps(client)), info),
					info,
					{ number, base: card.base },
					await pullRequestStatus({ owner: info.owner, repo: info.name, number }, deps(client)),
				)
			).status;
			if (fresh.head !== head) {
				await this.#reread(info, number, now);
				return { refused: `its head moved to ${fresh.head} since the card was shown; look again` };
			}
			const counted = fresh.reviewRecord;
			const tier = fresh.risk !== null && "tier" in fresh.risk ? fresh.risk.tier : null;
			if (
				counted?.head !== card.reviewed?.head ||
				counted?.state !== card.reviewed?.state ||
				tier !== (card.risk?.tier ?? null)
			) {
				await this.#reread(info, number, now);
				return { refused: "its review record no longer counts as the card showed it; look again" };
			}
			// Read with the installation's token before anything is pushed, so a base whose rules cannot be read gets no answers
			// pushed, and GitHub refusing that token is never taken for the person's.
			const base = await cards.rules(client, info.owner, info.name, card.base);
			if (base.native) {
				// Its queue reads the base again, so its cards go if a missed change of its rules left them.
				await this.#poke(card.base);
				return { refused: cards.native(card.base) };
			}
			const answering = answered.some((a, i) => !a.keep || (asked[i]?.decisions.length ?? 0) > 0);
			const moved = {
				refused: "its card changed since it was shown, such as its checks, holds, review, or follow-ups; look again",
			};
			if (!base.gated || answering) {
				// GitHub enforces neither a session's hold nor a maintainer's signal, and nothing but this tap stands between
				// them and a direct merge, so the pull request is read again first and must still show the card tapped. Answers
				// are made against that read too, since its base can take in a follow-up's decisions without its head moving.
				await this.#readPull(info, client, number);
				const fresh = await cards.find(this.env, this.#db, info.id, number, "waiting");
				if (
					(await this.#stale(info, number)) ||
					fresh?.head !== head ||
					fresh.base !== card.base ||
					cards.shown(fresh) !== shown ||
					cards.blocked(fresh) !== null
				)
					return moved;
				card = fresh;
			}
			const api = new Api(token);
			// Asked again after the reads, just before each first write, since an access read meanwhile may have ended what
			// admitted the tap.
			const maintains = () => this.#maintains(info.id, person);
			const target = { owner: info.owner, name: info.name, number, head, base: card.base };
			// An answers commit on an ungated base needs its own checks and a separate tap.
			const direct = !base.gated && !answering;
			let pickedAt: string | null = null;
			try {
				if (answering) {
					if (card.fork)
						return {
							refused:
								"it is from a fork, whose branch kixel.quest cannot push its follow-ups' answers to; record them on the pull request and tap again",
						};
					const login = await this.env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
						.bind(person)
						.first<{ login: string }>();
					if (!login) return "gone";
					const edited = await this.#answer(info, card, asked, answered, login.login, now);
					if (typeof edited === "string") return { refused: edited };
					if (base.gated) await cards.unqueued(api, target);
					else {
						await cards.land(api, target, base);
						if (await this.#stale(info, number)) return moved;
					}
					if (!(await maintains())) return "gone";
					target.head = await this.#push(info, api, card, edited, login.login, person, now);
				}
				if (base.gated) {
					if (!answering && !(await maintains())) return "gone";
					pickedAt = await cards.pick(api, target, base);
				} else if (direct) {
					const ready = await cards.land(api, target, base);
					// GitHub enforces no hold or signal, so one a webhook marked since the fresh read stops the merge.
					if (await this.#stale(info, number)) return moved;
					if (!(await maintains())) return "gone";
					await ready.merge();
				}
			} catch (err) {
				// Answers pushed before the pick failed are read now, so the card stands at their commit for another tap.
				if (target.head !== head) await this.#reread(info, number, now);
				if (err instanceof GitHubError && err.status === 401) return "signed-out";
				if (err instanceof cards.Refused || err instanceof Refusal) return { refused: err.message };
				if (err instanceof GitHubGraphQLError) return { refused: `GitHub refused the pick: ${err.message}` };
				throw err;
			}
			const recordTap = this.#db
				.prepare(
					"INSERT INTO taps (repository_id, number, action, head, picked_at, github_id, at) VALUES (?, ?, 'merge', ?, ?, ?, ?)",
				)
				.bind(info.id, number, target.head, pickedAt, person, now);
			if (direct)
				await this.#db.batch([
					recordTap,
					this.#db
						.prepare("INSERT INTO card_merges (repository_id, number, head, github_id, at) VALUES (?, ?, ?, ?, ?)")
						.bind(info.id, number, target.head, person, now),
				]);
			else await recordTap.run();
			await this.#reread(info, number, now);
			if (base.gated) await this.#poke(card.base);
			return "picked";
		});
	}

	/**
	 * The edit that records a tap's follow-up answers on the pull request's head: each kept follow-up's decisions in its
	 * Plan and each dropped one back to its merge base, or why it cannot be made.
	 */
	async #answer(
		info: Info,
		card: cards.Card,
		asked: cards.FollowUp[],
		answered: cards.Answered[],
		login: string,
		now: number,
	): Promise<{ edits: decisions.Edits; message: string } | string> {
		const mergeBase = card.followUps?.mergeBase;
		if (!mergeBase) return "its follow-ups were not read against a merge base; look again";
		const client = await this.#client(info, now);
		const [head, base, paths] = await this.#sides(info, client, card.head, mergeBase);
		const texts: decisions.Texts = new Map();
		for (const file of head.values()) texts.set(file.path, await this.#text(info, client, file));
		const { answers, message } = cards.followUpAnswers(card.number, asked, answered, { login, today: day(now) });
		const was = new Map<string, string | null>();
		for (const answer of answers) {
			if (answer.keep) continue;
			const old = base.get(answer.path);
			was.set(answer.path, old ? await this.#text(info, client, old) : null);
		}
		const edits = decisions.settle(texts, was, answers, new Set(paths));
		if (typeof edits === "string") return edits;
		return { edits, message };
	}

	/**
	 * Commits the edit on the card's head with the person's token and moves the pull request's branch to it, noting the
	 * commit as the card's answers first; the commit it pushed. A branch that moved since is refused rather than
	 * overwritten.
	 */
	async #push(
		info: Info,
		api: Api,
		card: cards.Card,
		edited: { edits: decisions.Edits; message: string },
		login: string,
		person: number,
		now: number,
	): Promise<string> {
		const path = this.#path(info);
		const commit = await api.get<{ tree: { sha: string } }>(`${path}/git/commits/${card.head}`);
		const tree = await api.post<{ sha: string }>(`${path}/git/trees`, {
			base_tree: commit.tree.sha,
			tree: [...edited.edits].map(([file, content]) =>
				content === null
					? { path: file, mode: "100644", type: "blob", sha: null }
					: { path: file, mode: "100644", type: "blob", content },
			),
		});
		const made = await api.post<{ sha: string }>(`${path}/git/commits`, {
			message: edited.message,
			tree: tree.sha,
			parents: [card.head],
		});
		await this.#db
			.prepare(
				`INSERT OR REPLACE INTO card_answers (repository_id, number, card_head, reviewed, head, links, answered_by,
				answered_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				info.id,
				card.number,
				card.head,
				card.reviewed?.head ?? card.head,
				made.sha,
				JSON.stringify((card.followUps?.items ?? []).map((followUp) => followUp.path)),
				person,
				now,
			)
			.run();
		try {
			await cards.move(api, { owner: info.owner, name: info.name }, card.branch, card.head, made.sha);
		} catch (err) {
			if (err instanceof GitHubGraphQLError)
				throw new Refusal(`${login} could not push its follow-ups' answers to ${card.branch}: ${err.message}`);
			throw err;
		}
		return made.sha;
	}

	/**
	 * Hides a card shown at `head` until someone lifts the skip; false when the pull request has no card to skip at
	 * that head, so a tap on a page a push has since outdated hides nothing its tapper has not seen.
	 */
	skip(number: number, person: number, head: string, now: number): Promise<boolean> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await cards.skip(this.env, this.#db, info.id, { number, person, head, now }))) return false;
			this.#changed = true;
			return true;
		});
	}

	/** Shows a skipped card again; false when it was not skipped. */
	lift(number: number, person: number): Promise<boolean> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await cards.lift(this.env, this.#db, info.id, number, person))) return false;
			this.#changed = true;
			return true;
		});
	}

	/**
	 * A tap on a card's Delete at `head`, as the person: a comment saying who chose to, then the pull request closed,
	 * both with their token. `gone` when it no longer has a card at `head`, skipped or not.
	 */
	close(
		number: number,
		person: number,
		head: string,
		token: string,
		now: number,
	): Promise<"closed" | "gone" | "signed-out"> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await this.#maintains(info.id, person))) return "gone";
			const card = await cards.find(this.env, this.#db, info.id, number, "any");
			if (!card || card.head !== head) return "gone";
			const login = await this.env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
				.bind(person)
				.first<{ login: string }>();
			if (!login) return "gone";
			const api = new Api(token);
			const path = this.#path(info);
			const comments = `${path}/issues/${number}/comments`;
			try {
				// The index can trail a push whose webhook is still on its way, so GitHub's own head decides.
				let pull = await api.get<Pull>(`${path}/pulls/${number}`);
				if (pull.state !== "open" || pull.head.sha !== head) {
					await this.#reread(info, number, now);
					return "gone";
				}
				// Asked again after the read above, since an access read meanwhile may have ended what admitted the tap.
				if (!(await this.#maintains(info.id, person))) return "gone";
				await api.post(comments, { body: cards.closing(login.login) });
				// GitHub's close names no head, so a push that beat it is someone's newer work, opened again for them. The
				// head it was shown is kept first, so a check below that fails is finished by the next read of it.
				await this.ctx.storage.put(`closing:${number}`, { head, login: login.login } satisfies Closing);
				await api.send("PATCH", `${path}/pulls/${number}`, { state: "closed" });
				pull = await api.get<Pull>(`${path}/pulls/${number}`);
				if (pull.merged_at === null && pull.head.sha !== head) {
					await api.send("PATCH", `${path}/pulls/${number}`, { state: "open" });
					await api.post(comments, { body: cards.reopening(login.login, pull.head.sha) });
					await this.ctx.storage.delete(`closing:${number}`);
					await this.#reread(info, number, now);
					return "gone";
				}
				await this.ctx.storage.delete(`closing:${number}`);
				await this.#db
					.prepare(
						"INSERT INTO taps (repository_id, number, action, head, github_id, at) VALUES (?, ?, 'delete', ?, ?, ?)",
					)
					.bind(info.id, number, head, person, now)
					.run();
			} catch (err) {
				if (await this.ctx.storage.get(`closing:${number}`)) await this.#mark({ pulls: [number] });
				if (err instanceof GitHubError && err.status === 401) return "signed-out";
				throw err;
			}
			await this.#reread(info, number, now);
			return "closed";
		});
	}

	/**
	 * Opens a pull request in the person's name that removes low path `name`, a `## Low` pattern, from the default
	 * branch's risk file, as the factory page showed it at blob `sha`, and records it as the control plane's own, so the queue lands it once its
	 * checks pass: the person's tap on the page is its pick, as an answer in the inbox is a decision pull request's. A
	 * second tap finds the first's pull request, and records it as the control plane's own when the first tap failed
	 * before it could, once its head is still the commit the first tap made. `gone` when the repository is no longer
	 * indexed, and `signed-out` when GitHub refused the token.
	 */
	// Its name and fields stay as the version a deploy still runs calls them, as the RPC check requires.
	returnClass(request: {
		/** The `## Low` pattern to remove. */
		name: string;
		sha: string;
		/** Why, in a line of the factory page's numbers. */
		why: string;
		person: number;
		token: string;
		now: number;
	}): Promise<{ url: string } | "gone" | "signed-out" | { refused: string }> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await this.#maintains(info.id, request.person))) return "gone";
			const login = await this.env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
				.bind(request.person)
				.first<{ login: string }>();
			if (!login) return "gone";
			const api = new Api(request.token);
			const path = this.#path(info);
			const kind = returning(request.name);
			const branch = await returnBranch(request.name, request.sha);
			const title = `risk: ${kind}`;
			// The commits taps made for the branch, latest last: the only heads a pull request on it is adopted at. One
			// branch for each low path and risk file, so they stay few, with a commit for each maintainer's tap on one, all kept.
			const made = `returning:${branch}`;
			const ours = async () => (await this.ctx.storage.get<string[]>(made)) ?? [];
			try {
				const own = async (number: number, head: string) => {
					await this.#db
						.prepare(
							"INSERT OR REPLACE INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, ?, ?, ?, ?)",
						)
						.bind(info.id, number, head, kind, request.now)
						.run();
					this.#changed = true;
					await this.#reread(info, number, request.now);
					await this.#poke(info.defaultBranch);
				};
				const [found] = await api.get<Pull[]>(
					`${path}/pulls?state=open&head=${encodeURIComponent(`${info.owner}:${branch}`)}`,
				);
				// Asked again after each read, before the write it admits, since an access read meanwhile may have ended what
				// admitted the tap.
				const maintains = () => this.#maintains(info.id, request.person);
				if (found) {
					const recorded = await this.#db
						.prepare("SELECT 1 FROM own_pulls WHERE repository_id = ? AND number = ?")
						.bind(info.id, found.number)
						.first();
					if (recorded) return { url: found.html_url };
					// An earlier tap opened it but failed before recording it: it lands on its own only while its head is a
					// commit a tap made, on a parent kixel.quest read from the default branch, not one anyone pushed there.
					if (!(await ours()).includes(found.head.sha))
						return { refused: `#${found.number} on ${branch} is not the one kixel.quest opened` };
					if (!(await maintains())) return "gone";
					await own(found.number, found.head.sha);
					return { url: found.html_url };
				}
				const base = (
					await api.get<Ref>(`${path}/git/ref/heads/${info.defaultBranch.split("/").map(encodeURIComponent).join("/")}`)
				).object.sha;
				// Before the tree it posts, and again after the reads that make it, before the commit and branch that use it:
				// at worst a tree nothing references is written for a person who no longer maintains the repository.
				if (!(await maintains())) return "gone";
				const edit = await this.#withoutLowTree(api, path, base, request.name, request.sha);
				if ("refused" in edit) return edit;
				const tree = { sha: edit.tree };
				const message = `${title}\n\n${request.why}\n`;
				if (!(await maintains())) return "gone";
				const commit = (
					await api.post<{ sha: string }>(`${path}/git/commits`, { message, tree: tree.sha, parents: [base] })
				).sha;
				// Kept before the branch can point at it, so a tap after a failure part-way still knows it; the ones
				// before stay, as the branch may still be at one.
				const prior = await ours();
				await this.ctx.storage.put(made, [...prior.filter((sha) => sha !== commit), commit]);
				// A branch an earlier try left at a commit a tap made, or at one the default branch already holds, as
				// where the queue leaves a pull request it landed, holds nothing to lose and is moved; one anyone else
				// pushed to since is theirs, and left alone.
				const ref = await api.send("POST", `${path}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit }, [422]);
				if (ref.status === 422) {
					const encoded = branch.split("/").map(encodeURIComponent).join("/");
					const at = (await api.get<Ref>(`${path}/git/ref/heads/${encoded}`)).object.sha;
					const landed =
						!prior.includes(at) &&
						["behind", "identical"].includes(
							(await api.get<{ status: string }>(`${path}/compare/${base}...${at}`)).status,
						);
					if (!prior.includes(at) && !landed)
						return { refused: `its branch ${branch} holds commits kixel.quest did not make; delete it and tap again` };
					// Only from the head just read, so a push racing this tap is kept rather than overwritten.
					try {
						await cards.move(api, { owner: info.owner, name: info.name }, branch, at, commit, true);
					} catch (err) {
						if (err instanceof cards.Refused)
							return { refused: `its branch ${branch} moved as kixel.quest read it; tap again` };
						throw err;
					}
				}
				const body = [
					`${login.login} returned the low path \`${request.name}\` to a tap on the kixel.quest factory page, so a PR it covers needs a tap to merge again. ${request.why}`,
					"",
					"## Review",
					"",
					`No model reviewed this: no model wrote it. kixel.quest removed the path's item from \`${RISK_FILE}\` mechanically on ${login.login}'s tap, and lands it through the queue once its checks pass.`,
					"",
				].join("\n");
				const pull = await api.post<Pull>(`${path}/pulls`, { title, head: branch, base: info.defaultBranch, body });
				if (pull.head.sha !== commit)
					throw new Refusal(`#${pull.number} on ${branch} is not the one kixel.quest opened`);
				await own(pull.number, commit);
				return { url: pull.html_url };
			} catch (err) {
				if (err instanceof GitHubError && err.status === 401) return "signed-out";
				if (err instanceof Refusal) return { refused: err.message };
				if (err instanceof GitHubError && [403, 404, 422].includes(err.status) && !err.limited)
					return { refused: `GitHub refused it as ${login.login}: ${err.message}` };
				throw err;
			}
		});
	}

	/**
	 * The tree of commit `commit` with low path `pattern` removed from its risk file, written to the repository so a
	 * commit can use it, or why not: the file is missing, not a plain file, not the blob `sha` when one is given, or lists
	 * no such low path. A tree's id is its content's, so the same edit of the same commit always gives the same tree.
	 */
	async #withoutLowTree(
		api: Api,
		path: string,
		commit: string,
		pattern: string,
		sha?: string,
	): Promise<{ tree: string } | { refused: string }> {
		const entry = await riskEntry(api, path, commit);
		if (entry?.mode !== "100644" || (sha !== undefined && entry.sha !== sha))
			return { refused: `${RISK_FILE} changed since the page showed it; look again` };
		const blob = await api.get<{ content: string }>(`${path}/git/blobs/${entry.sha}`);
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64(blob.content));
		const edited = withoutLow(text, pattern);
		if (edited === null) return { refused: `${RISK_FILE} no longer lists \`${pattern}\` under ## Low` };
		const parent = await api.get<GitCommit>(`${path}/git/commits/${commit}`);
		const tree = await api.post<{ sha: string }>(`${path}/git/trees`, {
			base_tree: parent.tree.sha,
			tree: [{ path: RISK_FILE, mode: "100644", type: "blob", content: edited }],
		});
		return { tree: tree.sha };
	}

	/**
	 * Whether a webhook marked the pull request since its row's read began, such as a hold, so the row may not show it:
	 * as the queue reads a row, one marked at or after its read is not acted on. A mark this object holds counts before
	 * its row's write lands.
	 */
	async #stale(info: Info, number: number): Promise<boolean> {
		const row = await this.#db
			.prepare("SELECT status_at, marked_at, base, head_sha FROM pulls WHERE repository_id = ? AND number = ?")
			.bind(info.id, number)
			.first<{ status_at: number; marked_at: number | null; base: string; head_sha: string }>();
		if (row === null) return false;
		const marked = Math.max(row.marked_at ?? 0, this.#lastMark(number, row.base, row.head_sha) ?? 0);
		return marked > 0 && marked >= row.status_at;
	}

	/** Reads one pull request again after acting on it, leaving it marked for the alarm when the read fails. */
	async #reread(info: Info, number: number, now: number): Promise<void> {
		try {
			await this.#readPull(info, await this.#client(info, now), number);
		} catch (err) {
			console.error(`${info.owner}/${info.name}#${number}:`, err);
			await this.#mark({ pulls: [number] });
		}
		this.#changed = true;
	}

	/**
	 * A batch of run reads read some: the release check is updated and the pages refresh when it `changed` one, as
	 * when a push to the default branch failed, a breakage the home page counts, or passed on a rerun, which clears it.
	 */
	#afterRuns(changed: boolean): Promise<void> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info) return;
			spend.webhookTriggers(["runs"]);
			if (changed) this.#changed = true;
			const now = Date.now();
			// While marks wait to be read, passing release checks would act on rows that read may change, as
			// an answers push whose own read failed; the alarm reading them acts after it.
			if (await this.ctx.storage.get<Marks>("marks")) {
				await this.#releases(info, now, true);
				return;
			}
			await this.#after(info, now);
		}, "webhook");
	}

	override alarm(): Promise<void> {
		return alert.checked(this.#dispatch());
	}

	/**
	 * Runs each task whose time came, together, and while the alarm's first tasks run, any other whose time comes, since
	 * no alarm fires until this one ends; then sets the alarm for the next. A task keeps its time until it ends, so one
	 * cut short, as by a restart, runs again, and one that fails is due again after {@link RETRY}.
	 */
	async #dispatch(): Promise<void> {
		const failures: unknown[] = [];
		const first = (await this.#start(failures)).map((run) => run.catch(() => {}));
		let firstEnded = false;
		void Promise.all(first).then(() => {
			firstEnded = true;
			this.#kick?.();
		});
		while (!firstEnded) {
			const next = await this.#next();
			let timer: number | null = null;
			await new Promise<void>((resolve) => {
				if (firstEnded) return resolve();
				this.#kick = resolve;
				if (next !== null) timer = setTimeout(resolve, Math.max(0, next - Date.now()));
			});
			clearTimeout(timer);
			this.#kick = null;
			if (!firstEnded) await this.#start(failures);
		}
		await Promise.allSettled([...this.#running.values()].map((run) => run.done));
		await this.#arm();
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, `${failures.length} of the alarm's tasks failed`);
	}

	/** Starts each task due that is not running, adding its failure to `failures`; returns each one's end. */
	async #start(failures: unknown[]): Promise<Promise<unknown>[]> {
		const now = Date.now();
		const started: Promise<unknown>[] = [];
		for (const [key, at] of await this.ctx.storage.list<number>({ prefix: DUE })) {
			const task = key.slice(DUE.length) as Task;
			if (at > now || this.#running.has(task)) continue;
			const run: Run = { rescheduled: false, done: Promise.resolve() };
			this.#running.set(task, run);
			run.done = this.#run(task).then(
				async () => {
					if (!run.rescheduled) await this.ctx.storage.delete(key);
				},
				async (err: unknown) => {
					failures.push(err);
					const was = await this.#due(task);
					await this.ctx.storage.put(key, Math.min(was ?? Infinity, Date.now() + RETRY));
				},
			);
			started.push(
				run.done.finally(() => {
					this.#running.delete(task);
					this.#kick?.();
				}),
			);
		}
		return started;
	}

	/** When the soonest task not running is due, or null when none is. */
	async #next(): Promise<number | null> {
		const due = [...(await this.ctx.storage.list<number>({ prefix: DUE }))]
			.filter(([key]) => !this.#running.has(key.slice(DUE.length) as Task))
			.map(([, at]) => at);
		return due.length === 0 ? null : Math.min(...due);
	}

	/**
	 * Runs `task`, whose time came. Before the views here are first derived, each but the sweep waits out the sweep's
	 * first backfill of the post index, keeping its time a little later, rather than reading the whole posts log; the
	 * sweep, which the cron requests once its attempt at the index settles, derives them.
	 */
	async #run(task: Task): Promise<void> {
		if (
			task !== "sweep" &&
			!(await this.ctx.storage.get<string | boolean>(DERIVED)) &&
			(await postIndexBackfilling(this.env))
		)
			return this.#schedule(task, Date.now() + BURST, true);
		switch (task) {
			case "index":
				return this.#alarm();
			case "runs":
				return this.#runsBatch();
			case "ran":
				return this.#ran();
			case "sweep":
				return this.#sweep();
			case "workflow":
				// Serial, so the series derive from views the logs have caught up, and only once derived, so one a removal
				// cleared stays cleared; the sweep derives them otherwise.
				return this.#serial(
					async () => {
						const info = await this.ctx.storage.get<Info>("info");
						if (info && (await this.ctx.storage.get<string | boolean>(DERIVED))) await this.#workflow(info.id);
					},
					"action",
					false,
				);
			default:
				return this.#pass(task.slice("queue:".length));
		}
	}

	/** When `task` is next due, unless only the run under way is, which keeps its time until it ends. */
	async #due(task: Task): Promise<number | undefined> {
		const run = this.#running.get(task);
		return run && !run.rescheduled ? undefined : await this.ctx.storage.get<number>(DUE + task);
	}

	/** What follows the batches of run reads that read any, kept until it runs. */
	async #ran(): Promise<void> {
		const ran = await this.ctx.storage.get<Ran>(RAN);
		if (ran === undefined) return;
		await this.#afterRuns(ran.changed);
		// Unless a batch read more meanwhile, which has this task run again.
		await this.ctx.storage.transaction(async (txn) => {
			if ((await txn.get<Ran>(RAN))?.batches === ran.batches) await txn.delete(RAN);
		});
	}

	/** Leaves what follows a batch of run reads to its own task, which refreshes the pages when `changed`. */
	async #markRan(changed: boolean): Promise<void> {
		await this.ctx.storage.transaction(async (txn) => {
			const was = await txn.get<Ran>(RAN);
			await txn.put(RAN, { changed: changed || was?.changed === true, batches: (was?.batches ?? 0) + 1 });
		});
		await this.#schedule("ran", Date.now());
	}

	/**
	 * A maintainer's tap on a run attempt whose read was given up: `retry` queues it to be read again, and it holds a
	 * release until that read succeeds; `clear` forgets it. `gone` when they no longer maintain the repository, `stale`
	 * when the attempt is no longer listed as unread.
	 */
	settleUnread(request: {
		run: number;
		attempt: number;
		action: "retry" | "clear";
		person: number;
	}): Promise<"done" | "gone" | "stale"> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info || !(await this.#maintains(info.id, request.person))) return "gone";
			const reads = await this.#runReads();
			if (request.action === "retry") {
				if (!reads.retry(request.run, request.attempt)) return "stale";
				await this.#schedule("runs", Date.now());
			} else {
				if (!reads.clear(request.run, request.attempt)) return "stale";
				// A retry that failed on something else left the repository flagged, which nothing waiting now explains.
				if (!reads.waiting()) await cleared(this.env, info.id, true);
				// What it held may pass now.
				await this.#markRan(true);
			}
			return "done";
		});
	}

	/** The run reads waiting. */
	async #runReads(): Promise<Reads> {
		// A parked attempt whose read code from before the give-up enqueued is read again.
		if (this.#reads.recover()) await this.#schedule("runs", Date.now());
		return this.#reads;
	}

	/** Keeps `reads` for a batch to read soon. */
	async #enqueueRuns(id: number, reads: Read[]): Promise<void> {
		if (await (await this.#runReads()).enqueue(id, reads)) await this.#schedule("runs", Date.now());
	}

	/**
	 * Reads the run reads due, beside the index's operations, so a long batch never holds up a person's tap, and leaves
	 * what follows to a task of its own, in the index's turn: release checks and pages refresh when one
	 * changed. A read that failed is due again after its wait.
	 */
	async #runsBatch(): Promise<void> {
		await this.#removal;
		const info = await this.ctx.storage.get<Info>("info");
		if (!info) return;
		await this.#ready();
		const reads = await this.#runReads();
		this.#runsLog ??= new raw.Writer(this.env, this.ctx.storage, stream(info.id, this.#db), "runs");
		const log = this.#runsLog;
		const ran = (changed: boolean) => this.#markRan(changed);
		try {
			const done = await spend.charged(this.env, "runs", async () => {
				// Before any read: the views hold every entry these reads appended, even one a failed read left underived.
				await log.settle();
				return reads.batch(this.env, info.id, async () =>
					this.#reader(info, await this.#client(info, Date.now()), log),
				);
			});
			if (done.read || done.changed) await ran(done.changed);
		} catch (err) {
			// As when the log's settling, which every read waits for, fails: the whole batch is tried again.
			if (await failed(this.env, info.id, err, true)) await ran(true);
			throw err;
		}
		const due = reads.due();
		if (due !== null) await this.#schedule("runs", due, true);
	}

	/** The index task: what webhooks marked, and what follows it. */
	#alarm(): Promise<void> {
		return this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info) return;
			const now = Date.now();
			const marks = await this.ctx.storage.get<Marks>("marks");
			spend.webhookTriggers([
				...new Set(Object.values(marks?.triggers ?? {}).flatMap((triggers) => Object.keys(triggers))),
			]);
			if (marks && !(await this.#read(info, marks, now))) {
				await this.#releases(info, now);
				return;
			}
			await this.#after(info, now);
		}, "webhook");
	}

	/** What follows a read of the marks: decisions and release checks. */
	async #after(info: Info, now: number): Promise<void> {
		await this.#decisions(info, now, false);
		await this.#releases(info, now);
	}

	/** Reads what the marks say changed; false when the read failed and is due again. */
	async #read(info: Info, marks: Marks, now: number): Promise<boolean> {
		// Reading everything rebuilds the tree's rows too, so a schema it records is never one the rows lack.
		if (marks.all) await this.ctx.storage.delete("tree");
		try {
			await this.#reporting(info, async () => {
				// First, so a failing read of the pull requests holds none of them.
				const marked = markedRuns(marks);
				if (marked.length > 0) {
					await this.#enqueueRuns(info.id, marked);
					// Handed off, so a pull request read that fails below does not hand them again on each retry.
					const left = await this.ctx.storage.get<Marks>("marks");
					if (left?.version === marks.version)
						await this.ctx.storage.put(
							"marks",
							forget(left, { heads: [], unscopedHeads: [], runs: [] }, runKeys(marks)),
						);
				}
				const client = await this.#client(info, now, "index");
				// Owed before any read, so one that fails part way still leaves the prompts owed.
				if (marks.all || marks.tree || marks.statuses || marks.pulls.length > 0 || marks.checked?.length)
					await this.ctx.storage.put("prompts:stale", true);
				// As in the sweep, a new tree's claims stay owed until a claim read succeeds, even once the tree is unchanged.
				if ((marks.all || marks.tree) && (await this.#readTree(info, client, now, false)))
					await this.ctx.storage.put("claims:stale", true);
				// A read of everything stamps the day's statuses, so it reads again what an attempt on an earlier day wrote.
				if (marks.all || marks.statuses)
					await this.#readPulls(info, client, "marked", marks.all ? Date.parse(day(now)) : 0);
				else {
					const bases: Bases = new Map();
					const probes = new Map<string, Pages>();
					const whole = new Set(marks.pulls);
					for (const number of whole) {
						const missing = () => this.#noPull(info, client, number, postedOnly(marks, number));
						await this.#readPull(info, client, number, { bases, probes, missing });
					}
					for (const number of new Set(marks.checked))
						if (!whole.has(number)) await this.#refresh(info, client, number, bases, probes);
				}
				if (marks.all) {
					await this.#readClosed(info, client, true);
					await this.#readIssues(info, client);
				}
				// Reading every PR again may find one that opened or closed without its webhook.
				const stale = (await this.ctx.storage.get<boolean>("claims:stale")) === true;
				if (marks.all || marks.statuses || marks.claims || stale) await this.#readClaims(info, client, "always");
				await this.#quests(info, now);
				await this.#prompts(info);
			});
			if (marks.all) await this.ctx.storage.put({ schema: SCHEMA, statuses: day(now) });
			if (marks.all || marks.statuses) await this.ctx.storage.delete("pulls:since");
		} catch (err) {
			// The marks stay until a read succeeds, even if this object restarts; the error is on the repository's
			// row meanwhile.
			console.error(`${info.owner}/${info.name}:`, err);
			// Record when the failed read can retry.
			await this.ctx.storage.put("marks:retrying", now + RETRY);
			await this.#schedule("index", now + RETRY, true);
			return false;
		}
		await this.ctx.storage.delete("marks:retrying");
		// Only work marked again during the read stays due. It waits for the rest of its burst, longer for CI progress
		// alone, unless the alarm is already due sooner.
		const left = await this.ctx.storage.get<Marks>("marks");
		if (left) {
			const due = Object.fromEntries(Object.entries(left.due ?? {}).filter(([, version]) => version > marks.version));
			if (Object.keys(due).length === 0) await this.ctx.storage.delete("marks");
			else {
				// Work marked again is charged to what marked it since; a re-mark that named nothing new, to what it was for.
				const triggers = Object.fromEntries(
					Object.keys(due).map((key) => {
						const tags = Object.entries(left.triggers?.[key] ?? {});
						const newer = tags.filter(([, version]) => version > marks.version);
						return [key, Object.fromEntries(newer.length > 0 ? newer : tags)];
					}),
				);
				await this.ctx.storage.put("marks", {
					...left,
					all: due.all !== undefined,
					tree: due.tree !== undefined,
					claims: due.claims !== undefined,
					statuses: due.statuses !== undefined,
					pulls: left.pulls.filter((number) => due[`pull:${number}`] !== undefined),
					checked: left.checked?.filter((number) => due[`check:${number}`] !== undefined),
					heads: left.heads?.filter((head) => due[`head:${head}`] !== undefined),
					unscopedHeads: left.unscopedHeads?.filter((head) => due[`unscoped:${head}`] !== undefined),
					runs: left.runs?.filter((read) => due[`read:${readKey(read)}`] !== undefined),
					due,
					triggers,
				});
				await this.#wake(Date.now() + (activityOf(left) > marks.version ? BURST : PROGRESS));
			}
		}
		return true;
	}

	/** Has the index's task run at `at`, unless it is already due sooner. */
	#wake(at: number): Promise<void> {
		return this.#schedule("index", at);
	}

	/**
	 * Keeps `task` due at `at`, unless it is already due sooner, or in place of its time when `replace`, and sets the
	 * alarm for the soonest task; an alarm under way looks again for tasks due.
	 */
	async #schedule(task: Task, at: number, replace = false): Promise<void> {
		const was = await this.#due(task);
		if (!replace && was !== undefined && was <= at) return;
		await this.ctx.storage.put(DUE + task, at);
		const run = this.#running.get(task);
		if (run) run.rescheduled = true;
		await this.#arm();
		this.#kick?.();
	}

	/** Sets the alarm for the soonest task due, or none. */
	async #arm(): Promise<void> {
		const due = [...(await this.ctx.storage.list<number>({ prefix: DUE })).values()];
		const at = due.length === 0 ? null : Math.min(...due);
		if ((await this.ctx.storage.getAlarm()) === at) return;
		if (at === null) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}

	/**
	 * Notes that a read of `pull` begun at `readAt` finished recording it, so a read the limit cuts short does not read
	 * it again: a read of every status in progress skips it while open as read, and it leaves the marks, a whole read
	 * both its marks and a status read only its status mark, unless marked again since `readAt`. The prompts a dropped
	 * mark owed stay owed.
	 */
	async #recorded(pull: Pull, readAt: number, statusOnly: boolean): Promise<void> {
		const resumable = await this.ctx.storage.get<Resumable>("pulls:since");
		const update: Record<string, unknown> = {};
		// A closed one leaves the listing, so it vouches for nothing a retry lists, such as its reopening.
		if (resumable && pull.state === "open") {
			const recorded: Recorded = { at: readAt, head: pull.head.sha, updated: pull.updated_at };
			update["pulls:since"] = { ...resumable, done: { ...resumable.done, [pull.number]: recorded } };
		}
		const marks = await this.ctx.storage.get<Marks>("marks");
		if (marks && (this.#lastMark(pull.number, pull.base.ref, pull.head.sha) ?? 0) < readAt) {
			const pulls = statusOnly ? marks.pulls : marks.pulls.filter((n) => n !== pull.number);
			const checked = marks.checked?.filter((n) => n !== pull.number);
			if (pulls.length !== marks.pulls.length || checked?.length !== marks.checked?.length) {
				const keys = [`check:${pull.number}`, ...(statusOnly ? [] : [`pull:${pull.number}`])];
				Object.assign(update, { marks: forget(marks, { pulls, checked }, keys), "prompts:stale": true });
			}
		}
		if (Object.keys(update).length > 0) await this.ctx.storage.put(update);
	}

	/**
	 * Marks what to read again once its burst ends; `progress` marks are only CI progress, whose read waits longer.
	 * `triggers` are what asked for it; a re-mark naming none is charged to what the work was already pending for.
	 */
	async #mark(marks: Partial<Marks>, progress = false, triggers: readonly string[] = ["index"]): Promise<void> {
		// The statuses it says may have changed stop being served from the index until a read that begins after it.
		const info = await this.ctx.storage.get<Info>("info");
		// A re-mark naming no trigger still keeps its time.
		const named = triggers.length > 0 ? triggers : ["index"];
		if (info && (marks.all || marks.statuses)) {
			const at = this.#tick();
			this.#markedAll = stamp(this.#markedAll, named, at);
			await this.#db.prepare("UPDATE pulls SET marked_at = ? WHERE repository_id = ?").bind(at, info.id).run();
		} else if (info && (marks.pulls?.length || marks.checked?.length)) {
			const at = this.#tick();
			// A status mark is remembered by the commit or base it came for, so a read can tell it from other activity.
			for (const number of marks.pulls ?? []) this.#marked.set(number, stamp(this.#marked.get(number), named, at));
			for (const number of marks.checked ?? [])
				this.#statusMarked.set(number, stamp(this.#statusMarked.get(number), named, at));
			await this.#db
				.prepare(
					"UPDATE pulls SET marked_at = ? WHERE repository_id = ? AND number IN (SELECT value FROM json_each(?))",
				)
				.bind(at, info.id, JSON.stringify([...(marks.pulls ?? []), ...(marks.checked ?? [])]))
				.run();
		}
		// Likewise the claims, which a PR opening or closing or a quest branch moving changes.
		if (info && (marks.all || marks.claims))
			await this.env.DB.prepare("UPDATE repositories SET claims_marked_at = ? WHERE id = ?")
				.bind(this.#tick(), info.id)
				.run();
		const pending = await this.ctx.storage.get<Marks>("marks");
		const old = pending ?? NO_MARKS;
		const version = old.version + 1;
		const due = { ...old.due };
		const tagged = { ...old.triggers };
		// A delivery naming its runs reads only them; any other commit-wide.
		const added: Partial<Marks> = { ...marks, unscopedHeads: marks.runs ? [] : marks.heads };
		for (const key of markKeys(added)) {
			due[key] = version;
			const tags = { ...tagged[key], ...Object.fromEntries(triggers.map((trigger) => [trigger, version])) };
			tagged[key] = Object.keys(tags).length > 0 ? tags : { index: version };
		}
		await this.ctx.storage.put("marks", {
			version,
			activity: progress ? activityOf(old) : version,
			all: old.all || (marks.all ?? false),
			tree: old.tree || (marks.tree ?? false),
			claims: old.claims || (marks.claims ?? false),
			statuses: old.statuses || (marks.statuses ?? false),
			pulls: [...new Set([...old.pulls, ...(marks.pulls ?? [])])],
			checked: [...new Set([...(old.checked ?? []), ...(marks.checked ?? [])])],
			heads: [...new Set([...(old.heads ?? []), ...(marks.heads ?? [])])],
			unscopedHeads: [...new Set([...(old.unscopedHeads ?? old.heads ?? []), ...(added.unscopedHeads ?? [])])],
			runs: [...new Map([...(old.runs ?? []), ...(marks.runs ?? [])].map((read) => [readKey(read), read])).values()],
			due,
			triggers: tagged,
		});
		// A failed read's wait is kept, so a mark never hurries GitHub while it refuses. Otherwise the read is due once the
		// first mark's burst ends, which later marks never postpone, and a mark due sooner brings it forward; an alarm set
		// only for the end of a sitting must not delay a read.
		const retrying =
			pending !== undefined &&
			(await this.#due("index")) !== undefined &&
			(await this.ctx.storage.get("marks:retrying")) !== undefined;
		if (!retrying) await this.#wake(Date.now() + (progress ? PROGRESS : BURST));
	}

	/** Runs a read, recording on the repository's row why it failed, until one succeeds. */
	async #reporting(info: Info, read: () => Promise<void>): Promise<void> {
		try {
			await read();
		} catch (err) {
			await this.#failed(info, err);
			throw err;
		}
		if (await cleared(this.env, info.id)) this.#changed = true;
	}

	/** Records on the repository's row why `err` failed, from when failures began, until a read succeeds. */
	async #failed(info: Info, err: unknown): Promise<void> {
		if (await failed(this.env, info.id, err)) this.#changed = true;
	}

	#path(info: Info): string {
		return `/repos/${encodeURIComponent(info.owner)}/${encodeURIComponent(info.name)}`;
	}

	/** A quest document's text from its blob. */
	async #blob(info: Info, client: Api, file: { path: string; sha: string }): Promise<string> {
		const blob = await client.get<{ content: string; encoding: string }>(`${this.#path(info)}/git/blobs/${file.sha}`);
		if (blob.encoding !== "base64") throw new Error(`${file.path}: unexpected blob encoding ${blob.encoding}`);
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64(blob.content));
	}

	/** A commit's paths at the top of its tree and under `quest/`, and its quest documents' blobs. */
	async #list(
		info: Info,
		client: Api,
		commit: string,
	): Promise<{ paths: string[]; files: { path: string; sha: string }[] }> {
		const repo = this.#path(info);
		const { tree } = await client.get<{ tree: { sha: string } }>(`${repo}/git/commits/${commit}`);
		const root = await client.get<{ tree: TreeEntry[] }>(`${repo}/git/trees/${tree.sha}`);
		const dir = root.tree.find((entry) => entry.path === "quest" && entry.type === "tree");
		const paths = root.tree.map((entry) => entry.path);
		if (!dir) return { paths, files: [] };
		const quest = await client.get<{ tree: TreeEntry[]; truncated: boolean }>(
			`${repo}/git/trees/${dir.sha}?recursive=1`,
		);
		if (quest.truncated) throw new Error(`${info.owner}/${info.name}: the quest tree is too large to list`);
		paths.push(...quest.tree.map((entry) => `quest/${entry.path}`));
		const files = quest.tree
			.filter((entry) => entry.type === "blob" && isQuest(`quest/${entry.path}`))
			.map((entry) => ({ path: `quest/${entry.path}`, sha: entry.sha }));
		return { paths, files };
	}

	/**
	 * Logs the repository's open quests once a UTC day, once its tree and claims are read so each quest's state is the
	 * home page's, which the factory page charts over time. The day is kept apart from the tree, which a read of
	 * everything drops, so a later read that day logs nothing more; a failure leaves it to the next reconcile.
	 */
	async #quests(info: Info, now: number): Promise<void> {
		const today = day(now);
		if ((await this.ctx.storage.get<string>("quests:day")) === today) return;
		// A tree read before today holds yesterday's readiness, as a quest scheduled for today; claims a tree read left
		// owed would give a claimed quest another state. Either waits for the read that brings it up to date.
		if ((await this.ctx.storage.get<Tree>("tree"))?.day !== today) return;
		if ((await this.ctx.storage.get<boolean>("claims:stale")) === true) return;
		const { results } = await this.#db
			.prepare(
				`SELECT q.path, q.size, q.kind, ${milestones.QUEST_STATE} AS state FROM quests q WHERE q.repository_id = ?`,
			)
			.bind(info.id)
			.all<{ path: string; size: string | null; kind: string; state: milestones.State }>();
		const entry: milestones.QuestsEntry = {
			kind: "quests",
			at: now,
			context: null,
			body: {
				quests: results.filter((q) => q.kind === "quest").map(({ path, size, state }) => ({ path, size, state })),
				milestones: results.filter((q) => milestones.isMilestone(q.path)).map((q) => milestones.milestoneOf(q.path)),
			},
		};
		await this.#log(info.id).write(entry);
		await this.ctx.storage.put("quests:day", today);
	}

	/**
	 * Reads the default branch's quest tree, fetching only blobs not already held, and rewrites its rows; false
	 * when nothing changed since the last read. A repository with no commits is held as a tree of nothing at commit
	 * `EMPTY`, indexed with no commit.
	 */
	async #readTree(info: Info, client: Cached, now: number, conditional: boolean): Promise<boolean> {
		const repo = this.#path(info);
		const old = await this.ctx.storage.get<Tree>("tree");
		const refPath = `${repo}/git/ref/heads/${encodeURIComponent(info.defaultBranch)}`;
		let ref: { body: { object: { sha: string } }; etag: string | null } | null;
		try {
			ref = await client.conditional<{ object: { sha: string } }>(
				refPath,
				// Without a held tree a 304 names no commit, as after a read of everything drops it and then fails.
				conditional && old ? ((await this.ctx.storage.get<string>(`etag:${refPath}`)) ?? null) : null,
			);
		} catch (err) {
			// GitHub answers a ref of a repository with no commits 409, "Git Repository is empty".
			if (!(err instanceof GitHubError) || err.status !== 409) throw err;
			if (old?.commit === EMPTY) return false;
			if (old) throw err;
			await this.env.DB.prepare("UPDATE repositories SET indexed_at = ? WHERE id = ?").bind(now, info.id).run();
			this.#changed = true;
			await this.ctx.storage.put({
				tree: { commit: EMPTY, files: [], paths: [], lowPaths: true, day: day(now) } satisfies Tree,
				releases: { patterns: [], problems: [] } satisfies release.Releases,
			});
			return true;
		}
		const commit = ref?.body.object.sha ?? old?.commit;
		if (commit === undefined) throw new Error(`${info.owner}/${info.name}: no commit on ${info.defaultBranch}`);
		// The ETag is kept only once its commit is indexed, so a failed read is not skipped as unchanged next time.
		const etag = async () => {
			if (ref?.etag) await this.ctx.storage.put(`etag:${refPath}`, ref.etag);
		};
		// The release branches are kept apart from the tree, so a read of everything, which drops the tree, still knows
		// them when the risk file then can't be read. A tree indexed before they were read is read again once.
		let releases = await this.ctx.storage.get<release.Releases>("releases");
		if (old && commit === old.commit && day(now) === old.day && releases && old.lowPaths) {
			await etag();
			return false;
		}

		let files = old?.files ?? [];
		let paths = old?.paths;
		// The low paths the factory page judges closed PRs by, which change only with the commit.
		let rules: D1PreparedStatement[] = [];
		if (!old || commit !== old.commit) ({ files, paths } = await this.#list(info, client, commit));
		if (!old || commit !== old.commit || !old.lowPaths || !releases) {
			const read = await readRisk(client, repo, commit);
			const risk = read === null ? null : rulesOf(read);
			rules = [
				this.env.DB.prepare("UPDATE repositories SET risk = ? WHERE id = ?").bind(
					JSON.stringify({ sha: risk?.sha ?? null, ...(risk?.read ?? { high: [], low: [], problems: [] }) }),
					info.id,
				),
			];
			// A risk file that cannot be read keeps the releases it last named, and says why on every head's check.
			if (read === null) releases = { patterns: [], problems: [] };
			else if ("text" in read) releases = release.parseReleases(read.text);
			else {
				const kept = releases?.patterns ?? [];
				releases = { patterns: kept, problems: kept.length === 0 ? [] : [read.problem] };
			}
		}

		// Blobs are content-addressed, so a held one never changes; keep only those the tree still names.
		const held = await this.ctx.storage.list<string>({ prefix: "blob:" });
		const wanted = new Set(files.map((file) => `blob:${file.sha}`));
		const texts = new Map<string, string>();
		for (const file of files) {
			let text = held.get(`blob:${file.sha}`);
			if (text === undefined) {
				text = await this.#blob(info, client, file);
				await this.ctx.storage.put(`blob:${file.sha}`, text);
			}
			texts.set(file.path, text);
		}
		const stale = [...held.keys()].filter((key) => !wanted.has(key));
		// Storage deletes at most 128 keys at a time.
		for (let i = 0; i < stale.length; i += 128) await this.ctx.storage.delete(stale.slice(i, i + 128));

		const today = day(now);
		const docs = files.map((file) => parse(file.path, texts.get(file.path) ?? ""));
		const claims = (await this.ctx.storage.get<Record<string, string | null>>("claims")) ?? {};
		// The first tree read of a repository finds quests of any age, so only later reads see them appear.
		const known = await this.env.DB.prepare("SELECT 1 FROM repositories WHERE id = ? AND indexed_at IS NOT NULL")
			.bind(info.id)
			.first();
		await this.#db.batch(
			treeRows.rows(this.#db, info.id, { docs, texts, claims, today, observed: known !== null }, now),
		);
		// After the index's rows, so a failure here reads the tree again, and so that read knows the tree was seen.
		await this.env.DB.batch([
			this.env.DB.prepare("UPDATE repositories SET commit_sha = ?, indexed_at = ? WHERE id = ?").bind(
				commit,
				now,
				info.id,
			),
			...rules,
		]);
		this.#changed = true;
		await this.ctx.storage.put({
			tree: { commit, files, paths, lowPaths: true, day: today } satisfies Tree,
			releases: releases satisfies release.Releases,
		});
		await etag();
		return true;
	}

	/**
	 * Reads every open pull request, replacing the repository's rows, and reads each one's status. A sweep reads
	 * the status only of those whose `updated_at` or head moved, or whose head's checks changed by ETag, since a
	 * check reporting does not move `updated_at`, or that a webhook marked since their last read, as a check whose start
	 * was delivered after its finish. False when nothing changed. Each base's required checks are read
	 * once, by the first pull request against it whose status is read.
	 *
	 * A read of every status that fails partway, as when GitHub's limit runs out, resumes: until its caller finishes
	 * and drops `pulls:since`, each skips the pull requests recorded in full since the first began, and not before
	 * `notBefore`, that neither moved nor were marked since, so a repository whose reads cost more than one window's
	 * limit finishes over several rather than paying again for what it wrote.
	 */
	async #readPulls(
		info: Info,
		client: Cached,
		mode: "conditional" | "daily" | "marked",
		notBefore: number,
	): Promise<boolean> {
		const conditional = mode === "conditional";
		const bases: Bases = new Map();
		const heads = new Map<string, Pages>();
		const path = `${this.#path(info)}/pulls?state=open&per_page=100`;
		const listedAt = this.#tick();
		let resumed: { since: number; done: Record<number, Recorded> } | undefined;
		if (!conditional) {
			// Rows an older schema wrote lack facts this one reads, so a read begun before it changed starts over.
			const began = await this.ctx.storage.get<Resumable>("pulls:since");
			if (began && current(began.schema)) resumed = { since: Math.max(began.at, notBefore), done: began.done };
			else await this.ctx.storage.put("pulls:since", { at: listedAt, schema: SCHEMA, done: {} } satisfies Resumable);
		}
		const listed = conditional
			? await client.changed<Pull>(path, (await this.ctx.storage.get<Record<string, string>>("etag:pulls")) ?? {})
			: await client.all<Pull>(path);
		const { results } = await this.#db
			.prepare("SELECT number, head_sha, updated_at, marked_at, status_at FROM pulls WHERE repository_id = ?")
			.bind(info.id)
			.all<Known>();
		const known = new Map(results.map((row) => [row.number, row]));
		if (listed === null) {
			// The listing is unchanged, so only a check can have moved; the rows hold each head.
			let changed = false;
			for (const row of known.values()) {
				const checks = await this.#checks(info, client, row.number, row.head_sha, heads);
				if (checks || marked(row)) {
					await this.#refresh(info, client, row.number, bases, heads);
					changed = true;
				}
			}
			return changed;
		}

		const open = new Set(listed.items.map((pull) => pull.number));
		for (const pull of listed.items) {
			// A Delete's pending check on a pull request still open is settled: the close it guarded did not happen.
			await this.#finishClose(info, client, pull);
			const row = known.get(pull.number);
			const unmoved = row?.updated_at === pull.updated_at && row.head_sha === pull.head.sha;
			// Recorded in full by this read's earlier attempt, and neither moved, marked, nor written again since: a later
			// write that did not finish leaves the row's `status_at` past the entry.
			const done = resumed?.done[pull.number];
			const same = done?.head === pull.head.sha && done.updated === pull.updated_at;
			if (
				resumed &&
				same &&
				done.at >= resumed.since &&
				unmoved &&
				row.status_at === done.at &&
				(row.marked_at ?? 0) < done.at
			)
				continue;
			const moved = !conditional || !unmoved;
			const checks = await this.#checks(info, client, pull.number, pull.head.sha, heads);
			// One that moved on since it was listed is read whole.
			const read = { pull, fetched: listedAt, checks, bases, statusOnly: !moved };
			if ((checks || moved || (row !== undefined && marked(row))) && !(await this.#write(info, client, read)))
				await this.#readPull(info, client, pull.number, { probes: heads });
		}
		// One that left the listing closed without its webhook, so it is read for its closed row.
		for (const number of known.keys()) if (!open.has(number)) await this.#readPull(info, client, number);
		await this.ctx.storage.put("etag:pulls", listed.etags);
		return true;
	}

	/**
	 * Reads the open issues no quest tracks yet, those without the `quest` label, replacing the repository's rows when
	 * the listing changed by ETag. GitHub answers 410 for a repository with issues disabled, which has none.
	 */
	async #readIssues(info: Info, client: Cached): Promise<void> {
		const path = `${this.#path(info)}/issues?state=open&per_page=100`;
		let listed: { items: Issue[]; etags: Record<string, string> } | null;
		try {
			listed = await client.changed<Issue>(
				path,
				(await this.ctx.storage.get<Record<string, string>>("etag:issues")) ?? {},
			);
		} catch (err) {
			if (!(err instanceof GitHubError && err.status === 410)) throw err;
			listed = { items: [], etags: {} };
		}
		if (listed === null) return;
		const untriaged = listed.items.filter(
			(issue) =>
				issue.pull_request === undefined &&
				!issue.labels.some((label) => (typeof label === "string" ? label : label.name).toLowerCase() === QUEST_LABEL),
		);
		const rows = untriaged
			.map((issue) => [issue.number, issue.title, issue.html_url, issue.user?.login ?? null, issue.created_at] as const)
			.sort((a, b) => a[0] - b[0]);
		const { results: kept } = await this.#db
			.prepare("SELECT number, title, url, author, created_at FROM issues WHERE repository_id = ? ORDER BY number")
			.bind(info.id)
			.all<Record<string, unknown>>();
		// A listing that changed only by a pull request leaves the rows, and the pages showing them, as they were.
		if (JSON.stringify(kept.map((row) => Object.values(row))) !== JSON.stringify(rows)) {
			const insert = this.#db.prepare(
				"INSERT INTO issues (repository_id, number, title, url, author, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			);
			await this.#db.batch([
				this.#db.prepare("DELETE FROM issues WHERE repository_id = ?").bind(info.id),
				...rows.map((row) => insert.bind(info.id, ...row)),
			]);
			this.#changed = true;
		}
		await this.ctx.storage.put("etag:issues", listed.etags);
	}

	/**
	 * Records again each merged PR whose row misses how the queue landed it, as one whose closing read beat the queue's
	 * record of the landing, while that record is kept; and on a `full` pass, each closed PR whose row lacks its paths,
	 * whether it adds to plans, or when it was marked ready, as one recorded before the index read them, or one whose files GitHub lists too many
	 * of, which costs a read on each full pass only. Each is written as it is read, so a pass that fails partway keeps
	 * what it read.
	 */
	async #readClosed(info: Info, client: Api, full: boolean): Promise<void> {
		const [{ results: unread }, { results: landed }] = await this.#db.batch<{
			number: number;
			source: string;
			head: string;
			picked_at: string | null;
		}>([
			this.#db
				.prepare(
					`SELECT number FROM closed_pulls WHERE repository_id = ? AND ?
						AND (paths IS NULL OR plans_added IS NULL OR ready_at IS NULL)`,
				)
				.bind(info.id, full ? 1 : 0),
			this.#db
				.prepare(
					`SELECT DISTINCT c.number, q.source, q.head, q.picked_at FROM closed_pulls c JOIN queue_entries q
						ON q.repository_id = c.repository_id AND q.number = c.number AND q.base = c.base AND q.state = 'landed'
						AND q.commit_sha IN (c.head_sha, c.merge_sha) AND q.source IN ('class', 'pick')
					WHERE c.repository_id = ? AND c.merged_at IS NOT NULL AND c.merged_class IS NULL AND c.tapped_by IS NULL`,
				)
				.bind(info.id),
		]);
		// A pick counts only with the merge tap that made it, which the index holds.
		const picks = landed.filter((row) => row.source === "pick");
		const { results: tapped } = picks.length
			? await this.#db
					.prepare(
						`SELECT DISTINCT t.number FROM taps t JOIN json_each(?2) j ON t.number = j.value ->> '$.number'
							AND t.head = j.value ->> '$.head' AND t.picked_at = j.value ->> '$.picked_at'
						WHERE t.repository_id = ?1 AND t.action = 'merge'`,
					)
					.bind(info.id, JSON.stringify(picks))
					.all<{ number: number }>()
			: { results: [] };
		const numbers = new Set([
			...unread.map((row) => row.number),
			...landed.filter((row) => row.source === "class").map((row) => row.number),
			...tapped.map((row) => row.number),
		]);
		const results = [...numbers].sort((a, b) => a - b).map((number) => ({ number }));
		for (const { number } of results) {
			const pull = await client.get<Pull>(`${this.#path(info)}/pulls/${number}`);
			// Reopened since: its next read records it open, and again when it closes.
			if (pull.state === "closed") await this.#closed(info, client, pull);
		}
	}

	/**
	 * Records `pull`, read closed. The first read of a landing, merged or as the queue's landing of its head, first
	 * appends its `## Caused by` lines to the posts log as the index's own upload and, once its closed row is read, marks
	 * that landing in `indexed_fixes`, so a read that fails between appends them again (an idempotent replace under the
	 * same keys) and derives them rather than never, and a later edit of its description changes none of what it records.
	 */
	async #closed(info: Info, client: Api, pull: Pull): Promise<void> {
		// The queue's landing of a head, which it may have moved to the landed commit since, as for one GitHub leaves
		// unmerged; the landing indexed before; and, for one merged, whether its closed row was already merged, as a
		// merged PR never reopens and one merged before the index read bodies is left as it was.
		const [queued, marked, merged] = await this.#db.batch<{ landing: string }>([
			this.#db
				.prepare(
					`SELECT coalesce(commit_sha, head) AS landing FROM queue_entries WHERE repository_id = ?1 AND number = ?2
					AND base = ?3 AND state = 'landed' AND ?4 IN (head, commit_sha)`,
				)
				.bind(info.id, pull.number, pull.base.ref, pull.head.sha),
			this.#db
				.prepare("SELECT landing FROM indexed_fixes WHERE repository_id = ?1 AND number = ?2")
				.bind(info.id, pull.number),
			this.#db
				.prepare(
					"SELECT '' AS landing FROM closed_pulls WHERE repository_id = ?1 AND number = ?2 AND merged_at IS NOT NULL",
				)
				.bind(info.id, pull.number),
		]);
		const landing =
			pull.merged_at !== null ? (pull.merge_commit_sha ?? pull.head.sha) : (queued?.results[0]?.landing ?? null);
		const known =
			marked?.results[0]?.landing === landing || (pull.merged_at !== null && (merged?.results.length ?? 0) > 0);
		const fresh = landing !== null && !known;
		let appended = false;
		if (fresh) {
			const fix = {
				repository: `${info.owner}/${info.name}`.toLowerCase(),
				number: pull.number,
				created: new Date(Date.parse(pull.created_at)).toISOString(),
				body: pull.body ?? "",
			};
			appended = await indexFix(this.env, fix, info.id, Date.now());
		}
		await closed(this.#db, this.#reader(info, client), pull);
		// Marked only once the closed row is read, so a read that fails before appends the lines again and derives them.
		if (fresh)
			await this.#db
				.prepare(
					`INSERT INTO indexed_fixes (repository_id, number, landing) VALUES (?1, ?2, ?3)
					ON CONFLICT (repository_id, number) DO UPDATE SET landing = ?3`,
				)
				.bind(info.id, pull.number, landing)
				.run();
		// Derived now rather than at the next sweep; a failure is owed to the next post or sweep.
		if (appended) await derived(this.env, [info.id]);
	}

	/**
	 * Reads again the body of each of the `SCORES` most recently closed PRs whose row has a reviewer with no `score` key,
	 * as one recorded before reviewers had one, for those scores alone: every reviewer recorded since has the key, if
	 * null, so each is read once. Paced, and admitted only above the installation's reserve, since an installation holds
	 * thousands such rows, which read at once would spend the limit its merges need. Each PR is its own op, so one queued
	 * meanwhile, such as a merge tap, waits for one read at most. One that fails keeps its row, is logged, and is tried
	 * again next sweep.
	 */
	async #readScores(now: number): Promise<void> {
		const numbers = await this.#serial(async () => {
			const info = await this.ctx.storage.get<Info>("info");
			if (!info) return [];
			const { results } = await this.#db
				.prepare(
					`SELECT c.number FROM closed_pulls c WHERE c.repository_id = ? AND EXISTS (SELECT 1 FROM json_each(c.reviewers) r
					WHERE json_type(r.value, '$.score') IS NULL)
				ORDER BY c.closed_at DESC LIMIT ${SCORES}`,
				)
				.bind(info.id)
				.all<{ number: number }>();
			return results.map((r) => r.number);
		});
		for (const number of numbers) {
			const more = await this.#serial(async () => {
				const info = await this.ctx.storage.get<Info>("info");
				if (!info) return false;
				try {
					const client = await this.#client(info, now);
					const pull = await client.get<Pull>(`${this.#path(info)}/pulls/${number}`);
					// Reopened since: its next read records it open, and again with scores when it closes.
					if (pull.state === "closed") {
						await scores(this.#reader(info, client), pull);
						this.#changed = true;
					}
				} catch (err) {
					// Held to the reserve, so the rest waits for the next sweep.
					if (err instanceof GitHubError && err.limited) return false;
					console.error(`${info.owner}/${info.name}#${number} scores:`, err);
				}
				return true;
			}, "backfill");
			if (!more) return;
		}
	}

	/**
	 * Finishes a Delete whose check after its close failed: a pull request it left closed, unmerged, at a head other than
	 * the one its card showed is opened again, with the comment saying why, as the App. The pull request as it now is.
	 */
	async #finishClose(info: Info, client: Api, pull: Pull): Promise<Pull> {
		const key = `closing:${pull.number}`;
		const closing = await this.ctx.storage.get<Closing>(key);
		if (!closing) return pull;
		let now = pull;
		if (pull.state === "closed" && pull.merged_at === null && pull.head.sha !== closing.head) {
			const path = `${this.#path(info)}/pulls/${pull.number}`;
			await client.send("PATCH", path, { state: "open" });
			await client.post(`${this.#path(info)}/issues/${pull.number}/comments`, {
				body: cards.reopening(closing.login, pull.head.sha),
			});
			now = await client.get<Pull>(path);
		}
		await this.ctx.storage.delete(key);
		return now;
	}

	/**
	 * Reads one pull request and its status, keeping its row while it is open. `read` shares the bases' required checks
	 * across one read of many pull requests, and `missing` says whether a 404 on the pull request means none has the
	 * number, which reads nothing more, rather than failing the read.
	 */
	async #readPull(
		info: Info,
		client: Cached,
		number: number,
		read: { bases?: Bases; probes?: Map<string, Pages>; missing?: () => Promise<boolean> } = {},
	): Promise<void> {
		const fetched = this.#tick();
		let found: Pull;
		try {
			found = await client.get<Pull>(`${this.#path(info)}/pulls/${number}`);
		} catch (err) {
			if (err instanceof GitHubError && err.status === 404 && read.missing && (await read.missing())) return;
			throw err;
		}
		const pull = await this.#finishClose(info, client, found);
		if (pull.state === "open") {
			const checks = await this.#checks(info, client, number, pull.head.sha, read.probes ?? new Map());
			await this.#write(info, client, { pull, fetched, checks, bases: read.bases, statusOnly: false });
			return;
		}
		// Its closed row is derived before its open row goes, so a read that fails between leaves it with both, never
		// neither, and the next read finishes.
		await this.#closed(info, client, pull);
		const [gone] = await this.#db.batch([
			this.#db.prepare("DELETE FROM pulls WHERE repository_id = ? AND number = ?").bind(info.id, number),
			this.#db.prepare("DELETE FROM card_skips WHERE repository_id = ? AND number = ?").bind(info.id, number),
			this.#db.prepare("DELETE FROM card_answers WHERE repository_id = ? AND number = ?").bind(info.id, number),
		]);
		if ((gone?.meta.changes ?? 0) > 0) this.#changed = true;
		await this.#recorded(pull, fetched, false);
		await this.ctx.storage.delete([`checks:${number}`, `follow-ups:${number}`, `pull:${number}`]);
	}

	/**
	 * Whether a 404 on pull request `number` means no pull request has the number, so a read of its mark is done: one
	 * only review posts marked (`byPosts`) that has no open row names an issue's or no one's number, and any other mark
	 * is an issue's number only once GitHub's issues endpoint answers it as an issue that is no pull request, or as a
	 * deleted one, which a pull request never is (a 410 for issues disabled is no answer). Otherwise the 404 may be a replica catching up, and the read retries.
	 */
	async #noPull(info: Info, client: Cached, number: number, byPosts: boolean): Promise<boolean> {
		if (byPosts)
			return (
				(await this.#db
					.prepare("SELECT 1 FROM pulls WHERE repository_id = ? AND number = ?")
					.bind(info.id, number)
					.first()) === null
			);
		const answer = await client.send("GET", `${this.#path(info)}/issues/${number}`, undefined, [404, 410]);
		if (answer.status === 410) {
			// GitHub also answers 410 when the repository has issues disabled, which says nothing about the number.
			const gone = await answer.json<{ message?: unknown } | null>();
			return typeof gone?.message === "string" && /\bdeleted\b/i.test(gone.message);
		}
		if (!answer.ok) {
			await answer.body?.cancel();
			return false;
		}
		const issue = await answer.json<{ pull_request?: unknown } | null>();
		return typeof issue === "object" && issue !== null && issue.pull_request === undefined;
	}

	/**
	 * Reads one open pull request's status again, as when its checks finished or its base moved, from the pull request as
	 * last read, which those leave as it was. One read before the pull request was kept, or that moved meanwhile, is read
	 * whole. `bases` shares each base's required checks across one read of many, and `probes` shares each head's ETags.
	 */
	async #refresh(info: Info, client: Cached, number: number, bases: Bases, probes: Map<string, Pages>): Promise<void> {
		const pull = await this.ctx.storage.get<Pull>(`pull:${number}`);
		if (pull === undefined) return this.#readPull(info, client, number, { bases, probes });
		const fetched = this.#tick();
		const checks = await this.#checks(info, client, number, pull.head.sha, probes);
		if (!(await this.#write(info, client, { pull, fetched, checks, bases, statusOnly: true })))
			await this.#readPull(info, client, number, { probes });
	}

	/**
	 * The check runs and commit statuses' ETags when they differ from those the pull request last recorded. The pass
	 * probes each commit once, even when several PRs share it. Each PR records the result only after its status is read.
	 */
	async #checks(
		info: Info,
		client: Cached,
		number: number,
		head: string,
		heads: Map<string, Pages>,
	): Promise<Pages | null> {
		const old = (await this.ctx.storage.get<Pages>(`checks:${number}`)) ?? {};
		const commit = `${this.#path(info)}/commits/${head}`;
		let etags = heads.get(head);
		if (etags === undefined) {
			etags = {};
			for (const [resource, field] of [
				["check-runs", "check_runs"],
				["status", "statuses"],
			]) {
				const path = `${commit}/${resource}?per_page=100`;
				etags[path] = (await client.all<unknown>(path, field)).etags;
			}
			heads.set(head, etags);
		}
		const same = Object.entries(etags).every(([path, pages]) => {
			const previous = old[path] ?? {};
			const entries = Object.entries(pages);
			return (
				entries.length === Object.keys(previous).length &&
				entries.every(([url, etag]) => etag !== "" && etag === previous[url])
			);
		});
		return same ? null : etags;
	}

	/**
	 * Reads an open pull request's status as `quest status` does and writes its row, then keeps its head's new check
	 * ETags, so a failed read is not skipped as unchanged next time. A `statusOnly` write is false, writing nothing, when
	 * the status shows, or cannot be read because, the pull request moved on from `pull`.
	 */
	async #write(info: Info, client: Api, read: Write): Promise<boolean> {
		const { pull, fetched, checks, bases, statusOnly } = read;
		const pr = { owner: info.owner, repo: info.name, number: pull.number };
		let readAt: number;
		let status: Status;
		try {
			let shared: { needs: BaseNeeds; at: number } | undefined;
			if (bases) {
				const branch = pull.base.ref;
				shared = bases.get(branch);
				if (!shared) {
					const at = this.#tick();
					const needs = await requiredOf(new GitHubReader(deps(client)), pr, branch);
					shared = { needs: { owner: info.owner, repo: info.name, branch, needs }, at };
					bases.set(branch, shared);
				}
			}
			// Taken before the read, or before its base's shared requirements or `pull` itself were, so a webhook during any
			// leaves the row stale rather than passing for newer.
			readAt = Math.min(this.#tick(), fetched, shared?.at ?? Number.POSITIVE_INFINITY);
			status = await pullRequestStatus(pr, deps(client), shared?.needs);
		} catch (err) {
			// As when a lost delivery left `pull` on a base it has since left, whose requirements are refused or gone; the
			// whole read it falls back to fails again if the failure was not that.
			if (statusOnly) return false;
			throw err;
		}
		if (statusOnly && (status.head !== pull.head.sha || status.state !== "open" || status.draft !== pull.draft))
			return false;
		// A push between the two reads would pair this head's row with the next head's facts; a failed read is retried.
		if (status.head !== pull.head.sha)
			throw new Error(`#${pull.number}'s head moved from ${pull.head.sha} to ${status.head} while it was read`);
		status = await rounds.storedStatus(this.#db, info.id, pull.number, status);
		const body = pull.body ?? "";
		const json = (value: unknown) => (value === null ? null : JSON.stringify(value));
		const { summary, review } = cards.brief(body);
		const head = await rounds.counted(
			this.#db,
			rounds.onGitHub(new GitHubReader(deps(client)), info),
			info,
			{ number: pull.number, base: pull.base.ref },
			status,
		);
		// Cards and the queue weigh the review that posted runs count; the status the index serves keeps what GitHub
		// attests, as `quest status` reads it there.
		const counted = head.status;
		// The tier of the review that counts.
		const risk = counted.risk !== null && "tier" in counted.risk ? counted.risk : null;
		const followUps = pull.draft ? null : await this.#followUps(info, client, pull, body);
		const held = pull.labels.some((label) => isHoldLabel(label.name));
		const fork = pull.head.repo?.id !== info.id;
		const merges =
			!pull.draft && !held && !fork && followUps === null && unmergeable(body, head) === null
				? await this.#merges(info, client, pull, head)
				: null;
		// One merging on its own keeps when it first qualified while its head and low paths stay, so it keeps its place in the
		// queue, and a drop at this head stands.
		const open = this.#db
			.prepare(
				`INSERT INTO pulls (repository_id, number, title, url, author, base, head_ref, head_sha, quest, draft, held,
				handed_back, waits, updated_at, reviews, review_record, checks, auto_merge, merge_queue, landing_stopped, fork,
				risk, signals, summary, review, follow_ups, status, status_at, marked_at, open_pull, merges, size,
				local_reviews, author_id, review_head, caused_by)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23,
				?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36)
			ON CONFLICT (repository_id, number) DO UPDATE SET title = ?3, url = ?4, author = ?5, author_id = ?34,
				caused_by = ?36, base = ?6,
				head_ref = ?7, head_sha = ?8, quest = ?9, draft = ?10, held = ?11, handed_back = ?12, waits = ?13, updated_at = ?14,
				reviews = ?15, review_record = ?16, checks = ?17, auto_merge = ?18, merge_queue = ?19, landing_stopped = ?20,
				fork = ?21, risk = ?22, signals = ?23, summary = ?24, review = ?25, follow_ups = ?26,
				status = ?27, status_at = ?28, open_pull = ?30, size = ?32, local_reviews = ?33, review_head = ?35,
				merges = CASE WHEN head_sha = ?8 AND json_extract(merges, '$.low') = json_extract(?31, '$.low')
					THEN json_set(?31, '$.at', json_extract(merges, '$.at')) ELSE ?31 END`,
			)
			.bind(
				info.id,
				pull.number,
				pull.title,
				pull.html_url,
				pull.user?.login ?? null,
				pull.base.ref,
				pull.head.ref,
				pull.head.sha,
				pull.head.ref.startsWith("quest/") ? branchQuest(pull.head.ref) : null,
				pull.draft ? 1 : 0,
				held ? 1 : 0,
				// Only a draft hands back; `quest ready` drops the section as it readies one.
				pull.draft && handedBack(body) ? 1 : 0,
				JSON.stringify(pull.draft ? handBackWaits(body).map(inbox.draftWait) : []),
				pull.updated_at,
				JSON.stringify(status.reviews),
				// With where it came from, so a card says whether its author's body states it, and when it was given, which a
				// drop for a review taken away is weighed against.
				json(
					counted.reviewRecord && {
						...counted.reviewRecord,
						source: head.source,
						at: head.at,
						pushVerified: true,
						...(head.carried && { carried: true }),
					},
				),
				JSON.stringify(status.checks),
				json(status.autoMerge),
				json(status.mergeQueue),
				json(status.landingStopped),
				// A deleted fork leaves no head repository.
				fork ? 1 : 0,
				json(risk),
				status.signals.length,
				summary,
				review,
				json(followUps),
				forgeJson(status),
				readAt,
				// A row this inserts missed the marks made while it was read; one already there has them.
				this.#lastMark(pull.number, pull.base.ref, pull.head.sha),
				JSON.stringify(openPull(pull)),
				json(merges),
				recordedSize(body),
				JSON.stringify(localReviews(body)),
				pull.user?.id ?? null,
				head.reviewed,
				refused(body) ?? "",
			);
		await this.#db.batch([
			open,
			this.#db
				.prepare("INSERT OR IGNORE INTO pull_heads (repository_id, head_sha, number, seen_at) VALUES (?, ?, ?, ?)")
				.bind(info.id, pull.head.sha, pull.number, readAt),
		]);
		try {
			// A reopened PR is no longer closed; it is recorded again when it next closes. Its open row is written first,
			// so a read that fails between leaves it with both, never neither.
			await reopened(this.#reader(info, client), pull);
			// A mark made during the read may have found no row, or the old head's, so it is made again on this row, which
			// also asks for the read that brings the row up to date.
			const marked = this.#lastMark(pull.number, pull.base.ref, pull.head.sha);
			if (marked !== null && marked >= readAt) {
				// Charged to the deliveries that marked it since.
				const triggers = [
					...new Set(
						this.#sources(pull.number, pull.base.ref, pull.head.sha).flatMap((stamps) =>
							Object.keys(stamps).filter((trigger) => (stamps[trigger] ?? 0) >= readAt),
						),
					),
				];
				if (Math.max(latest(this.#markedAll), latest(this.#marked.get(pull.number))) >= readAt)
					await this.#mark({ pulls: [pull.number] }, false, triggers);
				// Only its base moving, or a check or status at its head, since, which its status alone shows; CI progress waits
				// for the rest of its burst as it did when marked.
				else await this.#mark({ checked: [pull.number] }, latest(this.#moved.get(pull.base.ref)) < readAt, triggers);
			}
			this.#changed = true;
			if (checks) await this.ctx.storage.put(`checks:${pull.number}`, checks);
			await this.ctx.storage.put(`pull:${pull.number}`, pull);
			// Its queue waits on this read when it merges on its own, or did, so it is told the outcome either way.
			const queued = await this.#db
				.prepare(
					`SELECT 1 FROM queue_entries WHERE repository_id = ? AND base = ? AND number = ? AND source = 'class'
					AND state IN ('waiting', 'queued', 'testing')`,
				)
				.bind(info.id, pull.base.ref, pull.number)
				.first();
			if ((merges && !("error" in merges)) || queued) await this.#poke(pull.base.ref);
			// A base no queue has read yet, or read only before it recorded GitHub's own queue, may be one it serves, or
			// one GitHub's queue does, which a card needs to know; its next pass records both.
			const known = await this.#db
				.prepare("SELECT 1 FROM queues WHERE repository_id = ? AND base = ? AND native IS NOT NULL")
				.bind(info.id, pull.base.ref)
				.first();
			if (!known) await this.#poke(pull.base.ref);
		} catch (err) {
			// The row is written but its read did not finish, so it stays marked: a retry neither drops it nor skips it as
			// read since a resumed read began.
			await this.#mark(statusOnly ? { checked: [pull.number] } : { pulls: [pull.number] }, false, []).catch((marking) =>
				console.error(`${info.owner}/${info.name}#${pull.number}:`, marking),
			);
			throw err;
		}
		await this.#recorded(pull, readAt, statusOnly);
		return true;
	}

	/**
	 * Whether a low-risk pull request, otherwise able to land, lands on its own: when every path its head changed since its
	 * merge base, a rename at both sides, falls under a low path of its base's risk file, as the base holds it now, or a
	 * built-in one, and none is held high or never lands on its own; or why that file cannot be read. Null when no low
	 * path covers it, or GitHub's list of its changes may be cut short.
	 *
	 * Only a pull request into the default branch, never retargeted, lands on its own. The rules come from the indexed
	 * tree when it is the commit compared against. Quest's status already compares the head a review it counts names with
	 * the base, at this same URL, so for a review of the current head the comparison is mostly a 304; for one carried
	 * from an older head it is a full read.
	 */
	async #merges(info: Info, client: Api, pull: Pull, review: rounds.HeadReview): Promise<cards.Merges | null> {
		// `unmergeable` passed, so a posted run counts and records the head low. Only a run on this very head, or one
		// carried across clean merges of the base that names the base's risk file, binds its tier to the risk file below:
		// one carried from another earlier head may have been classified under an older file.
		const { status } = review;
		if (!review.bound) return null;
		// The record names no base, and a pull request retargeted after its review keeps its merge base and head, so a
		// change reviewed against the default branch could otherwise land on a branch whose rule stayed stricter.
		if (pull.base.ref !== info.defaultBranch) return null;
		const indexed = await this.#rules(info);
		let compare: {
			base_commit: { sha: string };
			merge_base_commit: { sha: string };
			files?: ChangedFile[];
		};
		try {
			// A page of one commit still carries the whole comparison's file list.
			compare = await client.get(
				`${this.#path(info)}/compare/${encodeURIComponent(pull.base.ref)}...${status.head}?per_page=1`,
			);
		} catch (err) {
			// A head that shares no history with its base cannot be shown to touch only low paths.
			if (err instanceof GitHubError && [404, 422].includes(err.status)) return null;
			throw err;
		}
		// The risk file as the base held it for this comparison.
		const file =
			indexed?.commit === compare.base_commit.sha
				? indexed.file
				: await readRules(client, this.#path(info), compare.base_commit.sha);
		if (file !== null && file.read.problems.length > 0) return { error: file.read.problems.join("; ") };
		const { files } = compare;
		if (files === undefined || files.length >= COMPARE_FILES) return null;
		// A change adding to plans is never low, whatever tier an override recorded, so the built-in plans path covers only
		// what removes or cuts them.
		if (addsPlans(files)) return null;
		const paths = changedPaths(files);
		const found = covering(file?.read ?? null, paths);
		if (found === null) return null;
		// The classifier set the tier against the risk file as the base held it when the head was reviewed, at or after
		// its merge base: only a risk file no base commit touched since then is sure to be the one it read, even one
		// changed and changed back, so a file reworded since needs a tap, or a base merge and a review under the new one.
		if (!(await this.#riskSince(info, client, compare.merge_base_commit.sha, compare.base_commit.sha, pull.base.ref)))
			return null;
		// Nor does it name the base its classifier read, so a pull request ever retargeted, in either direction, may have
		// been judged under another branch's risk file: it needs a tap.
		const { items: events } = await client.all<{ event: string }>(
			`${this.#path(info)}/issues/${pull.number}/events?per_page=100`,
		);
		if (events.some((e) => e.event === "base_ref_changed")) return null;
		return {
			low: found.map((each) => each.pattern).join(", "),
			risk: file?.sha ?? null,
			at: new Date().toISOString(),
		};
	}

	/**
	 * Whether the last commit on base `branch`, at `tip` or later, to change the risk file is `since` or an ancestor of it,
	 * so every base from `since` to `tip` held the same risk file. Asked by the branch's name, whose answer changes only
	 * when the risk file does, so a push elsewhere costs a 304; a later change only refuses.
	 */
	async #riskSince(info: Info, client: Api, since: string, tip: string, branch: string): Promise<boolean> {
		if (since === tip) return true;
		const [last] = await client.get<{ sha: string }[]>(
			`${this.#path(info)}/commits?sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(RISK_FILE)}&per_page=1`,
		);
		if (last === undefined || last.sha === since) return true;
		const { status } = await client.get<{ status: string }>(`${this.#path(info)}/compare/${last.sha}...${since}`);
		return status === "ahead" || status === "identical";
	}

	/**
	 * The indexed tree of the default branch: its commit, and its risk file's blob and rules, or null where it has none;
	 * null before a tree's rules were indexed.
	 */
	async #rules(info: Info): Promise<{ commit: string; file: { sha: string; read: Rules } | null } | null> {
		const tree = await this.ctx.storage.get<Tree>("tree");
		if (!tree?.lowPaths) return null;
		const row = await this.env.DB.prepare("SELECT risk FROM repositories WHERE id = ?")
			.bind(info.id)
			.first<{ risk: string | null }>();
		if (!row?.risk) return null;
		const { sha, ...read } = JSON.parse(row.risk) as { sha: string | null } & Rules;
		return { commit: tree.commit, file: sha === null ? null : { sha, read } };
	}

	/**
	 * The quests a pull request's `## Follow-ups` links in this repository, as its head holds them, each with the
	 * `Maintainer:` items it added against its merge base; null for a body that links none, or for a head a tap pushed
	 * to record their answers, unless the body links a quest since that the tap never asked about, which leaves them
	 * unsettled. A link its head lacks, or a head GitHub cannot compare with its base, leaves them unsettled too, with
	 * why, rather than fail the repository's read; the card then refuses Merge. The merge base moves when the base takes
	 * in what the head holds, so a read is kept for the same head, merge base, and links, and a tap applies its answers
	 * against the merge base the card was read against.
	 */
	async #followUps(info: Info, client: Api, pull: Pull, body: string): Promise<cards.FollowUps | null> {
		const paths = linked(body);
		if (paths.length === 0) return null;
		const answered = await this.#db
			.prepare("SELECT links FROM card_answers WHERE repository_id = ? AND number = ? AND head = ?")
			.bind(info.id, pull.number, pull.head.sha)
			.first<{ links: string }>();
		if (answered) {
			const asked = new Set(JSON.parse(answered.links) as string[]);
			const added = paths.filter((path) => !asked.has(path));
			if (added.length === 0) return null;
			return {
				items: [],
				error: `its Follow-ups link ${added.join(", ")}, added after the answers recorded at this head, which no tap here asks about`,
				mergeBase: null,
			};
		}
		const unread = (err: unknown): cards.FollowUps => {
			if (err instanceof Refusal || (err instanceof GitHubError && [404, 422].includes(err.status)))
				return { items: [], error: `its follow-ups could not be read at its head: ${err.message}`, mergeBase: null };
			throw err;
		};
		let mergeBase: string;
		try {
			mergeBase = await this.#mergeBase(info, client, pull.base.ref, pull.head.sha);
		} catch (err) {
			return unread(err);
		}
		// The version names what a read holds, so one kept from before decisions kept their kind and choices is read again.
		const key = JSON.stringify([pull.head.sha, mergeBase, paths, 4]);
		const kept = await this.ctx.storage.get<{ key: string; read: cards.FollowUps }>(`follow-ups:${pull.number}`);
		if (kept?.key === key) return kept.read;
		const read = await this.#readFollowUps(info, client, pull.head.sha, mergeBase, paths).catch(unread);
		await this.ctx.storage.put(`follow-ups:${pull.number}`, { key, read });
		return read;
	}

	async #readFollowUps(
		info: Info,
		client: Api,
		commit: string,
		mergeBase: string,
		paths: string[],
	): Promise<cards.FollowUps> {
		const [head, base] = await this.#sides(info, client, commit, mergeBase);
		const items: cards.FollowUp[] = [];
		const missing: string[] = [];
		const asks = async (file: { path: string; sha: string }) =>
			inbox.asks(waits(parse(file.path, await this.#text(info, client, file))));
		for (const path of paths) {
			const file = head.get(path);
			if (!file) {
				missing.push(path);
				continue;
			}
			const was = base.get(path);
			const old = was ? await asks(was) : [];
			const text = await this.#text(info, client, file);
			items.push({
				path,
				title: parse(path, text).title?.text ?? null,
				goal: cards.excerpt(text, "Goal"),
				change: was === undefined ? "new" : was.sha === file.sha ? "same" : "edit",
				decisions: cards.pickAsks(await asks(file), old),
			});
		}
		return {
			items,
			error: missing.length === 0 ? null : `its Follow-ups link ${missing.join(", ")}, which its head lacks`,
			mergeBase,
		};
	}

	/** The commit a pull request's head and its base branch last shared. */
	async #mergeBase(info: Info, client: Api, base: string, head: string): Promise<string> {
		const compare = await client.get<{ merge_base_commit: { sha: string } | null }>(
			`${this.#path(info)}/compare/${encodeURIComponent(base)}...${head}?per_page=1`,
		);
		const mergeBase = compare.merge_base_commit?.sha;
		if (mergeBase === undefined) throw new Refusal(`${head} shares no history with ${base}`);
		return mergeBase;
	}

	/** The quest documents at a pull request's head and at its merge base, by path, and every path the head lists. */
	async #sides(
		info: Info,
		client: Api,
		head: string,
		mergeBase: string,
	): Promise<[Map<string, { path: string; sha: string }>, Map<string, { path: string; sha: string }>, string[]]> {
		const [atHead, atBase] = await Promise.all([this.#list(info, client, head), this.#list(info, client, mergeBase)]);
		const byPath = (files: { path: string; sha: string }[]) => new Map(files.map((file) => [file.path, file]));
		return [byPath(atHead.files), byPath(atBase.files), atHead.paths];
	}

	/** A quest document's text, from the blobs held for the indexed tree when it is one of them. */
	async #text(info: Info, client: Api, file: { path: string; sha: string }): Promise<string> {
		return (await this.ctx.storage.get<string>(`blob:${file.sha}`)) ?? (await this.#blob(info, client, file));
	}

	/**
	 * Which quests someone holds, as Quest's claim reader decides it from the repository's `quest/` branches and
	 * open pull requests. `changed` skips it when the branches answer 304; `always` reads it, as after the tree or
	 * the pull requests changed.
	 */
	async #readClaims(info: Info, client: Cached, when: "always" | "changed"): Promise<void> {
		// A repository with no commits has no branches, and GitHub answers their listing 409.
		if ((await this.ctx.storage.get<Tree>("tree"))?.commit === EMPTY) return;
		// Taken before the read, so a webhook during it leaves the claims stale rather than passing for newer.
		const began = this.#tick();
		const path = `${this.#path(info)}/git/matching-refs/heads/quest/`;
		const refs =
			when === "changed"
				? await client.changed<Ref>(path, (await this.ctx.storage.get<Record<string, string>>("etag:refs")) ?? {})
				: await client.all<Ref>(path);
		if (refs === null) return;
		const tree = await this.ctx.storage.get<Tree>("tree");
		const tips = new Map(
			refs.items
				.filter((ref) => ref.ref.startsWith("refs/heads/quest/"))
				.map((ref) => [ref.ref.slice("refs/heads/".length), ref.object.sha]),
		);
		const branches = (tree?.files ?? []).map((file) => questBranch(file.path));
		const { claims } = await held(
			new GitHubReader(deps(client)),
			{ upstream: { repository: { owner: info.owner, repo: info.name }, tips } },
			branches,
		);
		const holders = new Map(claims.map((claim) => [claim.branch, claim]));
		const row = this.#db.prepare("INSERT INTO claims (repository_id, branch, tip, pull, held) VALUES (?, ?, ?, ?, ?)");
		const found = Object.fromEntries(claims.map((claim) => [branchQuest(claim.branch), claim.url]));
		const old = (await this.ctx.storage.get<Record<string, string | null>>("claims")) ?? {};
		const entries = Object.entries(found);
		if (entries.length !== Object.keys(old).length || entries.some(([quest, url]) => old[quest] !== url))
			this.#changed = true;
		const claim = this.#db.prepare("UPDATE quests SET claimed = 1, claim_url = ? WHERE repository_id = ? AND path = ?");
		await this.#db.batch([
			this.#db.prepare("UPDATE quests SET claimed = 0, claim_url = NULL WHERE repository_id = ?").bind(info.id),
			...entries.map(([quest, url]) => claim.bind(url, info.id, quest)),
			// What /forge/held answers from, each branch whole.
			this.#db.prepare("DELETE FROM claims WHERE repository_id = ?").bind(info.id),
			...branches.map((branch) => {
				const holder = holders.get(branch);
				return row.bind(info.id, branch, tips.get(branch) ?? null, holder?.pull?.number ?? null, holder ? 1 : 0);
			}),
		]);
		// After the claims, so a failure here leaves /forge/held asking GitHub rather than trusting claims not yet written.
		await this.env.DB.prepare("UPDATE repositories SET claims_at = ? WHERE id = ?").bind(began, info.id).run();
		await this.ctx.storage.put({ claims: found, "etag:refs": refs.etags });
		await this.ctx.storage.delete("claims:stale");
	}

	/**
	 * Rewrites the repository's prompts from its indexed tree and handed-back drafts while a read that changed them
	 * left the rewrite owed. A prompt whose item is gone is deleted, unless a quest's item was answered.
	 */
	async #prompts(info: Info): Promise<void> {
		if ((await this.ctx.storage.get<boolean>("prompts:stale")) !== true) return;
		const { tree, texts } = await this.#held(info);
		await inbox.write(
			this.env,
			this.#db,
			info.id,
			[...texts].map(([path, text]) => parse(path, text)),
			tree.day,
		);
		await this.ctx.storage.delete("prompts:stale");
		this.#changed = true;
	}

	/** The indexed quest tree and each document's text. */
	async #held(info: Info): Promise<{ tree: Tree; texts: decisions.Texts; paths: Set<string> | null }> {
		const tree = await this.ctx.storage.get<Tree>("tree");
		if (!tree) throw new Error(`${info.owner}/${info.name}: no quest tree read yet`);
		const blobs = await this.ctx.storage.list<string>({ prefix: "blob:" });
		const texts = new Map<string, string>();
		for (const file of tree.files) {
			const text = blobs.get(`blob:${file.sha}`);
			if (text === undefined) throw new Error(`${file.path}: its blob ${file.sha} is not held`);
			texts.set(file.path, text);
		}
		return { tree, texts, paths: tree.paths ? new Set(tree.paths) : null };
	}

	/**
	 * Moves the quests' answers toward their quests: notes each decision pull request that landed or will not, then,
	 * once the sitting is over, opens the next. The sweep opens one even when no answer set the sitting, as a backstop.
	 * A failure is logged and tried again; the answers wait meanwhile.
	 */
	#decisions(info: Info, now: number, sweep: boolean): Promise<void> {
		return spend.charged(this.env, "decisions", async () => {
			try {
				const client = () => this.#client(info, now);
				// The next one may open now, unless answers given meanwhile are still in their sitting.
				if (await this.#settle(info, client, now)) {
					const sitting = await this.ctx.storage.get<number>("decisions:due");
					if (sitting === undefined || sitting <= now) await this.ctx.storage.put("decisions:due", now);
				}
				const due = await this.ctx.storage.get<number>("decisions:due");
				if (due !== undefined && due > now) return this.#wake(due);
				// A batch kept from a failed try is finished on the retry, even one a sweep started with no sitting.
				if (due === undefined && !sweep && !(await this.ctx.storage.get<Batch>("decisions:batch"))) return;
				await this.#decide(info, client, now);
				await this.ctx.storage.delete("decisions:due");
			} catch (err) {
				console.error(`${info.owner}/${info.name} decisions:`, err);
				await this.#wake(now + RETRY);
			}
		});
	}

	/**
	 * Notes each open decision pull request that left: landed, as the queue or GitHub says, records its answers; closed
	 * or dropped by the queue returns them to the inbox. True when one left.
	 */
	async #settle(info: Info, client: () => Promise<Api>, now: number): Promise<boolean> {
		const { results: decided } = await this.#db
			.prepare(
				`SELECT DISTINCT p.decision AS number, ${own.COLUMNS}
				FROM prompts p
				JOIN own_pulls o ON o.repository_id = p.repository_id AND o.number = p.decision
				LEFT JOIN pulls u ON u.repository_id = p.repository_id AND u.number = p.decision
				WHERE p.repository_id = ? AND p.decision IS NOT NULL AND p.recorded_at IS NULL`,
			)
			.bind(info.id)
			.all<Omit<own.Row, keyof own.Entry>>();
		const results = await own.queued(this.#db, info.id, info.defaultBranch, decided);
		let left = false;
		for (const row of results) {
			const gone = await own.left(client, this.#path(info), row);
			if (gone.kind === "open") continue;
			let landed = gone.kind === "landed";
			// A drop for a conflict is written again on the base as it is now rather than asked again.
			const again = gone.kind === "conflict";
			let why = `#${row.number} was closed without landing`;
			if (gone.kind === "moved")
				why = `#${row.number}'s head moved to ${gone.head} after it opened, so it no longer lands itself; merge it by hand, or close it and answer again`;
			else if (gone.kind === "dropped") why = `the queue dropped #${row.number}: ${gone.detail}`;
			else if (gone.kind === "merged") {
				const unrecorded = await this.#unrecorded(info, await client(), row, gone.pull);
				landed = unrecorded === null;
				if (unrecorded !== null) why = unrecorded;
			}
			if (landed)
				await this.#db
					.prepare(
						"UPDATE prompts SET recorded_at = ? WHERE repository_id = ? AND decision = ? AND recorded_at IS NULL",
					)
					.bind(now, info.id, row.number)
					.run();
			else if (again)
				await this.#db
					.prepare(
						"UPDATE prompts SET decision = NULL WHERE repository_id = ? AND decision = ? AND recorded_at IS NULL",
					)
					.bind(info.id, row.number)
					.run();
			else {
				const { results: ids } = await this.#db
					.prepare("SELECT id FROM prompts WHERE repository_id = ? AND decision = ? AND recorded_at IS NULL")
					.bind(info.id, row.number)
					.all<{ id: number }>();
				await this.#return(
					ids.map((r) => r.id),
					why,
				);
			}
			this.#changed = true;
			left = true;
		}
		return left;
	}

	/**
	 * Why a merged decision pull request did not record its answers in the default branch's quests, or null when it did.
	 * It did when it merged at the head the answers were written as, or at one that kept their edit, as after GitHub's
	 * Update branch: each answered item gone from its quest's `Waiting` and every line the decision commit added still
	 * there. Descending from that head proves nothing, since a later commit can undo the edit.
	 */
	async #unrecorded(info: Info, api: Api, row: { number: number; head: string }, pull: Pull): Promise<string | null> {
		// Merged into a base it was retargeted to, it records nothing in the default branch's quests.
		if (pull.base.ref !== info.defaultBranch)
			return `#${row.number} was merged into ${pull.base.ref}, not ${info.defaultBranch}`;
		if (pull.head.sha === row.head) return null;
		const { results } = await this.#db
			.prepare("SELECT quest, message FROM prompts WHERE repository_id = ? AND decision = ? AND recorded_at IS NULL")
			.bind(info.id, row.number)
			.all<{ quest: string; message: string }>();
		const answered = new Map<string, string[]>();
		for (const { quest, message } of results) answered.set(quest, [...(answered.get(quest) ?? []), message]);
		type Files = Map<string, { path: string; sha: string }>;
		const files = async (commit: string): Promise<Files> =>
			new Map((await this.#list(info, api, commit)).files.map((file) => [file.path, file]));
		let before: Files;
		let wrote: Files;
		try {
			// The decision commit is made on the tree its answers were read from, so its edit is its diff from its parent.
			const commit = await api.get<{ parents: { sha: string }[] }>(`${this.#path(info)}/git/commits/${row.head}`);
			const parent = commit.parents[0]?.sha;
			if (parent === undefined) throw new Error(`#${row.number}'s commit ${row.head} has no parent`);
			[before, wrote] = await Promise.all([files(parent), files(row.head)]);
		} catch (err) {
			// A commit force-pushed away can be collected, leaving nothing to show the merged head holds.
			if (!(err instanceof GitHubError) || ![404, 422].includes(err.status)) throw err;
			return `#${row.number} was merged at ${pull.head.sha}, and its answers' commit ${row.head} is gone`;
		}
		const merged = await files(pull.head.sha);
		const lost: string[] = [];
		for (const [quest, messages] of answered) {
			const at = merged.get(quest);
			const written = wrote.get(quest);
			if (at && written && at.sha === written.sha) continue;
			if (!at || !written) {
				lost.push(quest);
				continue;
			}
			const text = await this.#blob(info, api, at);
			const old = before.get(quest);
			const had = new Set(old ? (await this.#blob(info, api, old)).split("\n") : []);
			const added = (await this.#blob(info, api, written)).split("\n").filter((l) => l.trim() !== "" && !had.has(l));
			const lines = new Set(text.split("\n"));
			const asked = new Set(waits(parse(quest, text)).filter(onMaintainer).map(inbox.messageOf));
			if (messages.some((message) => asked.has(message)) || added.some((line) => !lines.has(line))) lost.push(quest);
		}
		if (lost.length === 0) return null;
		return `#${row.number} was merged at ${pull.head.sha}, which lost its answers' edit to ${lost.join(", ")}`;
	}

	/**
	 * Opens the next decision pull request: one person's answers not yet in one, edited into the default branch's quest
	 * tree as it is now. One is open at a time, so the next is written on the quests the last one left. An answer
	 * whose item changed since, or whose edit no longer passes `quest check`, returns to the inbox instead.
	 */
	async #decide(info: Info, client: () => Promise<Cached>, now: number): Promise<void> {
		let batch = await this.ctx.storage.get<Batch>("decisions:batch");
		while (true) {
			try {
				if (!batch) {
					if (!(await this.#pending(info))) return;
					const open = await this.#db
						.prepare(
							"SELECT 1 FROM prompts WHERE repository_id = ? AND decision IS NOT NULL AND recorded_at IS NULL LIMIT 1",
						)
						.bind(info.id)
						.first();
					if (open) return;
					const api = await client();
					if (await this.#readTree(info, api, now, true))
						await this.ctx.storage.put({ "claims:stale": true, "prompts:stale": true });
					await this.#prompts(info);
					batch = await this.#compose(info, now);
					if (!batch) continue;
				}
				await this.#open(info, batch, now);
				return;
			} catch (err) {
				const why = batch ? this.#refused(err, batch.login) : null;
				if (!batch || why === null) throw err;
				await this.#return(batch.ids, why);
				await this.ctx.storage.delete("decisions:batch");
				batch = undefined;
			}
		}
	}

	/** Whether any quest's answer waits for a decision pull request. */
	async #pending(info: Info): Promise<boolean> {
		const row = await this.#db
			.prepare(
				`SELECT 1 FROM prompts WHERE repository_id = ? AND pull IS NULL AND answered_at IS NOT NULL AND decision IS NULL
			AND recorded_at IS NULL AND returned IS NULL LIMIT 1`,
			)
			.bind(info.id)
			.first();
		return row !== null;
	}

	/**
	 * The first answerer's waiting answers as one commit on the indexed tree, made with their token, or null when none
	 * could be: each answer that cannot is returned to the inbox with why.
	 */
	async #compose(info: Info, now: number): Promise<Batch | undefined> {
		const { results: answered } = await this.#db
			.prepare(
				`SELECT p.id, p.quest, p.message, p.options, p.answer, p.answered_by, p.answered_at, p.present
			FROM prompts p
			WHERE p.repository_id = ? AND p.pull IS NULL AND p.answered_at IS NOT NULL AND p.decision IS NULL
				AND p.recorded_at IS NULL AND p.returned IS NULL
			ORDER BY p.answered_at, p.id`,
			)
			.bind(info.id)
			.all<{
				id: number;
				quest: string;
				message: string;
				options: string;
				answer: string;
				answered_by: number | null;
				answered_at: number;
				present: number;
			}>();
		const answerers = await store.people(
			this.env,
			answered.map((row) => row.answered_by),
		);
		const results = answered.map((row) => ({
			...row,
			login: row.answered_by === null ? null : (answerers.get(row.answered_by)?.login ?? null),
		}));
		const orphans = results.filter((row) => row.login === null || row.answered_by === null);
		if (orphans.length > 0)
			await this.#return(
				orphans.map((row) => row.id),
				"whoever answered it is no longer on kixel.quest, so nothing can record it in their name",
			);
		const changed = results.filter((row) => row.login !== null && row.present === 0);
		if (changed.length > 0)
			await this.#return(
				changed.map((row) => row.id),
				"its item changed in its quest after it was answered, as when it was reworded or removed",
			);
		const first = results.find((row) => row.login !== null && row.present === 1);
		if (!first) return undefined;
		const person = first.answered_by as number;
		const login = first.login as string;
		const rows = results.filter((row) => row.answered_by === person && row.present === 1);
		const ids = rows.map((row) => row.id);

		const { tree, texts, paths } = await this.#held(info);
		const byQuest = new Map<string, decisions.Decision[]>();
		for (const row of rows) {
			const decision = {
				message: row.message,
				options: JSON.parse(row.options) as inbox.Option[],
				answer: JSON.parse(row.answer) as inbox.Answer,
				by: login,
				day: day(row.answered_at),
			};
			byQuest.set(row.quest, [...(byQuest.get(row.quest) ?? []), decision]);
		}
		const edited = decisions.record(texts, byQuest, paths);
		if (typeof edited === "string") {
			await this.#return(ids, edited);
			return undefined;
		}

		// The item is someone else's text, posted in the person's name, so its mentions are broken as a draft's comment
		// breaks them.
		const lines = rows.map(
			(row) =>
				`- \`${row.quest}\`: ${inbox.unmention(row.message)}: ${inbox.describe(inbox.said(JSON.parse(row.answer)))}`,
		);
		const title = `quest: record ${login}'s ${rows.length === 1 ? "decision" : `${rows.length} decisions`}`;
		// GitHub refuses a body over 65,536 characters, so it lists what fits; the diff holds every answer in full.
		const listed: string[] = [];
		let size = 0;
		for (const l of lines) {
			size += [...l].length + 1;
			if (size > SUMMARY) break;
			listed.push(l);
		}
		if (listed.length < lines.length) listed.push(`- and ${lines.length - listed.length} more, each in the diff`);
		const body = [
			`${login} answered ${rows.length === 1 ? "this" : "these"} in the kixel.quest inbox. Each answer is recorded in its quest's Plan, and its \`Waiting\` item removed.`,
			"",
			...listed,
			"",
			"## Review",
			"",
			`No model reviewed this: no model wrote it. kixel.quest wrote it mechanically from ${login}'s own answers, checked it with \`quest check\`, and lands it through the queue once its checks pass.`,
			"",
		].join("\n");
		let commit: string;
		try {
			// A commit made with the person's token is theirs, as the pull request will be.
			const api = new Api(await auth.userToken(this.env, person, now));
			const path = this.#path(info);
			const base = await api.get<{ tree: { sha: string } }>(`${path}/git/commits/${tree.commit}`);
			const made = await api.post<{ sha: string }>(`${path}/git/trees`, {
				base_tree: base.tree.sha,
				tree: [...edited].map(([file, content]) => ({ path: file, mode: "100644", type: "blob", content })),
			});
			commit = (
				await api.post<{ sha: string }>(`${path}/git/commits`, {
					message: `${title}\n\n${lines.join("\n")}\n`,
					tree: made.sha,
					parents: [tree.commit],
				})
			).sha;
		} catch (err) {
			const why = this.#refused(err, login);
			if (why === null) throw err;
			await this.#return(ids, why);
			return undefined;
		}
		const batch: Batch = {
			person,
			login,
			ids,
			commit,
			branch: `decisions/${login}-${randomToken().slice(0, 8)}`,
			title,
			body,
		};
		// Kept before its branch exists, so a retry finishes this one rather than opening another.
		await this.ctx.storage.put("decisions:batch", batch);
		return batch;
	}

	/**
	 * Pushes a decision commit to its branch and opens its pull request, both in the person's name, then records it as
	 * the control plane's own at that head, the only fact that lets the queue land it with no pick or review. Each step
	 * finds what an earlier try already did.
	 */
	async #open(info: Info, batch: Batch, now: number): Promise<void> {
		// Recorded already, by a try that stopped before forgetting the batch: only the cleanup is left, which needs no
		// token, so a person signed out since cannot turn a recorded pull request into returned answers.
		// The same answers on the same base can make the same commit again, so the batch's own prompt must name it.
		const done = await this.#db
			.prepare(
				`SELECT 1 FROM own_pulls o JOIN prompts p ON p.repository_id = o.repository_id AND p.decision = o.number
			WHERE o.repository_id = ? AND o.head = ? AND o.kind = 'decision' AND p.id = ?`,
			)
			.bind(info.id, batch.commit, batch.ids[0] ?? 0)
			.first();
		if (done) {
			await this.ctx.storage.delete("decisions:batch");
			await this.#poke(info.defaultBranch);
			return;
		}
		// Only while the person still maintains the repository, read again from GitHub once stale, since the sitting and
		// any retry may outlast their grant. A person signed out since gets their answers back, as the token's refusal
		// says; unknown access with a token held waits for a later pass.
		await this.#readAccess(batch.person, now);
		const api = new Api(await auth.userToken(this.env, batch.person, now));
		const maintains = await this.#maintains(info.id, batch.person);
		if (maintains === null) throw new Error(`GitHub could not list ${batch.login}'s access just now`);
		const path = this.#path(info);
		const head = encodeURIComponent(`${info.owner}:${batch.branch}`);
		// An item that left and came back between tries is asked anew under a fresh prompt, which this batch's answer
		// is not, nor is an answer whose person no longer maintains the repository: neither must land, so a pull request
		// an earlier try opened closes.
		let current = 0;
		for (const ids of chunks(batch.ids)) {
			const row = await this.#db
				.prepare(
					`SELECT COUNT(*) AS n FROM prompts WHERE repository_id = ? AND id IN (${ids.map(() => "?").join(", ")})
				AND present = 1 AND answered_at IS NOT NULL AND decision IS NULL AND returned IS NULL`,
				)
				.bind(info.id, ...ids)
				.first<{ n: number }>();
			current += row?.n ?? 0;
		}
		const why = !maintains
			? `${batch.login} no longer maintains ${info.owner}/${info.name}`
			: current !== batch.ids.length
				? "its item changed while its pull request was being opened"
				: null;
		if (why !== null) {
			const [stale] = await api.get<Pull[]>(`${path}/pulls?state=open&head=${head}`);
			if (stale) await api.send("PATCH", `${path}/pulls/${stale.number}`, { state: "closed" });
			throw new Refusal(why);
		}
		try {
			await api.post(`${path}/git/refs`, { ref: `refs/heads/${batch.branch}`, sha: batch.commit });
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 422) throw err;
			const ref = await api.get<Ref>(
				`${path}/git/ref/heads/${batch.branch.split("/").map(encodeURIComponent).join("/")}`,
			);
			if (ref.object.sha !== batch.commit) throw new Refusal(`its branch ${batch.branch} moved to ${ref.object.sha}`);
		}
		const [found] = await api.get<Pull[]>(`${path}/pulls?state=open&head=${head}`);
		const pull =
			found ??
			(await api.post<Pull>(`${path}/pulls`, {
				title: batch.title,
				head: batch.branch,
				base: info.defaultBranch,
				body: batch.body,
			}));
		if (pull.user?.login.toLowerCase() !== batch.login.toLowerCase() || pull.head.sha !== batch.commit)
			throw new Refusal(`#${pull.number} on ${batch.branch} is not the one kixel.quest opened`);
		// Recorded only while the person still maintains the repository, read just before the write with nothing between,
		// since a lost ownership may have come during the GitHub calls above; the answers are marked with the record.
		const still = await this.#maintains(info.id, batch.person);
		if (still)
			await this.#db.batch([
				this.#db
					.prepare(
						`INSERT OR REPLACE INTO own_pulls (repository_id, number, head, kind, created_at)
					VALUES (?, ?, ?, 'decision', ?)`,
					)
					.bind(info.id, pull.number, batch.commit, now),
				...chunks(batch.ids).map((ids) =>
					this.#db
						.prepare(
							`UPDATE prompts SET decision = ?1 WHERE repository_id = ?2 AND id IN (${ids.map((_, i) => `?${i + 3}`).join(", ")})`,
						)
						.bind(pull.number, info.id, ...ids),
				),
			]);
		else {
			await api.send("PATCH", `${path}/pulls/${pull.number}`, { state: "closed" });
			throw new Refusal(`${batch.login} no longer maintains ${info.owner}/${info.name}`);
		}
		await this.ctx.storage.delete("decisions:batch");
		this.#changed = true;
		await this.#poke(info.defaultBranch);
	}

	/**
	 * Reports the release check by head SHA. A listed release waits for reads that could ingest a scheduled run on the
	 * default branch and fails while such a workflow's latest completed run has failed. A partial pull read may report failures
	 * but cannot grant a pass on incomplete information.
	 */
	#releases(info: Info, now: number, unread = false): Promise<void> {
		return spend.charged(this.env, "releases", async () => {
			try {
				const partial = unread || (await this.ctx.storage.get("marks:retrying")) !== undefined;
				const releases = (await this.ctx.storage.get<release.Releases>("releases")) ?? { patterns: [], problems: [] };
				const listed = releases.patterns.length > 0 || releases.problems.length > 0;
				const posted = await this.ctx.storage.list<string>({ prefix: "release:" });
				const { results: pulls } = await this.#db
					.prepare("SELECT head_ref, head_sha FROM pulls WHERE repository_id = ? ORDER BY number")
					.bind(info.id)
					.all<{ head_ref: string; head_sha: string }>();
				const heads = new Set<string>();
				const releaseHeads = new Set<string>();
				for (const pull of pulls) {
					heads.add(pull.head_sha);
					if (release.isRelease(releases, pull.head_ref)) releaseHeads.add(pull.head_sha);
				}
				const reads = releaseHeads.size > 0 ? await this.#runReads() : undefined;
				const pending = async () => {
					const marks = await this.ctx.storage.get<Marks>("marks");
					return Boolean(
						reads?.pendingRelease(info.id, info.defaultBranch, markedRuns(marks)) || reads?.holding(info.id).length,
					);
				};
				const releaseVersion = reads?.releaseVersion;
				let recheck = false;
				let scheduled: release.Check | undefined;
				let api: Api | undefined;
				if (reads && !(await pending()))
					scheduled = await release.scheduled(
						this.#db,
						info,
						releases,
						async () => (api ??= await this.#client(info, now)),
					);
				// A failed feature check write must never leave a release head showing an older pass while it waits.
				const otherHeads = [...heads].filter((sha) => !releaseHeads.has(sha));
				for (const sha of [...releaseHeads, ...otherHeads]) {
					const isRelease = releaseHeads.has(sha);
					const key = `release:${sha}`;
					const shown = posted.get(key);
					if (!listed && shown === undefined) continue;
					let made = !listed ? release.unlisted() : isRelease ? scheduled : release.other(releases);
					if (partial && made?.conclusion === "success") continue;
					if (isRelease && listed && made) {
						if (JSON.stringify(made) !== shown) api ??= await this.#client(info, now);
						// Webhooks can mark runs while GitHub answers about workflow configuration or the previous head.
						if (await pending()) made = undefined;
						else if (reads?.releaseVersion !== releaseVersion) {
							if (!recheck) await this.#markRan(false);
							recheck = true;
							continue;
						}
					}
					if (made) {
						const state = JSON.stringify(made);
						if (shown === state) continue;
						api ??= await this.#client(info, now);
						// A new run so the latest verdict is the one GitHub and the queue read.
						await api.post(`${this.#path(info)}/check-runs`, {
							name: release.RELEASE,
							head_sha: sha,
							status: "completed",
							conclusion: made.conclusion,
							output: { title: made.title, summary: made.summary },
						});
						await this.ctx.storage.put(key, state);
						continue;
					}
					// A waiting head shows pending even after a failure, since the unread run may supersede it.
					// Reported again when the attempts it names change. Kept as JSON with no `conclusion`, which a deploy before
					// this one parses as a head that is not failing and reports pending again.
					const held = reads?.holding(info.id) ?? [];
					// `summary` names the held summary's wording, so a check posted with an earlier one is posted again.
					const state =
						held.length === 0
							? PENDING
							: JSON.stringify({ held: held.map((u) => `${u.run}/${u.attempt}`), summary: HELD_WORDING });
					if (shown === state) continue;
					api ??= await this.#client(info, now);
					await api.post(`${this.#path(info)}/check-runs`, {
						name: release.RELEASE,
						head_sha: sha,
						status: "in_progress",
						output:
							held.length === 0
								? { title: "Waiting for Actions runs to be read", summary: PENDING_SUMMARY }
								: { title: "Held by a run that could not be read", summary: heldSummary(info, held) },
					});
					await this.ctx.storage.put(key, state);
				}
				// What a partial read missed is no reason to forget a head.
				if (partial) return;
				// Kept while the repository lists releases, so a head is reported only when what it shows changes; once it
				// lists none, every head left open has passed, and none is reported on again.
				const gone = [...posted.keys()].filter((key) => {
					const sha = key.slice("release:".length);
					return !listed || !heads.has(sha);
				});
				for (let i = 0; i < gone.length; i += 128) await this.ctx.storage.delete(gone.slice(i, i + 128));
			} catch (err) {
				console.error(`${info.owner}/${info.name} releases:`, err);
				await this.#wake(now + RETRY);
			}
		});
	}

	/** Why a decision pull request will never open, when a retry would meet the same answer. */
	#refused(err: unknown, login: string): string | null {
		if (err instanceof Refusal) return err.message;
		if (err instanceof auth.SignedOut || (err instanceof GitHubError && err.status === 401))
			return `${login} is signed out of kixel.quest, so it cannot be recorded in their name; sign in and answer again`;
		// GitHub answers a rate limit with 403 too, which a retry outlasts.
		if (err instanceof GitHubError && err.limited) return null;
		if (err instanceof GitHubError && [403, 404, 422].includes(err.status))
			return `GitHub refused to record it as ${login}: ${err.message}`;
		return null;
	}

	/**
	 * Returns answers that could not be recorded to the inbox with why. One whose item is still asked waits again, its
	 * earlier answer named in the note; one whose item changed keeps its answer beside the note until it is dismissed.
	 */
	async #return(ids: number[], why: string): Promise<void> {
		if (ids.length === 0) return;
		const results: { id: number; present: number; answer: string | null }[] = [];
		for (const some of chunks(ids)) {
			const read = await this.#db
				.prepare(`SELECT id, present, answer FROM prompts WHERE id IN (${some.map(() => "?").join(", ")})`)
				.bind(...some)
				.all<{ id: number; present: number; answer: string | null }>();
			results.push(...read.results);
		}
		const asked = this.#db.prepare(
			"UPDATE prompts SET decision = NULL, returned = ?, answer = NULL, answered_by = NULL, answered_at = NULL WHERE id = ?",
		);
		const changed = this.#db.prepare("UPDATE prompts SET decision = NULL, returned = ? WHERE id = ?");
		await this.#db.batch(
			results.map((row) =>
				row.present === 1
					? asked.bind(
							`Your answer "${inbox.describe(row.answer === null ? null : JSON.parse(row.answer))}" was not recorded: ${why}`,
							row.id,
						)
					: changed.bind(why, row.id),
			),
		);
		this.#changed = true;
	}
}

/** `ids` in pieces that leave room for a statement's other parameters within D1's 100 per statement. */
function chunks(ids: number[]): number[][] {
	const out: number[][] = [];
	for (let i = 0; i < ids.length; i += 90) out.push(ids.slice(i, i + 90));
	return out;
}

/** A decision pull request being opened: whose answers, and the commit made of them. */
interface Batch {
	person: number;
	login: string;
	ids: number[];
	commit: string;
	branch: string;
	title: string;
	body: string;
}

/** GitHub holds something other than what a decision pull request needs, which no retry changes. */
class Refusal extends Error {}
