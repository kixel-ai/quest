import { DurableObject } from "cloudflare:workers";
import { afkUnsure, isHoldLabel, refused, retirement, type Signal, type Status } from "@kixel-ai/quest-core/core";
import { GitHubReader, landedComment, pullRequestStatus } from "@kixel-ai/quest-core/github";
import { Access } from "./access";
import * as fanout from "./fanout";
import { type Api, GitHubError, GitHubGraphQLError } from "./github";
import { Lists } from "./lists";
import { RELEASE } from "./release";
import { repository } from "./repos";
import { deps } from "./repository";
import { riskEntry, unmergeable } from "./risk";
import * as rounds from "./rounds";
import type { Db, Statement } from "./store";

// Each repository's merge queues run in its `Repository` object, beside the index they read: their rows are in that
// object's database, and each base's pass is a task of its alarm.

/**
 * The check a queued base requires and nothing reports on a PR's head, so GitHub's auto-merge only waits: Quest's
 * `LAND_CHECK`, which `quest merge` and `quest status` already read.
 */
export const GATE = "quest land";

/** The auto-merge commit body trailer that pins the head a pick names, as Quest's `pin` writes it. */
const PIN = /^Quest-Land-Head: ([0-9a-f]{40})$/m;

/** The rule types the queue upholds although its fast-forward bypasses them, and how. */
const UPHELD: Record<string, string> = {
	creation: "it never creates the base",
	deletion: "it never deletes the base",
	non_fast_forward: "it only fast-forwards the base",
	required_linear_history: "it lands squash commits in a line",
	pull_request: "each pick's review decision must not block it, and its threads are resolved when the rule says so",
	required_status_checks: "each required check passes on the candidate, and the release check on each pick's head too",
	copilot_code_review: "it requests a review and blocks nothing",
};

/** The rule types that refuse a direct push, so their rulesets must let the App bypass them. */
const BLOCKS_PUSH = ["pull_request", "required_status_checks"];

/** How long GitHub may take to mark a PR merged once its head branch points at its commit on the base. */
const SETTLE = 60 * 1000;

/** How long a failed pass waits before it is tried again; the sweep also pokes every queue. */
export const RETRY = 60 * 1000;

/** How long landed and dropped entries, and finished candidates, stay on the queue page. */
const RETENTION = 7 * 24 * 60 * 60 * 1000;

/** A comment's told steps, as `queue_entries.told` counts them. */
const COMMENTED = 1;
const MOVED = 2;
/** A close was sent, so a retry checks that no push beat it before it counts as told. */
const CLOSING = 3;
/** Told in full: a drop disarmed its pick and said why, or a landing finished. */
export const TOLD = 4;

/**
 * Where a base's candidate is pushed, under the `quest-queue/` branches whose pushes a repository on Quest's own queue
 * already builds, and where its commits are made first, which nothing builds.
 */
const candidateBranch = (base: string) => `quest-queue/${base}/candidate`;
const scratchBranch = (base: string) => `quest-merge/${base}`;

/**
 * A squash message with the markers that keep GitHub Actions from running on a push, such as `[skip ci]`, unbracketed,
 * whether a pick's title or a quest path in a note holds one: CI would not build the candidate, which would then wait on
 * its checks forever.
 */
const unskipped = (message: string) =>
	message.replace(/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/gi, (_, marker: string) => `(${marker})`);

/**
 * Which of a repository's queues a change concerns: one base's, as a pick may start a queue none serves yet; the gated
 * ones, `base`'s alone when given; every one, served or not, as when the rules that decide which it serves change; or
 * those testing a commit as a candidate or waiting on it as a pick's head.
 */
export type Poke = { base: string } | { gated: true; base?: string } | { all: true } | { commit: string };

/** The bases of repository `id`, whose database `db` is, that `poke` names. */
export async function poked(db: Db, id: number, poke: Poke): Promise<string[]> {
	if ("gated" in poke) return bases(db.prepare(GATED).bind(id, poke.base ?? null));
	if ("base" in poke) return [poke.base];
	if ("all" in poke) return bases(db.prepare("SELECT base FROM queues WHERE repository_id = ?").bind(id));
	return bases(db.prepare(TESTING).bind(id, poke.commit));
}

const GATED = "SELECT base FROM queues WHERE repository_id = ?1 AND gated = 1 AND (?2 IS NULL OR base = ?2)";

const TESTING = `SELECT base FROM queue_candidates WHERE repository_id = ?1 AND sha = ?2 AND state IN ('building', 'testing')
	UNION SELECT base FROM queue_entries WHERE repository_id = ?1 AND head = ?2 AND state IN ('waiting', 'queued')`;

/**
 * The backstop behind the webhooks, which the repository's sweep pokes: every gated base, every base in GitHub's own
 * merge queue, whose cards return once it leaves it, not yet read for it, or with an open pull request, whose cards a
 * missed change of its rules would leave wrong, and every base the index shows a pick or one of the control plane's
 * own pull requests into.
 */
export function swept(db: Db, id: number): Promise<string[]> {
	return bases(
		db
			.prepare(
				`SELECT base FROM queues WHERE repository_id = ?1
					AND (gated = 1 OR native IS NOT 0 OR base IN (SELECT base FROM pulls WHERE repository_id = ?1))
				UNION SELECT p.base FROM pulls p WHERE p.repository_id = ?1 AND (p.auto_merge IS NOT NULL
					OR EXISTS (SELECT 1 FROM own_pulls o WHERE o.repository_id = p.repository_id AND o.number = p.number))`,
			)
			.bind(id),
	);
}

async function bases(statement: Statement): Promise<string[]> {
	return (await statement.all<{ base: string }>()).results.map((row) => row.base);
}

interface Target {
	repositoryId: number;
	base: string;
}

/**
 * A base's merge queue before it moved into its repository's object. It runs no pass: a poke or its alarm is handed to
 * the repository's object, and once that object retires it, it keeps nothing. Its class is deleted in a later deploy,
 * as `migrations/AGENTS.md` says.
 */
export class Queue extends DurableObject<Env> {
	/** As a Worker from before the move pokes it: its repository's queue runs a pass soon. */
	async poke(target: Target): Promise<void> {
		await repository(this.env, target.repositoryId).poke({ base: target.base });
	}

	override async alarm(): Promise<void> {
		const target = await this.ctx.storage.get<Target>("target");
		if (target) await repository(this.env, target.repositoryId).poke({ base: target.base });
		await this.ctx.storage.deleteAll();
	}

	/**
	 * Forgets everything it kept. An object runs one version at a time, so this answers only once no pass the Worker from
	 * before the move began runs here, and its repository's object copies what that pass wrote to D1 only after. Returns
	 * whether a pass was due, which the repository's object then runs instead.
	 */
	async retire(): Promise<boolean> {
		const due = (await this.ctx.storage.getAlarm()) !== null;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		return due;
	}
}

/** The repository a pass works on, as its object holds it. */
export interface Repo {
	id: number;
	owner: string;
	name: string;
}

/** What a pass works with: its repository's database, a client on its installation, and the base whose queue it is. */
export interface Context {
	env: Env;
	db: Db;
	client: Api;
	repo: Repo;
	base: string;
	now: number;
}

/** A check the base requires, from the app the rule names when it names one. */
interface Required {
	name: string;
	app: number | null;
}

/** A rule GitHub applies to a branch, as it lists them. */
export interface BranchRule {
	type: string;
	parameters?: Record<string, unknown>;
	ruleset_id: number;
}

/** What GitHub applies to a base: its rulesets' rules, and its classic protection with the checks that requires. */
export interface BaseRules {
	rules: BranchRule[];
	classic: { enabled: boolean; required: string[] };
}

/**
 * A base's {@link BaseRules}, read with the installation's token. A private repository on GitHub Free has no rulesets,
 * which GitHub answers with an upgrade notice, as Quest reads it.
 */
export async function baseRules(client: Api, path: string, base: string): Promise<BaseRules> {
	// One path parameter: `release/2026` in two segments would name another route.
	const branch = encodeURIComponent(base);
	let rules: BranchRule[];
	try {
		rules = (await client.all<BranchRule>(`${path}/rules/branches/${branch}?per_page=100`)).items;
	} catch (err) {
		if (!(err instanceof GitHubError && err.status === 403 && err.message.includes("Upgrade to GitHub Pro"))) throw err;
		rules = [];
	}
	const res = await client.send("GET", `${path}/branches/${branch}`, undefined, [404]);
	// A base deleted since, as a merged stack's, has no protection, so its pass records it rather than retry forever.
	const read: {
		protected?: boolean;
		protection?: {
			enabled?: boolean;
			required_status_checks?: { contexts?: string[]; checks?: { context: string }[] };
		};
	} = res.status === 404 ? { protected: false } : await res.json();
	const { protection } = read;
	// GitHub's schema makes `enabled` optional: a protected branch whose answer omits it is not taken for unprotected.
	const enabled = protection?.enabled ?? (read.protected === false ? false : undefined);
	if (enabled === undefined) throw new Error(`GitHub did not say whether ${base} has classic branch protection`);
	const checks = protection?.required_status_checks;
	return {
		rules,
		classic: {
			enabled,
			required: [...(checks?.contexts ?? []), ...(checks?.checks ?? []).map((check) => check.context)],
		},
	};
}

/** The checks a base requires, by its rulesets with the app each names, and by classic protection with none. */
export function requiredChecks(read: BaseRules): Required[] {
	return [
		...read.rules
			.filter((rule) => rule.type === "required_status_checks")
			.flatMap(
				(rule) => (rule.parameters?.required_status_checks as { context: string; integration_id?: number }[]) ?? [],
			)
			.map((row) => ({
				name: row.context,
				app: row.integration_id && row.integration_id > 0 ? row.integration_id : null,
			})),
		...read.classic.required.map((name) => ({ name, app: null })),
	];
}

/**
 * The required checks a pick's own head must pass: only the release check, which Kixel Quest reports on every head to
 * hold a release pull request while scheduled CI is failing, and passes on every candidate.
 */
const headRequired = (rules: Rules): Required[] => rules.required.filter((check) => check.name === RELEASE);

/** What the base's rules ask of the queue. */
interface Rules {
	/** It requires the gate check, so it is a queue's to land. */
	gated: boolean;
	/** It uses GitHub's own merge queue, which a tap leaves to GitHub. */
	native: boolean;
	/** Why a gated base cannot be served: the base is broken for it. */
	error: string | null;
	/**
	 * Why the queue leaves a gated base unserved: its `error`, or, with no error, that another app's queue lands it,
	 * which is no fault.
	 */
	refusal: string | null;
	/** The required checks besides the gate. */
	required: Required[];
	/** Its review threads must be resolved. */
	threads: boolean;
}

interface Checks {
	passed: string[];
	failing: string[];
	pending: string[];
}

/** An open pull request into the base, as the queue's query reads it. */
interface Node {
	id: string;
	number: number;
	title: string;
	body: string;
	url: string;
	isDraft: boolean;
	headRefName: string;
	headRefOid: string;
	reviewDecision: string | null;
	author: { login: string; databaseId?: number } | null;
	headRepository: { nameWithOwner: string } | null;
	labels: { nodes: { name: string }[] };
	autoMergeRequest: { enabledAt: string; commitBody: string | null; enabledBy: { login: string } | null } | null;
	reviewThreads?: { pageInfo: { hasNextPage: boolean }; nodes: { isResolved: boolean }[] };
}

const PULLS = `query QueuePulls($owner: String!, $name: String!, $base: String!, $after: String, $threads: Boolean!) {
	repository(owner: $owner, name: $name) {
		pullRequests(states: OPEN, baseRefName: $base, first: 50, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				id number title body url isDraft headRefName headRefOid reviewDecision
				author { login ... on User { databaseId } }
				headRepository { nameWithOwner }
				labels(first: 100) { nodes { name } }
				autoMergeRequest { enabledAt commitBody enabledBy { login } }
				reviewThreads(first: 100) @include(if: $threads) { pageInfo { hasNextPage } nodes { isResolved } }
			}
		}
	}
}`;

/**
 * How a pull request joined the queue: a person's pick, the auto-merge `quest merge` pins to its head; the control
 * plane's own pull request; or a low change its base's risk file lets merge on its own, stored as `class`.
 */
type Source = "pick" | "own" | "class";

/** A pull request the queue may land, at the head the pick names. */
interface Pick {
	node: Node;
	source: Source;
	by: string | null;
	at: string;
}

/** A pull request whose pick cannot stand, such as one pushed to after it was picked. */
interface Eject {
	node: Node;
	reason: "head_moved" | "not_pinned";
	detail: string;
}

interface Entry {
	number: number;
	title: string;
	url: string;
	head: string;
	source: Source;
	/** Who picked it; for its own pull request, what kind it is; and for a low change, the low paths covering it. */
	picked_by: string | null;
	picked_at: string;
	state: "waiting" | "queued" | "testing" | "landed" | "dropped";
	reason: string | null;
	detail: string | null;
	candidate: number | null;
	commit_sha: string | null;
	told: number;
	updated_at: number;
}

interface Candidate {
	n: number;
	numbers: string;
	state: "pending" | "building" | "testing" | "landed" | "failed" | "abandoned";
	base_sha: string | null;
	sha: string | null;
	checks?: string | null;
	cancelled?: number;
}

const ACTIVE = ["waiting", "queued", "testing"];

/** GraphQL error types by which GitHub rejects a ref update itself, which no retry changes. */
const REFUSALS = ["UNPROCESSABLE", "FORBIDDEN"];

/**
 * Whether a GraphQL error rejects a ref update itself, as a rule or permission does, rather than fail in a way a retry
 * may not meet, such as a rate limit, a timeout, or an outage. Anything not known to be a refusal is retried.
 */
function refusal(error: { message: string; type?: string }): boolean {
	if (error.type !== undefined) return REFUSALS.includes(error.type);
	return /rule violation|protected branch|not a fast.?forward|force.?push|not permitted|permission/i.test(
		error.message,
	);
}

/**
 * One pass of a base's queue, the only writer of its rows. A pass reads the picks and the base from GitHub and its own
 * progress from the repository's database, and every step it takes on GitHub is recorded there first or safe to
 * repeat, so a restart resumes.
 */
export class Pass {
	readonly env: Env;
	readonly db: Db;
	readonly client: Api;
	readonly repo: Repo;
	readonly base: string;
	readonly now: number;
	readonly path: string;
	readonly name: string;
	/** Pull requests the index must read again before the queue may act on them, which its caller asks for. */
	readonly reread = new Set<number>();
	/** Whether the pass read the base's rules, and so recorded whose queue it is, before it failed. */
	rulesRead = false;
	#entries = new Map<number, Entry>();
	#nodes = new Map<number, Node>();
	#repository: string | null = null;
	#apps = new Map<string, number | null>();
	/** Why GitHub last refused a lease. */
	#refusal = "";
	/** New picks that wait for how their PR last left the queue to be told, which a later pass adds. */
	#deferred: number[] = [];
	/**
	 * Pull requests merging on their own whose index rows a webhook marked since they were read, as when a body edit
	 * may have raised the tier: none joins a candidate until the index reads it again.
	 */
	#stale = new Set<number>();
	readonly #lists: Lists;

	constructor({ env, db, client, repo, base, now }: Context) {
		this.env = env;
		this.db = db;
		this.client = client;
		this.repo = repo;
		this.base = base;
		this.now = now;
		this.path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
		this.name = `${repo.owner}/${repo.name}`;
		this.#lists = new Lists(client, this.path);
	}

	/** Runs the pass; returns when the next one is due without a poke, or null. */
	async run(): Promise<number | null> {
		const rules = await this.#rules();
		this.rulesRead = true;
		await this.db
			.prepare(
				`INSERT INTO queues (repository_id, base, gated, error, refusal, read_at, updated_at, native)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)
			ON CONFLICT (repository_id, base) DO UPDATE SET gated = ?3, error = ?4, refusal = ?5, read_at = ?6, updated_at = ?6,
				native = ?7`,
			)
			.bind(this.repo.id, this.base, rules.gated ? 1 : 0, rules.error, rules.refusal, this.now, rules.native ? 1 : 0)
			.run();
		await this.#load();
		const testing = await this.#testing();
		// Another app's queue leaves nothing here to recover unless this queue left a candidate testing, so a failed read of
		// the base would only raise an alarm over a queue that is not this one's.
		const elsewhere = rules.gated && rules.error === null && rules.refusal !== null;
		const baseSha = elsewhere && !testing ? null : await this.#ref(this.base);
		// Before anything reads the picks again, which could replace or drop what already landed.
		if (baseSha !== null && testing) await this.#recover(baseSha, testing);
		if (!rules.gated || rules.refusal !== null) {
			await this.#stop();
			await this.#cancelStale();
			return this.#tell();
		}

		if (baseSha === null) throw new Error(`${this.name} has no branch ${this.base}`);
		const { picks, ejects } = await this.#picks(rules, baseSha);
		await this.#reconcile(picks, ejects);
		await this.#admit(picks, rules);
		const again = await this.#advance(baseSha, rules);
		await this.#cancelStale();
		const settle = await this.#tell();
		await this.#prune();
		const told = this.#deferred.some((n) => (this.#entries.get(n)?.told ?? TOLD) >= TOLD);
		return again || told ? this.now : settle;
	}

	/**
	 * Finishes landing a candidate the base already holds although its record says testing, as when GitHub's answer to
	 * the fast-forward was lost, rather than abandon it as if the base had moved.
	 */
	async #recover(baseSha: string, current: Candidate): Promise<void> {
		if (current.sha === null || current.base_sha === baseSha) return;
		if (await this.#contains(baseSha, current.sha)) await this.#landed(current, JSON.parse(current.numbers));
	}

	/** The candidate this queue left testing, if any. */
	async #testing(): Promise<Candidate | null> {
		return this.db
			.prepare("SELECT * FROM queue_candidates WHERE repository_id = ? AND base = ? AND state = 'testing'")
			.bind(this.repo.id, this.base)
			.first<Candidate>();
	}

	async #load(): Promise<void> {
		const { results } = await this.db
			.prepare("SELECT * FROM queue_entries WHERE repository_id = ? AND base = ?")
			.bind(this.repo.id, this.base)
			.all<Entry>();
		this.#entries = new Map(results.map((row) => [row.number, row]));
	}

	/**
	 * What the base's rules ask. A base that does not require the gate check is not a queue's; one whose gate only
	 * another app may report is that app's; one that requires it of this App or any is served only when the App can
	 * bypass each ruleset that refuses a direct push, and the queue upholds every rule it bypasses.
	 */
	async #rules(): Promise<Rules> {
		const read = await baseRules(this.client, this.path, this.base);
		const rules = read.rules;
		const required = requiredChecks(read);
		const threads = rules.some(
			(rule) => rule.type === "pull_request" && rule.parameters?.required_review_thread_resolution === true,
		);
		// A ruleset's merge queue only: GitHub reports one classic protection sets only on each pull request, which a tap
		// reads live and refuses.
		const native = rules.some((rule) => rule.type === "merge_queue");
		const off = { gated: false, native, error: null, refusal: null, required: [], threads };
		if (!required.some((check) => check.name === GATE)) return off;
		const refuse = (error: string): Rules => ({ ...off, gated: true, error, refusal: error });
		// Another app's queue lands a base whose gate only that app may report, so a pick there is its to land: this queue
		// leaves it alone, and the tap still pins the head, which that queue reads as this one does.
		const gates = required.filter((check) => check.name === GATE);
		if (gates.every((gate) => gate.app !== null)) {
			const own = await this.env.DB.prepare("SELECT app_id FROM app WHERE id = 1").first<number>("app_id");
			if (own === null) throw new Error("the App is not registered, so whose the gate check is cannot be told");
			const apps = [...new Set(gates.map((gate) => gate.app))];
			if (!apps.includes(own)) {
				const names = apps.map((app) => `app ${app}`).join(" or ");
				return { ...off, gated: true, refusal: `${this.base} is landed by ${names}'s queue, not Kixel Quest's` };
			}
		}

		// A gate classic protection requires is still the gate, so a tap pins for it; no queue here can serve it.
		if (read.classic.enabled) {
			return refuse(`${this.base} has classic branch protection, which the App cannot bypass; use a ruleset instead`);
		}
		const unheld = rules.flatMap((rule) => {
			if (!(rule.type in UPHELD)) return [rule.type];
			if (rule.type !== "pull_request") return [];
			const params = rule.parameters ?? {};
			const methods = params.allowed_merge_methods;
			return [
				params.require_last_push_approval === true && "pull_request (require_last_push_approval)",
				Array.isArray(methods) && !methods.includes("squash") && "pull_request (allowed_merge_methods without squash)",
				Array.isArray(params.required_reviewers) &&
					params.required_reviewers.length > 0 &&
					"pull_request (required_reviewers)",
			].filter((what) => typeof what === "string");
		});
		if (unheld.length > 0) {
			return refuse(
				`${this.base} has rules the queue does not uphold although its fast-forward bypasses them: ${[...new Set(unheld)].join(", ")}`,
			);
		}
		const rulesets = new Set(rules.filter((rule) => BLOCKS_PUSH.includes(rule.type)).map((r) => r.ruleset_id));
		for (const id of rulesets) {
			const ruleset = await this.client.get<{ name: string; current_user_can_bypass?: string }>(
				`${this.path}/rulesets/${id}`,
			);
			// `exempt` skips the rules altogether, which fast-forwards as well as a bypass.
			if (ruleset.current_user_can_bypass !== "always" && ruleset.current_user_can_bypass !== "exempt") {
				return refuse(`ruleset ${ruleset.name} does not let the App bypass it, so it cannot fast-forward ${this.base}`);
			}
		}
		const others = required.filter((check) => check.name !== GATE);
		if (others.length === 0)
			return refuse(`${this.base} requires no check besides ${GATE}, so a candidate has none to pass`);
		return { gated: true, native, error: null, refusal: null, required: others, threads };
	}

	/**
	 * The picks on GitHub: each open, ready pull request into the base whose auto-merge pins its head, as `quest merge`
	 * sets it in a person's name, that the control plane recorded as its own at that head, or that the index found
	 * merges on its own at that head, by the low paths of the risk file the base holds now. A pick whose head moved,
	 * or that pins none, cannot stand.
	 */
	async #picks(rules: Rules, baseSha: string): Promise<{ picks: Map<number, Pick>; ejects: Eject[] }> {
		const nodes: Node[] = [];
		for (let after: string | null = null; ; ) {
			const data: {
				repository: {
					pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] };
				} | null;
			} = await this.client.graphql(PULLS, {
				owner: this.repo.owner,
				name: this.repo.name,
				base: this.base,
				after,
				threads: rules.threads,
			});
			if (!data.repository) throw new Error(`cannot read ${this.name}'s pull requests`);
			nodes.push(...data.repository.pullRequests.nodes);
			const page = data.repository.pullRequests.pageInfo;
			if (!page.hasNextPage) break;
			after = page.endCursor;
		}
		this.#nodes = new Map(nodes.map((node) => [node.number, node]));
		const stored = await this.env.DB.prepare("SELECT default_branch FROM repositories WHERE id = ?")
			.bind(this.repo.id)
			.first<{ default_branch: string }>();
		const defaulted = stored?.default_branch === this.base;
		const { results: own } = await this.db
			.prepare(
				`SELECT o.number, o.head, o.kind, o.created_at, EXISTS (SELECT 1 FROM prompts p WHERE p.repository_id = o.repository_id
					AND p.decision = o.number AND p.recorded_at IS NULL) AS answering
				FROM own_pulls o WHERE o.repository_id = ?`,
			)
			.bind(this.repo.id)
			.all<{ number: number; head: string; kind: string; created_at: number; answering: number }>();
		// A decision lands itself only while answers still wait on it, and only into the default branch.
		const results = own.filter(
			(o) => o.kind !== "investigation" && (o.kind !== "decision" || (defaulted && o.answering === 1)),
		);
		const owned = new Map(results.map((row) => [row.number, row]));
		// A low change lands on its own only into the default branch; a pick an older Worker made elsewhere does not stand.
		// A row an older Worker judged by a class names no low paths, and waits for the index to judge it again.
		const { results: classed } = defaulted
			? await this.db
					.prepare(
						`SELECT number, head_sha, merges, status_at, marked_at FROM pulls WHERE repository_id = ? AND base = ?
						AND json_extract(merges, '$.low') IS NOT NULL`,
					)
					.bind(this.repo.id, this.base)
					.all<{ number: number; head_sha: string; merges: string; status_at: number; marked_at: number | null }>()
			: { results: [] };
		const merging = new Map(classed.map((row) => [row.number, row]));
		// Low paths read from a risk file the base has since changed may have been narrowed: it waits for the index to
		// judge the pull request again against the new one, which it is asked to.
		let riskFile: string | null | undefined;
		const stale: number[] = [];

		const picks = new Map<number, Pick>();
		const ejects: Eject[] = [];
		for (const node of nodes) {
			if (node.isDraft) continue;
			const request = node.autoMergeRequest;
			if (request) {
				const pinned = PIN.exec(request.commitBody ?? "")?.[1] ?? null;
				if (pinned === null)
					ejects.push({ node, reason: "not_pinned", detail: "its auto-merge pins no head, as `quest merge` does" });
				else if (pinned !== node.headRefOid)
					ejects.push({
						node,
						reason: "head_moved",
						detail: `its head moved from ${pinned} to ${node.headRefOid} after it was picked`,
					});
				else
					picks.set(node.number, { node, source: "pick", by: request.enabledBy?.login ?? null, at: request.enabledAt });
				continue;
			}
			// A `--base` claim's PR and its retirement PR land only through `quest merge`, which opens the retirement PR before
			// the claim's PR lands and holds it until that has; a pick the queue made itself would skip both, as a tap would.
			if (retirement(node.headRefName, this.base, stored?.default_branch ?? null).kind !== "none") continue;
			// The control plane's own pull request is on its own branch, never a fork's, and only at the head it pushed.
			const own = owned.get(node.number);
			if (own && !this.#fork(node) && own.head === node.headRefOid) {
				picks.set(node.number, { node, source: "own", by: own.kind, at: new Date(own.created_at).toISOString() });
				continue;
			}
			const row = merging.get(node.number);
			if (!row || this.#fork(node) || row.head_sha !== node.headRefOid) continue;
			const merges = JSON.parse(row.merges) as { low: string; risk: string | null; at: string };
			if (riskFile === undefined) riskFile = (await riskEntry(this.client, this.path, baseSha))?.sha ?? null;
			if (merges.risk !== riskFile) {
				stale.push(node.number);
				continue;
			}
			picks.set(node.number, { node, source: "class", by: merges.low, at: merges.at });
			if (row.marked_at !== null && row.marked_at >= row.status_at) this.#stale.add(node.number);
		}
		for (const number of stale) this.reread.add(number);
		return { picks, ejects };
	}

	#fork(node: Node): boolean {
		return node.headRepository?.nameWithOwner.toLowerCase() !== this.name.toLowerCase();
	}

	/** Matches the entries to the picks: a pick that ended leaves, a new one joins, and a broken one is dropped. */
	async #reconcile(picks: Map<number, Pick>, ejects: Eject[]): Promise<void> {
		for (const entry of [...this.#entries.values()]) {
			if (!ACTIVE.includes(entry.state)) continue;
			const pick = picks.get(entry.number);
			if (pick && pick.node.headRefOid === entry.head && pick.at === entry.picked_at && pick.source === entry.source)
				continue;
			const eject = ejects.find((e) => e.node.number === entry.number);
			if (eject) await this.#drop(entry, eject.reason, eject.detail);
			else await this.#leave(entry);
		}
		for (const eject of ejects) {
			const entry = this.#entries.get(eject.node.number);
			// The queue moves a landed PR's head to its commit itself, and a drop already said why.
			if (
				entry?.state === "landed" ||
				(entry?.state === "dropped" && entry.picked_at === eject.node.autoMergeRequest?.enabledAt)
			)
				continue;
			if (entry && ACTIVE.includes(entry.state)) continue;
			await this.#drop(
				await this.#upsert({
					node: eject.node,
					source: "pick",
					by: eject.node.autoMergeRequest?.enabledBy?.login ?? null,
					at: eject.node.autoMergeRequest?.enabledAt ?? new Date(this.now).toISOString(),
				}),
				eject.reason,
				eject.detail,
			);
		}
		for (const pick of picks.values()) {
			const entry = this.#entries.get(pick.node.number);
			const same = entry !== undefined && entry.head === pick.node.headRefOid && entry.picked_at === pick.at;
			// A pick no person made stands until its head moves, so one dropped for its description alone resumes once the
			// description is mended.
			const mended =
				same && entry.state === "dropped" && entry.reason === "caused_by" && refused(pick.node.body) === null;
			if (entry && (ACTIVE.includes(entry.state) || (same && !mended))) continue;
			// How it last left is told first, as replacing the entry would forget it.
			if (entry && entry.told < TOLD) {
				this.#deferred.push(entry.number);
				continue;
			}
			await this.#upsert(pick, mended ? this.#resumed(entry) : []);
		}
	}

	/**
	 * The statement that starts a resumed pick's next stretch now, as a stretch of no length ending now: the one before
	 * ended at its drop, and the time it sat dropped was no time queued.
	 */
	#resumed(entry: Entry): Statement[] {
		if (entry.source === "pick") return [];
		return [
			this.db
				.prepare("INSERT INTO own_stretches (repository_id, number, from_at, to_at) VALUES (?1, ?2, ?3, ?3)")
				.bind(this.repo.id, entry.number, this.now),
		];
	}

	/** Writes a new pick as waiting, replacing how the PR last left the queue, with `also` in the same batch. */
	async #upsert(pick: Pick, also: Statement[] = []): Promise<Entry> {
		const entry: Entry = {
			number: pick.node.number,
			title: pick.node.title,
			url: pick.node.url,
			head: pick.node.headRefOid,
			source: pick.source,
			picked_by: pick.by,
			picked_at: pick.at,
			state: "waiting",
			reason: null,
			detail: "not yet read",
			candidate: null,
			commit_sha: null,
			told: 0,
			updated_at: this.now,
		};
		const write = this.db
			.prepare(
				`INSERT OR REPLACE INTO queue_entries (repository_id, base, number, title, url, head, source, picked_by,
				picked_at, state, reason, detail, candidate, commit_sha, told, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, 0, ?)`,
			)
			.bind(
				this.repo.id,
				this.base,
				entry.number,
				entry.title,
				entry.url,
				entry.head,
				entry.source,
				entry.picked_by,
				entry.picked_at,
				entry.state,
				entry.detail,
				this.now,
			);
		await this.db.batch([write, ...also]);
		this.#entries.set(entry.number, entry);
		return entry;
	}

	/**
	 * The statement that sets an entry's fields, keeping the in-memory copy in step, so related writes go in one batch.
	 * A failed batch fails the pass, and the next one reads D1 again.
	 */
	#update(entry: Entry, fields: Partial<Omit<Entry, "number">>): Statement {
		Object.assign(entry, fields, { updated_at: this.now });
		const columns = Object.keys(fields);
		return this.db
			.prepare(
				`UPDATE queue_entries SET ${columns.map((c) => `${c} = ?`).join(", ")}, updated_at = ?
			WHERE repository_id = ? AND base = ? AND number = ?`,
			)
			.bind(
				...columns.map((c) => fields[c as keyof typeof fields] ?? null),
				this.now,
				this.repo.id,
				this.base,
				entry.number,
			);
	}

	async #set(entry: Entry, fields: Partial<Omit<Entry, "number">>): Promise<void> {
		await this.#update(entry, fields).run();
	}

	/** A pick ended on its own, as when a person disarmed it or the PR closed: it leaves without a word. */
	async #leave(entry: Entry): Promise<void> {
		await this.db.batch([
			...this.#stretch(entry),
			this.db
				.prepare("DELETE FROM queue_entries WHERE repository_id = ? AND base = ? AND number = ?")
				.bind(this.repo.id, this.base, entry.number),
		]);
		this.#entries.delete(entry.number);
	}

	/**
	 * The statement that keeps how long a pick no person made sat in the queue, as it leaves: the entry of the control
	 * plane's own pull request, or of one merging on its own, which a leave deletes and a prune forgets, is the only
	 * record of it, unlike a person's pick, which GitHub's events keep. Its pick stands until its row says otherwise,
	 * so one that left and joins again, as when its base stopped being served, kept waiting meanwhile, as a person's
	 * auto-merge does through a stop: a later stretch starts where the one before ended.
	 */
	#stretch(entry: Entry): Statement[] {
		if (entry.source === "pick" || !ACTIVE.includes(entry.state)) return [];
		return [
			this.db
				.prepare(
					`INSERT INTO own_stretches (repository_id, number, from_at, to_at)
				SELECT ?1, ?2, max(?3, coalesce(max(to_at), 0)), ?4 FROM own_stretches WHERE repository_id = ?1 AND number = ?2`,
				)
				.bind(this.repo.id, entry.number, Date.parse(entry.picked_at), this.now),
		];
	}

	/** Drops an entry for `reason`; telling GitHub follows from the record, so a restart finishes it. */
	async #drop(entry: Entry, reason: string, detail: string): Promise<void> {
		await this.db.batch(await this.#dropping(entry, reason, detail));
	}

	/**
	 * The statements that drop an entry, keeping the drop beyond the entry's next state, which replaces its reason. The
	 * workflow series derive its pull request's facts again, which the drop's trigger marks.
	 */
	async #dropping(entry: Entry, reason: string, detail: string): Promise<Statement[]> {
		return [
			...this.#stretch(entry),
			this.db
				.prepare("INSERT INTO queue_drops (repository_id, base, number, head, reason, at) VALUES (?, ?, ?, ?, ?, ?)")
				.bind(this.repo.id, this.base, entry.number, entry.head, reason, this.now),
			this.#update(entry, { state: "dropped", reason, detail, told: 0 }),
		];
	}

	/**
	 * A pick's status as Quest reads it, whose signals hold its head from landing: an online reviewer's unanswered
	 * finding on it, or a maintainer decision posted since it was committed. Null when its head moved, which the next
	 * pass reconciles.
	 */
	async #held(entry: Entry): Promise<Status | null> {
		const status = await pullRequestStatus(
			{ owner: this.repo.owner, repo: this.repo.name, number: entry.number },
			deps(this.client),
		);
		return status.head === entry.head ? status : null;
	}

	/**
	 * Whether a person's pick lost its review to a writer's run posted since, as one that found what the review the pick
	 * saw did not, or to a failing `quest review` status: a posted review that counts for no head. A pick with no posted
	 * run at all lands as it always has. Throws while the `quest review` status read fails, so the pick waits.
	 */
	async #unreviewed(entry: Entry, status: Status): Promise<boolean> {
		const review = await rounds.counted(
			this.db,
			rounds.onGitHub(new GitHubReader(deps(this.client)), this.repo),
			this.repo,
			{ number: entry.number, base: this.base },
			status,
		);
		// A carried pass whose status read failed may hide a failing status it would yield to, so the pick waits, as `#held`
		// already fails the pass on a failed read. A failed walk of the head's merges leaves the run counting by its diff
		// alone, as quest's land gate counts it, so a merge GitHub never serves whole stalls no queue.
		if (review.unread?.read === "status")
			throw new Error(`#${entry.number}'s review cannot be read whole: ${review.unread.why}`);
		return review.source === "post" && review.status.reviewRecord === null;
	}

	/**
	 * Why a pick merging on its own no longer may, as GitHub has it now rather than as the index last read it, or null
	 * when it still may: its base and head, and `status` read just before with the review that counts for it. The
	 * index judges its files against the low paths.
	 */
	async #unmerging(entry: Entry, status: Status): Promise<string | null> {
		const pull = await this.client.get<{ base: { ref: string }; head: { sha: string } }>(
			`${this.path}/pulls/${entry.number}`,
		);
		if (pull.base.ref !== this.base) return `its base is now ${pull.base.ref}`;
		if (pull.head.sha !== entry.head) return "its head moved";
		const review = await rounds.counted(
			this.db,
			rounds.onGitHub(new GitHubReader(deps(this.client)), this.repo),
			this.repo,
			{ number: entry.number, base: this.base },
			status,
		);
		const why = unmergeable(review);
		if (why !== null) return why;
		// Only a run on this very head, or one it carries across clean merges of the base that names the base's risk file,
		// binds its tier to that file, as the index judged it.
		return review.bound ? null : "its review record names an earlier head";
	}

	/** Drops a pick whose head a signal holds, in the words Quest's queue uses. */
	#signaled(entry: Entry, signals: Signal[]): Promise<Statement[]> {
		const found = signals.map((s) => `${s.kind} by ${s.author}: ${s.text} (${s.url})`).join("; ");
		return this.#dropping(
			entry,
			"unanswered_signal",
			`its head is held by ${found}; push a fix, or answer each by a thread reply or a comment linking its review or decision, then pick it again`,
		);
	}

	/**
	 * Decides whether each pick may join a candidate, as the base's rules would before a merge that the queue's
	 * fast-forward bypasses: no hold, no requested changes or missing approval, no unresolved threads where they must be
	 * resolved, its head passing the release check where the base requires it, and no signal holding it, as Quest's own
	 * queue requires. Other required checks run only on the candidate: pull requests run none, as agents check their heads
	 * locally. One that can never land is dropped; the rest wait.
	 */
	async #admit(picks: Map<number, Pick>, rules: Rules): Promise<void> {
		for (const entry of [...this.#entries.values()]) {
			if (!ACTIVE.includes(entry.state)) continue;
			const pick = picks.get(entry.number);
			if (!pick) continue;
			const { node } = pick;
			const unresolved = node.reviewThreads?.nodes.filter((thread) => !thread.isResolved).length ?? 0;
			const caused = refused(node.body);
			let wait: string | null = null;
			if (node.labels.nodes.some((label) => isHoldLabel(label.name))) wait = "a session holds it";
			// Settled by /quest-back rewriting the line, so it waits rather than drops.
			else if (afkUnsure(node.body) > 0)
				wait = "an `AFK (unsure)` decision in `## Decisions`, which /quest-back settles";
			else if (node.reviewDecision === "CHANGES_REQUESTED") {
				await this.#drop(entry, "changes_requested", "a reviewer requested changes");
				continue;
			} else if (caused !== null) {
				// Before a candidate is built. The drop disarms a person's pick, so a mended description needs a fresh pick, not
				// a push; a pick no person made resumes once its description is mended.
				await this.#drop(entry, "caused_by", caused);
				continue;
			} else if (rules.threads && (unresolved > 0 || node.reviewThreads?.pageInfo.hasNextPage)) {
				const detail =
					unresolved > 0
						? `it has ${unresolved} unresolved review threads, which ${this.base} requires resolved`
						: "it has more than 100 review threads, more than the queue reads";
				await this.#drop(entry, "unresolved_conversations", detail);
				continue;
			} else if (node.reviewDecision === "REVIEW_REQUIRED" && entry.source !== "own")
				// The control plane's own pull requests land with no review, as the maintainer decided for each kind.
				wait = `an approving review, which ${this.base} requires`;
			if (entry.state === "testing") {
				// Nothing held it when it joined; a hold or a lost approval ends its candidate.
				if (wait !== null) await this.#set(entry, { state: "waiting", detail: wait });
				continue;
			}
			// One that may no longer merge on its own joins nothing until the index says; in a candidate, it holds the landing.
			if (wait === null && this.#stale.has(entry.number)) wait = "the index to read it again since it changed";
			if (wait === null) {
				const checks = await this.#checks(entry.head, headRequired(rules));
				if (checks.failing.length > 0) {
					await this.#drop(entry, "failed_checks", `required checks failed on its head: ${checks.failing.join(", ")}`);
					continue;
				}
				if (checks.pending.length > 0) wait = `its required checks: ${checks.pending.join(", ")}`;
			}
			if (wait === null) {
				if (entry.state === "queued") continue;
				// Read once it would join, and again before it lands, as a signal can arrive at any time.
				const status = await this.#held(entry);
				if (status === null) continue;
				if (status.signals.length > 0) await this.db.batch(await this.#signaled(entry, status.signals));
				else await this.#set(entry, { state: "queued", detail: null });
			} else if (entry.state !== "waiting" || entry.detail !== wait)
				await this.#set(entry, { state: "waiting", detail: wait });
		}
	}

	/** The queue's order: by when each was picked, then by number. */
	#ordered(state: Entry["state"]): Entry[] {
		return [...this.#entries.values()]
			.filter((entry) => entry.state === state)
			.sort((a, b) => a.picked_at.localeCompare(b.picked_at) || a.number - b.number);
	}

	/**
	 * Moves the candidate under test along, or builds the next: it lands when its checks pass on the base it was built
	 * on, splits or drops when one fails, and is built again when a pick left it or the base moved. True when another
	 * pass has work at once.
	 */
	async #advance(baseSha: string, rules: Rules): Promise<boolean> {
		const current = await this.db
			.prepare(
				"SELECT * FROM queue_candidates WHERE repository_id = ? AND base = ? AND state IN ('building', 'testing')",
			)
			.bind(this.repo.id, this.base)
			.first<Candidate>();
		if (current) {
			const numbers = JSON.parse(current.numbers) as number[];
			const intact = numbers.every((n) => {
				const entry = this.#entries.get(n);
				return entry?.state === "testing" && entry.candidate === current.n;
			});
			if (!intact || current.base_sha !== baseSha || current.sha === null) {
				// A pick left or the base moved: the rest are tested again on the base as it is now.
				await this.#abandon(current, numbers);
				return true;
			}
			if (current.state === "building") {
				// A restart between making the candidate and recording its push: push it, unless that already happened.
				if ((await this.#ref(candidateBranch(this.base))) !== current.sha)
					await this.#setBranch(candidateBranch(this.base), current.sha);
				await this.#candidate(current.n, { state: "testing" }).run();
			}
			let checks = await this.#checks(current.sha, rules.required);
			// Reported when the candidate was pushed, unless that report was lost; read again, so a run from another
			// source, or a rule naming another app, still holds it as the rule says.
			if (checks.pending.includes(RELEASE) && (await this.#unreported(current.sha))) {
				await this.#release(current.sha, rules);
				checks = await this.#checks(current.sha, rules.required);
			}
			await this.#candidate(current.n, { checks: JSON.stringify(checks) }).run();
			if (checks.failing.length > 0) {
				await this.#fail(current, numbers, checks);
				return true;
			}
			if (checks.pending.length > 0) return false;
			return this.#land(current, numbers, baseSha, rules);
		}
		return this.#build(baseSha, rules);
	}

	/** Whether the base at `baseSha` already holds `sha`, without asking GitHub unless the base moved past it. */
	async #contains(baseSha: string, sha: string): Promise<boolean> {
		if (baseSha === sha) return true;
		const compare = await this.client.get<{ status: string }>(`${this.path}/compare/${sha}...${baseSha}`);
		return compare.status === "ahead";
	}

	/**
	 * Gives up on a candidate whose test no longer counts, putting its remaining picks back in line in the same write;
	 * its runs are cancelled after.
	 */
	async #abandon(candidate: Candidate, numbers: number[]): Promise<void> {
		await this.db.batch([this.#candidate(candidate.n, { state: "abandoned" }), ...this.#requeue(numbers, candidate.n)]);
	}

	/**
	 * Cancels the unfinished Actions runs of each failed or abandoned candidate, freeing their runners. Each is marked
	 * once its runs are cancelled, so one GitHub refused is tried again on the next pass.
	 */
	async #cancelStale(): Promise<void> {
		const { results } = await this.db
			.prepare(
				`SELECT n, sha FROM queue_candidates WHERE repository_id = ? AND base = ? AND state IN ('failed', 'abandoned')
			AND sha IS NOT NULL AND cancelled = 0`,
			)
			.bind(this.repo.id, this.base)
			.all<{ n: number; sha: string }>();
		for (const row of results) {
			const runs = await this.client.all<{ id: number; status: string }>(
				`${this.path}/actions/runs?head_sha=${row.sha}&per_page=100`,
				"workflow_runs",
			);
			// A run that finished since it was listed answers 409.
			for (const run of runs.items.filter((r) => r.status !== "completed"))
				await this.client.send("POST", `${this.path}/actions/runs/${run.id}/cancel`, undefined, [409]);
			await this.#candidate(row.n, { cancelled: 1 }).run();
		}
	}

	/** The writes that put a candidate's remaining picks back in line for the next one. */
	#requeue(numbers: number[], n: number): Statement[] {
		return numbers.flatMap((number) => {
			const entry = this.#entries.get(number);
			return entry?.state === "testing" && entry.candidate === n
				? [this.#update(entry, { state: "queued", candidate: null, commit_sha: null })]
				: [];
		});
	}

	/** The statement that sets a candidate's fields. */
	#candidate(n: number, fields: Partial<Omit<Candidate, "n">>): Statement {
		const columns = Object.keys(fields);
		return this.db
			.prepare(
				`UPDATE queue_candidates SET ${columns.map((c) => `${c} = ?`).join(", ")}, updated_at = ?
			WHERE repository_id = ? AND base = ? AND n = ?`,
			)
			.bind(...columns.map((c) => fields[c as keyof typeof fields] ?? null), this.now, this.repo.id, this.base, n);
	}

	/**
	 * A candidate failed: a lone pick is dropped naming the failing checks, and a larger one is split in two halves, in
	 * one write with the candidate's own; its runs are cancelled after.
	 */
	async #fail(candidate: Candidate, numbers: number[], checks: Checks): Promise<void> {
		const failed = this.#candidate(candidate.n, { state: "failed" });
		const [only] = numbers;
		const entry = only === undefined ? undefined : this.#entries.get(only);
		if (numbers.length === 1 && entry) {
			await this.db.batch([
				failed,
				...(await this.#dropping(
					entry,
					"failed_checks",
					`required checks failed on ${this.base} at ${short(candidate.base_sha)} with it, in ${short(candidate.sha)}: ${checks.failing.join(", ")}`,
				)),
			]);
			return;
		}
		const half = Math.ceil(numbers.length / 2);
		const next = await this.#nextN();
		const insert = this.db.prepare(
			`INSERT INTO queue_candidates (repository_id, base, n, numbers, state, updated_at)
			VALUES (?, ?, ?, ?, 'pending', ?)`,
		);
		await this.db.batch([
			failed,
			...this.#requeue(numbers, candidate.n),
			insert.bind(this.repo.id, this.base, next, JSON.stringify(numbers.slice(0, half)), this.now),
			insert.bind(this.repo.id, this.base, next + 1, JSON.stringify(numbers.slice(half)), this.now),
		]);
	}

	async #nextN(): Promise<number> {
		const row = await this.db
			.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM queue_candidates WHERE repository_id = ? AND base = ?")
			.bind(this.repo.id, this.base)
			.first<{ n: number }>();
		return row?.n ?? 1;
	}

	/**
	 * Fast-forwards the base to the tested candidate, the only push to it, and only from the base it was built on, so a
	 * base that moved or was rewound since is never overwritten. Each pick's head is read again first, as its release
	 * check, which may fail while its candidate is tested, and its signals, which can arrive then: a pick
	 * that no longer passes is dropped or waits, and the rest are tested again without it. Telling each PR follows from
	 * the record.
	 */
	async #land(candidate: Candidate, numbers: number[], baseSha: string, rules: Rules): Promise<boolean> {
		const out: Statement[] = [];
		const unmerging: number[] = [];
		for (const number of numbers) {
			const entry = this.#entries.get(number) as Entry;
			const checks = await this.#checks(entry.head, headRequired(rules));
			if (checks.failing.length > 0) {
				const detail = `required checks failed on its head: ${checks.failing.join(", ")}`;
				out.push(...(await this.#dropping(entry, "failed_checks", detail)));
				continue;
			}
			if (checks.pending.length > 0) {
				const detail = `its required checks: ${checks.pending.join(", ")}`;
				out.push(this.#update(entry, { state: "waiting", candidate: null, commit_sha: null, detail }));
				continue;
			}
			const status = await this.#held(entry);
			// A push since this pass read the picks: the next one takes the PR out and builds again.
			if (status === null) return true;
			if (status.signals.length > 0) out.push(...(await this.#signaled(entry, status.signals)));
			else if (entry.source === "class" && (await this.#unmerging(entry, status)) !== null) unmerging.push(number);
			else if (entry.source === "pick" && (await this.#unreviewed(entry, status)))
				out.push(
					...(await this.#dropping(entry, "unreviewed", "a writer's review since the pick no longer passes its head")),
				);
		}
		if (out.length > 0) {
			await this.db.batch([
				this.#candidate(candidate.n, { state: "abandoned" }),
				...out,
				...this.#requeue(numbers, candidate.n),
			]);
			return true;
		}
		// One that GitHub says may no longer merge on its own holds the landing, without a word, until the index reads it
		// again, which it is asked to, and either clears its low paths or lets it land; its read pokes this queue again.
		if (unmerging.length > 0) {
			for (const number of unmerging) this.reread.add(number);
			return false;
		}
		// Last before the push, as a webhook marking one can arrive at any time.
		if (!(await this.#merging(numbers))) return false;
		const sha = candidate.sha as string;
		const lease = await this.#lease(this.base, baseSha, sha, false);
		// The base moved since this pass read it: the next pass tests the rest again on it.
		if (lease === "raced") return true;
		if (lease === "refused") throw new Error(`GitHub refused to fast-forward ${this.base} to ${sha}: ${this.#refusal}`);
		await this.#landed(candidate, numbers);
		return true;
	}

	/**
	 * Whether each of `numbers` that merges on its own still does as the index has it now: its row is at the entry's
	 * head under the entry's low paths, and no webhook marked it since its read.
	 */
	async #merging(numbers: number[]): Promise<boolean> {
		for (const number of numbers) {
			const entry = this.#entries.get(number);
			if (entry?.source !== "class") continue;
			const defaulted = await this.env.DB.prepare("SELECT 1 FROM repositories WHERE id = ? AND default_branch = ?")
				.bind(this.repo.id, this.base)
				.first();
			const row =
				defaulted &&
				(await this.db
					.prepare(
						`SELECT 1 FROM pulls WHERE repository_id = ?1 AND number = ?2 AND head_sha = ?3 AND base = ?4
						AND json_extract(merges, '$.low') = ?5 AND (marked_at IS NULL OR marked_at < status_at)`,
					)
					.bind(this.repo.id, number, entry.head, this.base, entry.picked_by)
					.first());
			if (!row) return false;
		}
		return true;
	}

	/** Records a candidate and the picks it tested as landed, in one write. */
	async #landed(candidate: Candidate, numbers: number[]): Promise<void> {
		await this.db.batch([
			this.#candidate(candidate.n, { state: "landed" }),
			...numbers.flatMap((number) => {
				const entry = this.#entries.get(number);
				return entry?.state === "testing" && entry.candidate === candidate.n
					? [...this.#stretch(entry), this.#update(entry, { state: "landed", told: 0 })]
					: [];
			}),
		]);
	}

	/**
	 * Builds the next candidate: the first pending half of a failed one, else every queued pick. Each head is merged
	 * onto the candidate so far on a scratch branch and squashed into one commit on it, in order; a head that conflicts
	 * beyond quest link lists is dropped. Only the finished candidate is pushed to the branch the repository's CI builds.
	 */
	async #build(baseSha: string, rules: Rules): Promise<boolean> {
		const queued = this.#ordered("queued");
		const position = new Map(queued.map((entry, i) => [entry.number, i]));
		const { results } = await this.db
			.prepare("SELECT * FROM queue_candidates WHERE repository_id = ? AND base = ? AND state = 'pending'")
			.bind(this.repo.id, this.base)
			.all<Candidate>();
		// Halves go in the order of their first pick still queued, so a split never reorders the line.
		const first = (c: Candidate) =>
			Math.min(...(JSON.parse(c.numbers) as number[]).map((n) => position.get(n) ?? Number.POSITIVE_INFINITY));
		const pending = results.sort((a, b) => first(a) - first(b));
		for (const half of pending) {
			// In the line's order now, which a pick made again since the split changed.
			const members = (JSON.parse(half.numbers) as number[])
				.filter((n) => position.has(n))
				.sort((a, b) => (position.get(a) as number) - (position.get(b) as number));
			if (members.length > 0) return this.#make(half.n, members, baseSha, rules);
			await this.#candidate(half.n, { state: "abandoned" }).run();
		}
		if (queued.length === 0) {
			await this.#clear();
			return false;
		}
		const n = await this.#nextN();
		await this.db
			.prepare(
				`INSERT INTO queue_candidates (repository_id, base, n, numbers, state, updated_at) VALUES (?, ?, ?, ?, 'pending', ?)`,
			)
			.bind(this.repo.id, this.base, n, JSON.stringify(queued.map((entry) => entry.number)), this.now)
			.run();
		return this.#make(
			n,
			queued.map((entry) => entry.number),
			baseSha,
			rules,
		);
	}

	async #make(n: number, numbers: number[], baseSha: string, rules: Rules): Promise<boolean> {
		const scratch = scratchBranch(this.base);
		await this.#setBranch(scratch, baseSha);
		let tip = baseSha;
		const made: { entry: Entry; commit: string }[] = [];
		for (const number of numbers) {
			const entry = this.#entries.get(number);
			if (!entry) continue;
			const joined = await this.#join(scratch, tip, entry);
			if (typeof joined === "string") {
				const ahead = made.map((m) => `#${m.entry.number}`);
				const detail =
					joined === "merge_refused"
						? `its head is already on ${this.base}`
						: `it conflicts with ${this.base} at ${short(baseSha)}${ahead.length > 0 ? ` with ${ahead.join(", ")} ahead of it` : ""}`;
				await this.#drop(entry, joined, detail);
				continue;
			}
			const node = this.#nodes.get(number);
			const author = node?.author?.databaseId
				? {
						name: node.author.login,
						email: `${node.author.databaseId}+${node.author.login}@users.noreply.github.com`,
					}
				: undefined;
			const squash = await this.client.post<{ sha: string }>(`${this.path}/git/commits`, {
				message: unskipped(`${entry.title} (#${number})${joined.notes.map((note) => `\n\n${note}`).join("")}`),
				tree: joined.tree,
				parents: [tip],
				...(author ? { author } : {}),
			});
			await this.#setBranch(scratch, squash.sha);
			tip = squash.sha;
			made.push({ entry, commit: squash.sha });
		}
		if (made.length === 0) {
			await this.#candidate(n, { state: "abandoned" }).run();
			return true;
		}
		// Recorded with its picks before the push, so a restart pushes this commit rather than build and test another.
		await this.db.batch([
			this.#candidate(n, {
				state: "building",
				numbers: JSON.stringify(made.map((m) => m.entry.number)),
				base_sha: baseSha,
				sha: tip,
			}),
			...made.map(({ entry, commit }) =>
				this.#update(entry, { state: "testing", candidate: n, commit_sha: commit, detail: null }),
			),
		]);
		await this.#setBranch(candidateBranch(this.base), tip);
		await this.#release(tip, rules);
		await this.#candidate(n, { state: "testing" }).run();
		return false;
	}

	/**
	 * Whether no source reported the release check on `sha`, so it waits only on the queue's report: one another source
	 * holds pending is left to it, rather than answered with a report each pass, whose webhook pokes the next.
	 */
	async #unreported(sha: string): Promise<boolean> {
		const { items } = await this.client.all<{ name: string }>(
			`${this.path}/commits/${sha}/check-runs?check_name=${encodeURIComponent(RELEASE)}&per_page=100`,
			"check_runs",
		);
		if (items.some((run) => run.name === RELEASE)) return false;
		const statuses = await this.client.all<{ context: string }>(
			`${this.path}/commits/${sha}/status?per_page=100`,
			"statuses",
		);
		return !statuses.items.some((status) => status.context === RELEASE);
	}

	/**
	 * Passes the release check on candidate `sha` when the base requires it: it holds only a release pull request's own
	 * head, so a candidate passes at once.
	 */
	async #release(sha: string, rules: Rules): Promise<void> {
		if (!rules.required.some((check) => check.name === RELEASE)) return;
		await this.client.post(`${this.path}/check-runs`, {
			name: RELEASE,
			head_sha: sha,
			status: "completed",
			conclusion: "success",
			output: { title: "A queue candidate", summary: "Only a release pull request's own head is held." },
		});
	}

	/**
	 * Merges a pick's head onto the candidate at `tip` on the scratch branch. GitHub's merge runs no merge driver, so a
	 * conflict only in quest documents' link lists is merged here as Quest's driver would, and links to quests the
	 * candidate finished are dropped as `quest land` drops them. Returns the merged tree with a note on each such edit,
	 * or why the head cannot join.
	 */
	async #join(
		scratch: string,
		tip: string,
		entry: Entry,
	): Promise<{ tree: string; notes: string[] } | "merge_refused" | "merge_conflict"> {
		const merges = `${this.path}/merges`;
		const message = `Kixel Quest: test #${entry.number}`;
		let merge = await this.client.send(
			"POST",
			merges,
			{ base: scratch, head: entry.head, commit_message: message },
			[409, 204],
		);
		if (merge.status === 204) return "merge_refused";
		const comparison = await this.#lists.compare(entry.head, tip);
		let sides = { ours: tip, theirs: entry.head };
		const notes: string[] = [];
		if (merge.status === 409) {
			const resolution = await this.#lists.resolve(comparison, tip, entry.head);
			if (resolution === null) return "merge_conflict";
			await this.#setBranch(scratch, resolution.ours);
			merge = await this.client.send(
				"POST",
				merges,
				{ base: scratch, head: resolution.theirs, commit_message: message },
				[409],
			);
			if (merge.status === 409) {
				// Something besides the link lists conflicts.
				await this.#setBranch(scratch, tip);
				return "merge_conflict";
			}
			sides = resolution;
			notes.push(`Merged the link lists in ${resolution.paths.join(", ")} with ${this.base}.`);
		}
		const merged = await merge.json<{ commit: { tree: { sha: string } }; parents: { sha: string }[] }>();
		// Only the queue writes the scratch branch; a commit someone else put there would ride into the candidate.
		if (merged.parents[0]?.sha !== sides.ours || merged.parents[1]?.sha !== sides.theirs)
			throw new Error(
				`the merge of #${entry.number} did not join ${short(sides.ours)} and ${short(sides.theirs)}; building again`,
			);
		const pruned = await this.#lists.prune(comparison, tip, entry.head, merged.commit.tree.sha);
		if (pruned !== null) notes.push(`Dropped links to finished quests and milestones from ${pruned.paths.join(", ")}.`);
		return { tree: pruned?.tree ?? merged.commit.tree.sha, notes };
	}

	/**
	 * Tells GitHub how each pick left: a drop disarms the pick and comments with Quest's marker, which `quest status`
	 * reads, and a landing comments with its commit, then points the PR's head branch at that commit, now on the base,
	 * so GitHub marks it merged. A fork's branch is not the App's to move, and GitHub can fail to mark it, so such a PR
	 * is closed instead. Returns when a PR GitHub has not yet marked merged is due another look.
	 */
	async #tell(): Promise<number | null> {
		let wake: number | null = null;
		for (const entry of this.#entries.values()) {
			if (entry.state === "dropped" && entry.told < TOLD) {
				const node = this.#nodes.get(entry.number);
				if (entry.source === "pick" && node?.autoMergeRequest?.enabledAt === entry.picked_at)
					await this.client.graphql(
						"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
						{ id: node.id },
					);
				await this.#comment(
					entry.number,
					`Kixel Quest removed this pull request from the ${this.base} queue at ${entry.head}: ${entry.detail}.\n\n<!-- quest land: ${entry.reason} -->`,
				);
				await this.#set(entry, { told: TOLD });
			}
			if (entry.state !== "landed" || entry.told >= TOLD) continue;
			const commit = entry.commit_sha as string;
			if (entry.told < COMMENTED) {
				const url = `https://github.com/${this.name}/commit/${commit}`;
				await this.#comment(entry.number, landedComment(this.base, commit, entry.head, url));
				await this.#set(entry, { told: COMMENTED });
			}
			const pull = await this.client.get<{
				state: string;
				merged: boolean;
				head: { ref: string; sha: string; repo: { full_name: string } | null };
			}>(`${this.path}/pulls/${entry.number}`);
			// A head at either of these holds nothing that did not land.
			const landed = [entry.head, commit];
			if (entry.told === CLOSING) {
				// The close was sent before a restart or a failed request: finish it, or undo it for a push that beat it.
				if (pull.state === "open") {
					if (landed.includes(pull.head.sha)) await this.#close(entry.number, landed);
				} else if (!pull.merged && !landed.includes(pull.head.sha))
					await this.client.send("PATCH", `${this.path}/pulls/${entry.number}`, { state: "open" });
				await this.#set(entry, { told: TOLD });
				continue;
			}
			if (pull.state !== "open") {
				await this.#set(entry, { told: TOLD });
				continue;
			}
			if (entry.told < MOVED) {
				if (pull.head.sha !== entry.head && pull.head.sha !== commit) {
					// Pushed to since its pick landed: the newer work stays open, and the comment says what landed.
					await this.#set(entry, { told: TOLD });
					continue;
				}
				if (pull.head.repo?.full_name.toLowerCase() === this.name.toLowerCase()) {
					// At `commit` already when a restart came between the move and its record.
					const lease = pull.head.sha === commit ? "moved" : await this.#lease(pull.head.ref, entry.head, commit);
					if (lease === "raced") {
						// Pushed to since the read above: the same as before it, the newer work stays open.
						await this.#set(entry, { told: TOLD });
						continue;
					}
					if (lease === "moved") {
						await this.#set(entry, { told: MOVED });
						const due = this.now + SETTLE;
						wake = wake === null ? due : Math.min(wake, due);
						continue;
					}
					// GitHub refused to move it, as for a rule the App does not bypass: it is closed, as a fork's is.
				}
			} else if (this.now - entry.updated_at < SETTLE) {
				const due = entry.updated_at + SETTLE;
				wake = wake === null ? due : Math.min(wake, due);
				continue;
			} else if (pull.head.sha !== commit) {
				// GitHub did not mark it merged, and its head moved off the landed commit since: that work stays open.
				await this.#set(entry, { told: TOLD });
				continue;
			}
			await this.#set(entry, { told: CLOSING });
			await this.#close(entry.number, landed);
			await this.#set(entry, { told: TOLD });
		}
		return wake;
	}

	/**
	 * Closes a landed PR. GitHub's close takes no expected head, so a push that beat it is found after, at a head other
	 * than `landed`, and the PR is opened again.
	 */
	async #close(number: number, landed: string[]): Promise<void> {
		await this.client.send("PATCH", `${this.path}/pulls/${number}`, { state: "closed" });
		const after = await this.client.get<{ head: { sha: string } }>(`${this.path}/pulls/${number}`);
		if (!landed.includes(after.head.sha))
			await this.client.send("PATCH", `${this.path}/pulls/${number}`, { state: "open" });
	}

	/**
	 * Points `branch` at `after` only while it still points at `before`, through GraphQL's `updateRefs`, which REST's
	 * ref update has no way to ask: `raced` when the branch holds something else, such as a push since it was read, and
	 * `refused` when GitHub rejected the update itself and left it at `before`. Any other failure, a failed request or a
	 * GraphQL error not known to be a refusal, such as a rate limit, a timeout, or an outage, is thrown, to retry.
	 */
	async #lease(branch: string, before: string, after: string, force = true): Promise<"moved" | "raced" | "refused"> {
		const repositoryId = await this.#repositoryNode();
		try {
			await this.client.graphql(
				`mutation QueueMoveHead($repositoryId: ID!, $updates: [RefUpdate!]!) {
					updateRefs(input: { repositoryId: $repositoryId, refUpdates: $updates }) { clientMutationId }
				}`,
				{
					repositoryId,
					updates: [{ name: `refs/heads/${branch}`, beforeOid: before, afterOid: after, force }],
				},
			);
			return "moved";
		} catch (err) {
			// GitHub refuses a branch that moved, and an answer lost after the move took leaves it at `after`.
			const now = await this.#ref(branch);
			if (now === after) return "moved";
			if (now !== before) return "raced";
			if (!(err instanceof GitHubGraphQLError) || err.errors.length === 0 || !err.errors.every(refusal)) throw err;
			this.#refusal = err.message;
			return "refused";
		}
	}

	/** The repository's GraphQL node ID. */
	async #repositoryNode(): Promise<string> {
		if (this.#repository === null) {
			const data = await this.client.graphql<{ repository: { id: string } | null }>(
				"query QueueRepository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }",
				{ owner: this.repo.owner, name: this.repo.name },
			);
			if (!data.repository) throw new Error(`cannot read ${this.name}`);
			this.#repository = data.repository.id;
		}
		return this.#repository;
	}

	async #comment(number: number, body: string): Promise<void> {
		await this.client.post(`${this.path}/issues/${number}/comments`, { body });
	}

	/** The base stopped being served: its candidate is abandoned and its picks leave, as GitHub keeps them. */
	async #stop(): Promise<void> {
		await this.db.batch([
			...[...this.#entries.values()].flatMap((entry) => this.#stretch(entry)),
			this.db
				.prepare(
					`UPDATE queue_candidates SET state = 'abandoned', updated_at = ?
				WHERE repository_id = ? AND base = ? AND state IN ('pending', 'building', 'testing')`,
				)
				.bind(this.now, this.repo.id, this.base),
			this.db
				.prepare(
					`DELETE FROM queue_entries WHERE repository_id = ? AND base = ? AND state IN ('waiting', 'queued', 'testing')`,
				)
				.bind(this.repo.id, this.base),
		]);
		await this.#clear();
	}

	/**
	 * Deletes the staging branches once nothing is under test, only as this queue left them: the candidate branch at a
	 * commit it recorded as a candidate, since `quest-queue/` is shared with Quest's own queue, and the scratch branch,
	 * under the `quest-merge/` prefix only this queue writes, once it has built any candidate. A base it never served
	 * costs no request.
	 */
	async #clear(): Promise<void> {
		const { results } = await this.db
			.prepare("SELECT sha FROM queue_candidates WHERE repository_id = ? AND base = ?")
			.bind(this.repo.id, this.base)
			.all<{ sha: string | null }>();
		if (results.length === 0) return;
		const ours = new Set(results.map((row) => row.sha));
		const candidate = await this.#ref(candidateBranch(this.base));
		if (candidate !== null && ours.has(candidate)) await this.#delete(candidateBranch(this.base));
		if ((await this.#ref(scratchBranch(this.base))) !== null) await this.#delete(scratchBranch(this.base));
	}

	async #delete(branch: string): Promise<void> {
		await this.client.send("DELETE", `${this.path}/git/refs/heads/${this.#segments(branch)}`, undefined, [422]);
	}

	/** Forgets landed and dropped entries and finished candidates once they are old news. */
	async #prune(): Promise<void> {
		const before = this.now - RETENTION;
		await this.db.batch([
			this.db
				.prepare(
					`DELETE FROM queue_entries WHERE repository_id = ? AND base = ? AND state IN ('landed', 'dropped')
				AND told = ${TOLD} AND updated_at < ?`,
				)
				.bind(this.repo.id, this.base, before),
			this.db
				.prepare(
					`DELETE FROM queue_candidates WHERE repository_id = ? AND base = ? AND state IN ('landed', 'failed', 'abandoned')
				AND updated_at < ?`,
				)
				.bind(this.repo.id, this.base, before),
		]);
	}

	/**
	 * Where each required check stands on a commit, as GitHub's rule decides it. Every source of the name counts and all
	 * must pass: each app's latest check run of that name, so a rerun replaces a failure, and the context's latest
	 * commit status; a run passes as success, neutral, or skipped, and a status only as success. When the rule names an
	 * app, only that app may report the name: a run or a latest status from any other source, or from none, holds the
	 * check pending, as GitHub blocks the merge then. A check nothing has reported is pending.
	 */
	async #checks(sha: string, required: Required[]): Promise<Checks> {
		if (required.length === 0) return { passed: [], failing: [], pending: [] };
		const commit = `${this.path}/commits/${sha}`;
		const runs = (
			await this.client.all<{
				id: number;
				name: string;
				status: string;
				conclusion: string | null;
				app: { id: number } | null;
			}>(`${commit}/check-runs?per_page=100`, "check_runs")
		).items;
		const statuses = (
			await this.client.all<{ context: string; state: string }>(`${commit}/status?per_page=100`, "statuses")
		).items;
		// A rule that names an app counts a status only from that app, which only the full list of statuses says, so
		// such a check's state and source are read from the same record there.
		const pinned = required.some((need) => need.app !== null && statuses.some((s) => s.context === need.name));
		const sources = pinned ? await this.#statusApps(commit) : new Map<string, { state: string; app: number | null }>();
		const checks: Checks = { passed: [], failing: [], pending: [] };
		for (const need of required) {
			const outcomes: ("passed" | "failing" | "pending")[] = [];
			// Reported by a source the rule does not name.
			let foreign = false;
			const latest = new Map<number | null, (typeof runs)[number]>();
			for (const run of runs) {
				if (run.name !== need.name) continue;
				const app = run.app?.id ?? null;
				if (need.app !== null && app !== need.app) {
					foreign = true;
					continue;
				}
				if ((latest.get(app)?.id ?? -1) < run.id) latest.set(app, run);
			}
			for (const run of latest.values())
				outcomes.push(
					run.status !== "completed"
						? "pending"
						: ["success", "neutral", "skipped"].includes(run.conclusion ?? "")
							? "passed"
							: "failing",
				);
			const source = sources.get(need.name);
			const counted = need.app === null ? statuses.filter((s) => s.context === need.name) : source ? [source] : [];
			for (const status of counted) {
				if (need.app !== null && "app" in status && status.app !== need.app) {
					foreign = true;
					continue;
				}
				outcomes.push(status.state === "success" ? "passed" : status.state === "pending" ? "pending" : "failing");
			}
			if (foreign) outcomes.push("pending");
			const outcome = outcomes.includes("failing")
				? "failing"
				: outcomes.length === 0 || outcomes.includes("pending")
					? "pending"
					: "passed";
			checks[outcome === "passed" ? "passed" : outcome].push(need.name);
		}
		return checks;
	}

	/**
	 * Each context's latest status on a commit with the app that posted it, null when it was no app or GitHub hides it,
	 * both from the one record.
	 */
	async #statusApps(commit: string): Promise<Map<string, { state: string; app: number | null }>> {
		const { items } = await this.client.all<{
			context: string;
			state: string;
			creator: { login: string; type: string } | null;
		}>(`${commit}/statuses?per_page=100`);
		const sources = new Map<string, { state: string; app: number | null }>();
		// Newest first, so a context's first status is its latest.
		for (const status of items) {
			if (sources.has(status.context)) continue;
			const login = status.creator?.type === "Bot" ? status.creator.login : "";
			const app = login.endsWith("[bot]") ? await this.#appId(login.slice(0, -"[bot]".length)) : null;
			sources.set(status.context, { state: status.state, app });
		}
		return sources;
	}

	/** An app's ID by its slug, or null when the installation cannot see it. */
	async #appId(slug: string): Promise<number | null> {
		if (!this.#apps.has(slug)) {
			const res = await this.client.send("GET", `/apps/${encodeURIComponent(slug)}`, undefined, [404]);
			this.#apps.set(slug, res.status === 404 ? null : (await res.json<{ id: number }>()).id);
		}
		return this.#apps.get(slug) ?? null;
	}

	#segments(branch: string): string {
		return branch.split("/").map(encodeURIComponent).join("/");
	}

	async #ref(branch: string): Promise<string | null> {
		const res = await this.client.send("GET", `${this.path}/git/ref/heads/${this.#segments(branch)}`, undefined, [404]);
		if (res.status === 404) return null;
		return (await res.json<{ object: { sha: string } }>()).object.sha;
	}

	/** Points one of the queue's own branches at `sha`, creating it if needed. */
	async #setBranch(branch: string, sha: string): Promise<void> {
		const res = await this.client.send(
			"PATCH",
			`${this.path}/git/refs/heads/${this.#segments(branch)}`,
			{ sha, force: true },
			[422],
		);
		if (res.status === 422) await this.client.post(`${this.path}/git/refs`, { ref: `refs/heads/${branch}`, sha });
	}
}

function short(sha: string | null): string {
	return (sha ?? "").slice(0, 7);
}

/** A base's queue as the page shows it. */
export interface View {
	repository: string;
	base: string;
	error: string | null;
	/** Whether `error` is the base's rules refusing the queue, rather than a failed pass a retry may clear. */
	refused: boolean;
	/** Why another app's queue lands this base, which is no fault; null for this queue's own. */
	elsewhere: string | null;
	candidate: { n: number; sha: string | null; baseSha: string | null; state: string; checks: Checks | null } | null;
	entries: (Omit<Entry, "told" | "updated_at"> & { updatedAt: number })[];
}

/**
 * Every gated base's queue in the repositories person `person` maintains: its candidate under test, its picks in order,
 * and how recent ones left.
 */
export async function list(env: Env, person: number): Promise<View[]> {
	const repos = await fanout.repositories(env, person, Access.maintain);
	return (await fanout.each(env, repos, (db, repo) => views(db, repo, null))).flat();
}

/**
 * A gated queue: its base, why its last pass failed, if it did, why another app's queue lands it instead, if one does,
 * and when it last wrote its row, epoch ms.
 */
export interface Gated {
	base: string;
	error: string | null;
	elsewhere: string | null;
	at: number;
}

/** Repository `id`'s gated queues, by base, from its database `db`. */
export async function gated(db: Db, id: number): Promise<Gated[]> {
	const { results } = await db
		.prepare(
			`SELECT base, error, CASE WHEN error IS NULL THEN refusal END AS elsewhere, updated_at AS at
			FROM queues WHERE repository_id = ? AND gated = 1 ORDER BY base`,
		)
		.bind(id)
		.all<Gated>();
	return results;
}

/** One base's queue as the page shows it, or null when no gated queue serves it, from its repository's database `db`. */
export async function view(db: Db, repo: Repo, base: string): Promise<View | null> {
	return (await views(db, repo, base))[0] ?? null;
}

/**
 * Each gated queue of the repository as the page shows it, by base, or base `base`'s alone when given, from its database
 * `db` in one batch.
 */
async function views(db: Db, repo: Repo, base: string | null): Promise<View[]> {
	const [queues, candidates, entries] = await db.batch([
		db
			.prepare(
				`SELECT base, error, refusal, CASE WHEN error IS NULL THEN refusal END AS elsewhere FROM queues
				WHERE repository_id = ?1 AND (?2 IS NULL OR base = ?2) AND gated = 1 ORDER BY base`,
			)
			.bind(repo.id, base),
		db
			.prepare(
				`SELECT base, n, sha, base_sha, state, checks FROM queue_candidates WHERE repository_id = ?1
				AND (?2 IS NULL OR base = ?2) AND state IN ('building', 'testing')`,
			)
			.bind(repo.id, base),
		db
			.prepare(
				`SELECT * FROM queue_entries WHERE repository_id = ?1 AND (?2 IS NULL OR base = ?2)
			ORDER BY CASE WHEN state IN ('landed', 'dropped') THEN 1 ELSE 0 END, CASE WHEN state IN ('landed', 'dropped')
			THEN -updated_at ELSE 0 END, picked_at, number`,
			)
			.bind(repo.id, base),
	]);
	type Candidate = {
		base: string;
		n: number;
		sha: string | null;
		base_sha: string | null;
		state: string;
		checks: string | null;
	};
	// A base builds one candidate at a time.
	const candidate = new Map<string, Candidate>();
	for (const c of (candidates?.results ?? []) as Candidate[]) if (!candidate.has(c.base)) candidate.set(c.base, c);
	const lines = (entries?.results ?? []) as unknown as (Entry & { base: string })[];
	const served = (queues?.results ?? []) as {
		base: string;
		error: string | null;
		refusal: string | null;
		elsewhere: string | null;
	}[];
	return served.map((queue) => {
		const c = candidate.get(queue.base);
		return {
			repository: `${repo.owner}/${repo.name}`,
			base: queue.base,
			error: queue.error,
			refused: queue.error !== null && queue.error === queue.refusal,
			elsewhere: queue.elsewhere,
			candidate: c
				? {
						n: c.n,
						sha: c.sha,
						baseSha: c.base_sha,
						state: c.state,
						checks: c.checks === null ? null : (JSON.parse(c.checks) as Checks),
					}
				: null,
			entries: lines
				.filter((entry) => entry.base === queue.base)
				.map(({ told: _, updated_at, ...entry }) => ({ ...entry, updatedAt: updated_at })),
		};
	});
}
