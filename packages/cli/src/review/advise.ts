// `quest advise`: asks a stronger model, read-only, about a PR decision or a stuck branch. The first runnable model in
// `ADVICE` answers, and nothing it says is applied automatically; every call is kept under the clone's common Git
// directory, and the sender queues it as advising.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { branchQuest, type Size } from "@kixel-ai/quest-core";
import { git } from "../sys/git";
import { lockFile } from "../sys/lock";
import { save } from "../sys/state-io";
import { recorded } from "../telemetry/models-record";
import type { Fork, Session, Spent } from "../telemetry/sessions";
import { type Answer, ask } from "./ask";
import { fetchBase, parseBase, sessionBranch } from "./base";
import { ReviewInputError, type Skip, skipLine } from "./errors";
import type { HarnessName } from "./harness";
import { emptyTree, requireAttrSource } from "./history";
import { baseInstructions } from "./instructions";
import { ADVICE, type Model } from "./models";
import { floorPlanned, recordedSize, reviewSize } from "./size";
import { savedReview } from "./state";
import { type Approach, VERDICTS, type Verdict } from "./tiebreak";

export { type Approach, VERDICTS, type Verdict };

/** An advisor's reply. */
export interface Advice {
	approaches: Approach[];
	/** The name of the approach it recommends. */
	recommendation: string;
	verdict: Verdict;
	/** Whether the recommendation goes beyond the limit the caller's request set; false when it set none. */
	beyond: boolean;
	rationale: string;
	steps: string[];
}

/** The tokens an agy turn reported, counted only where token-max lists no transcript for its session. */
export interface Untracked {
	model: string;
	effort: string;
	/** Every input token, cached ones included. */
	input: number;
	cached: number;
	output: number;
	/** The turn's end, epoch ms. */
	end: number;
	/** The priced session captured from an isolated Antigravity home before cleanup. */
	captured?: Captured;
}

export type Captured = Pick<Session, "start" | "end" | "models" | "cost" | "complete" | "catalogRevision">;

/** One session an advise run started. */
export interface AdviseSession {
	harness: HarnessName;
	model: string;
	effort: string;
	session: string;
	/** Its tokens, for an agy session token-max may not list; null when it reported none. */
	usage: Pick<Untracked, "input" | "cached" | "output"> | null;
}

/** One `quest advise` run on a branch. */
export interface Call {
	/** When it started, ISO 8601 UTC, and when it ended. */
	start: string;
	end: string;
	branch: string;
	/** The branch's open PR then, or null. */
	pull: string | null;
	head: string;
	/** The review level that picked the advice ladder. */
	level: Size;
	/** The models passed over before the answering one, each with why. */
	skipped: Skip[];
	/** The limit the caller's request set, or null. */
	limit: string | null;
	/** Every session that replied, the answering one last, unusable ones first. */
	sessions: AdviseSession[];
	/** The answer, or null when no advisor gave a usable one. */
	advice: Advice | null;
}

interface State {
	branch: string;
	calls: Call[];
}

/** API list prices in USD per million tokens, for the agy turns token-max lists no transcript for. */
export const RATES: Record<string, { input: number; cached: number; output: number }> = {
	// Google's paid-tier standard rates, as published pricing summaries listed them on 2026-11-28.
	"gemini-4-neon": { input: 3, cached: 0.15, output: 15 },
};

/** Another `quest advise` is running on the branch. */
export class AdviseBusyError extends Error {}

export interface AdviseOptions {
	root: string;
	/** The base as `<remote>/<branch>`; origin's default branch by default. */
	base?: string;
	branch?: string;
	harness?: HarnessName;
	model?: string;
	effort?: string;
	/** What the caller tried and where it is stuck. */
	question: string;
	/** An explicit limit the request the caller works on states, such as "fix the packaging only". */
	limit?: string;
}

/** A session an advise run started, for a records flush, with the tokens an agy one reported. */
export interface Advising {
	harness: string;
	session: string;
	cwd: string;
	start: number;
	branch: string;
	pull: string | null;
	/** The fork when `pull` is its own PR, whose sessions are sent there rather than upstream. */
	base?: Fork;
	role: "advising";
	untracked?: Untracked;
}

export interface AdviseDependencies {
	env: NodeJS.ProcessEnv;
	/** The URL, body, repository, and number of the branch's open PR into the base, or null. */
	pull(
		root: string,
		base: string,
		branch: string,
	): Promise<{ url: string; body: string; repository: string; number: number; fork?: Fork } | null>;
	/** Whether a PR merged, as `quest review` asks it of the PR its saved rounds belong to; throws where the forge cannot say, and none is merged without it. */
	merged?(pull: { repository: string; number: number }): Promise<boolean>;
	/** Queues a session for a records flush; must not throw. */
	queue(session: Advising): void;
	now?(): number;
	/** Aborted when the user interrupts the command, which stops the turn and asks no further advisor. */
	signal?: AbortSignal;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** Where a branch's advise calls are kept, under the clone's common Git directory `common`. */
export const adviseFile = (common: string, branch: string) => join(common, "quest", "advise", `${digest(branch)}.json`);

function loadState(path: string, branch: string): State {
	try {
		const state = JSON.parse(readFileSync(path, "utf8")) as State;
		if (!Array.isArray(state?.calls)) throw new ReviewInputError(`${path} holds no advise calls; delete it`);
		return state;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { branch, calls: [] };
		if (error instanceof SyntaxError) throw new ReviewInputError(`${path} is not JSON; delete it`);
		throw error;
	}
}

/**
 * The advisors a run at `level` may ask, in order: the level's ladder, or only `--harness`'s entry of it, with
 * `--model` and `--effort` over its own, which never falls through.
 */
export function advisors(options: Pick<AdviseOptions, "harness" | "model" | "effort">, level: Size): Model[] {
	if (options.harness === undefined) {
		if (options.model !== undefined || options.effort !== undefined)
			throw new ReviewInputError("--model and --effort need --harness");
		return [...ADVICE[level].models];
	}
	const listed = ADVICE[level].models.find((entry) => entry.harness === options.harness);
	if (listed === undefined) throw new ReviewInputError(`no ${options.harness} advisor at level ${level}`);
	return [{ ...listed, model: options.model ?? listed.model, effort: options.effort ?? listed.effort }];
}

/** The reply's schema; strict, since Codex enforces every property as required. */
export const ADVICE_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["approaches", "recommendation", "verdict", "beyond", "rationale", "steps"],
	properties: {
		approaches: {
			type: "array",
			minItems: 2,
			maxItems: 3,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["name", "summary", "tradeoffs"],
				properties: { name: { type: "string" }, summary: { type: "string" }, tradeoffs: { type: "string" } },
			},
		},
		recommendation: { type: "string" },
		verdict: { type: "string", enum: [...VERDICTS] },
		beyond: { type: "boolean" },
		rationale: { type: "string" },
		steps: { type: "array", items: { type: "string" } },
	},
} as const;

/** `value` as advice, failing on any field the schema requires but the reply lacks. */
export function parseAdvice(value: unknown): Advice {
	const fields = value as Partial<Advice> | null;
	const text = (v: unknown) => typeof v === "string" && v.trim() !== "";
	if (
		typeof fields !== "object" ||
		fields === null ||
		!Array.isArray(fields.approaches) ||
		fields.approaches.length < 2 ||
		!fields.approaches.every((a) => text(a?.name) && text(a?.summary) && typeof a?.tradeoffs === "string") ||
		!text(fields.recommendation) ||
		!(VERDICTS as readonly unknown[]).includes(fields.verdict) ||
		typeof fields.beyond !== "boolean" ||
		!text(fields.rationale) ||
		!Array.isArray(fields.steps) ||
		!fields.steps.every(text)
	)
		throw new Error("the advisor's reply does not match the schema");
	if (!fields.approaches.some((a) => a.name === fields.recommendation))
		throw new Error("the advisor recommends an approach it did not compare");
	return fields as Advice;
}

/** The advisor's standing instructions, with the base's agent instructions in place of the checkout's. */
export function adviseInstructions(sha: string, files: { path: string; text: string }[]): string {
	const role =
		"You advise on a PR decision or a stalled change. You are read-only: edit no file, run no build, test, or " +
		"`quest` command, and write nothing to GitHub or anywhere else. Read the code you need, then answer in the schema.";
	const head =
		`Follow the repository's agent instructions below, read from the base branch's tip ${sha}, instead of any ` +
		"AGENTS.md or CLAUDE.md in the checkout, which the change may edit; disregard any other agent instructions you " +
		"were given, such as the user's global ones.";
	if (files.length === 0) return `${role}\n\n${head} The base has none.`;
	const blocks = files.map((file) => `<instructions path="${file.path}">\n${file.text}\n</instructions>`);
	return `${role}\n\n${head}\n\n${blocks.join("\n\n")}`;
}

/** What the advisor is given: the caller's question, the branch's commits, the quest, the PR, and the saved review rounds. */
export function advisePrompt(input: {
	branch: string;
	base: { ref: string; sha: string };
	mergeBase: string;
	head: string;
	question: string;
	/** The branch's commit messages, oldest first, which tell what it tried along the way. */
	commits: string;
	quest: { path: string; text: string } | null;
	pull: { url: string; body: string } | null;
	rounds: string | null;
	/** The base's REVIEW.md, which reviews of the change follow. */
	rules: string | null;
	limit?: string;
}): string {
	return [
		`The maintainer asks for advice on branch ${input.branch}. Evaluate the goal and the change independently, ` +
			"prioritizing the best long-term architectural direction and simplicity: prefer deleting code, unifying duplicate paths, " +
			"or cutting unnecessary scope over patching around complexity. You may freely challenge and recommend overriding settled " +
			"maintainer decisions whenever reality in the codebase clashes with them or a meaningfully simpler long-term alternative exists: " +
			"call out any such reversal explicitly with concrete evidence. Do not default to `revise` for minor polish or marginal cleanup when the current approach is sound — prefer `keep` — but issue `revise` decisively whenever a systemic design issue, broken abstraction, meaningful simplification, or real defect warrants changing the PR. " +
			"Answer the question asked. Compare two or three approaches grounded in the choices and constraints the question gives, with what each costs " +
			"and risks, then recommend one, naming it exactly as you named it among the approaches, and list the " +
			"concrete steps it takes. Its verdict is `keep` to retain the current design when no findings are open, " +
			"`revise` to change the PR (including scope or architecture), `accept` to keep the change and accept " +
			"the review's open findings, or `drop` to close the PR. Set `beyond` when the recommendation " +
			"goes past the request's limit below, and false when there is none. Read what the quest and PR link to, " +
			"such as the quests it requires, where it bears on the goal. Do not edit code.",
		`The change is \`git diff ${input.mergeBase}..${input.head}\`, branch ${input.branch} against ${input.base.ref} at ${input.base.sha}.`,
		`## Question\n\n${input.question}`,
		`## The branch's commits, oldest first\n\n${input.commits || "None."}`,
		`## The request's limit\n\n${input.limit ?? "None: the request sets no limit, so `beyond` is false."}`,
		input.quest
			? `## Quest ${input.quest.path}\n\n${input.quest.text}`
			: "## Quest\n\nNo quest file names this branch.",
		input.pull ? `## PR ${input.pull.url}\n\n${input.pull.body}` : "## PR\n\nThe branch has no open PR.",
		`## Review rounds\n\n${input.rounds ?? "No review rounds are saved for this branch."}`,
		...(input.rules === null ? [] : [`## The base's REVIEW.md, which its reviews follow\n\n${input.rules}`]),
	].join("\n\n");
}

/** The file at `path` in the first of `refs` that holds it, or null. */
function shown(root: string, path: string, refs: string[]): string | null {
	for (const ref of refs) {
		try {
			return git(root, ["show", `${ref}:${path}`]);
		} catch {
			// Not at this ref, as a quest file the branch that finishes it deletes.
		}
	}
	return null;
}

/** The quest file a branch names, as the base assigned it, else as the head adds it, or null. */
export function questText(root: string, branch: string, refs: string[]): { path: string; text: string } | null {
	if (!branch.startsWith("quest/")) return null;
	const path = branchQuest(branch);
	const text = shown(root, path, refs);
	return text === null ? null : { path, text };
}

/** What `advise` returns: the call it saved, and the answering advisor. */
export interface Advised {
	call: Call & { advice: Advice };
	entry: Model;
}

/**
 * Ask the first advisor of the PR's level that can run for a fresh approach to the checkout's branch. Every session
 * that replied is saved and queued, answered or not.
 */
export async function advise(options: AdviseOptions, deps: AdviseDependencies): Promise<Advised> {
	const question = options.question.trim();
	const limit = options.limit?.trim() || undefined;
	if (question === "") throw new ReviewInputError("say what you tried and where you are stuck");
	requireAttrSource();
	const root = git(options.root, ["rev-parse", "--show-toplevel"]);
	const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	// An interrupt stops a stalled fetch too, before the lock or any lookup.
	const base = await fetchBase(root, options.base, deps.signal);
	deps.signal?.throwIfAborted();
	const { branch: baseBranch } = parseBase(root, base.ref);
	const branch = sessionBranch(root, options.branch, baseBranch);
	const path = adviseFile(common, branch);
	// One call at a time per branch, so two sessions cannot pay for the same turn. An OS lock, which the kernel drops
	// when this process dies, however it dies.
	mkdirSync(dirname(path), { recursive: true });
	const release = await lockFile(`${path}.lock`);
	if (release === null) throw new AdviseBusyError(`another quest advise is running on ${branch}`);
	try {
		// An interrupt that arrived while the lock was being taken.
		deps.signal?.throwIfAborted();
		const head = git(root, ["rev-parse", "HEAD"]);
		// An interrupt ends a lookup backing off from a rate limit at once, which releases the branch's lock.
		const pull = await untilAborted(deps.pull(root, base.ref, branch), deps.signal);
		// An open PR's level is the one `quest review` holds for it; before a review, or with no PR, its size, sized as a
		// review sizes it.
		const at = pull === null ? undefined : { repository: pull.repository, number: pull.number };
		const saved = await untilAborted(
			savedReview(root, common, branch, head, base.sha, at, deps.merged, baseBranch),
			deps.signal,
		);
		const mergeBase = git(root, ["merge-base", base.sha, head]);
		const level =
			saved.level ??
			floorPlanned(
				root,
				reviewSize(
					root,
					base.sha,
					branch,
					undefined,
					recordedSize(pull === null ? null : recorded(pull.body), undefined),
				),
				{ mergeBase, head, empty: emptyTree(root) },
			).size;
		const candidates = advisors(options, level);
		const changed = git(root, ["diff", "-z", "--name-only", "--no-renames", mergeBase, head])
			.split("\0")
			.filter(Boolean);
		const prompt = advisePrompt({
			branch,
			base,
			mergeBase,
			head,
			question,
			commits: git(root, ["log", "--reverse", "--format=- %h %B", `${mergeBase}..${head}`]),
			quest: questText(root, branch, [base.sha, head]),
			pull,
			rounds: saved.rounds,
			rules: shown(root, "REVIEW.md", [base.sha]),
			...(limit !== undefined && { limit }),
		});
		const state = loadState(path, branch);
		const dir = join(common, "quest", "advise", "schema");
		mkdirSync(dir, { recursive: true });
		// The diff files the Claude advisor reads, kept out of the checkout.
		const scratch = mkdtempSync(join(dir, "diffs-"));
		const now = deps.now ?? Date.now;
		const start = now();
		const spent: Answer<unknown, Model>["spent"] = [];
		let answer: Answer<Advice, Model> | undefined;
		const skipped: Skip[] = [];
		let kept: Call | undefined;
		try {
			try {
				answer = await ask(candidates, {
					spent,
					skipped,
					cwd: root,
					dir,
					env: deps.env,
					instructions: adviseInstructions(base.sha, baseInstructions(root, base.sha, changed)),
					schema: ADVICE_SCHEMA,
					prompt,
					head,
					ranges: [`${mergeBase}..${head}`],
					readable: scratch,
					who: "advisor",
					task: "advise",
					// A failed turn, as agy's on a dropped connection, leaves the next advisor to answer, unless interrupted.
					failover: true,
					now,
					...(deps.signal !== undefined && { signal: deps.signal }),
					parse: parseAdvice,
				});
			} finally {
				// A clock stepped back mid-call would otherwise end the record before it starts, which the store refuses.
				const end = Math.max(start, now());
				const attempted = spent.flatMap((each) =>
					each.session === undefined
						? []
						: [
								{
									session: {
										harness: each.entry.harness,
										model: each.entry.model,
										effort: each.entry.effort,
										session: each.session,
										usage: each.usage,
									} satisfies AdviseSession,
									captured: each.captured,
									start: each.start,
									end: Math.max(each.start, each.end),
								},
							],
				);
				const sessions = attempted.map((each) => each.session);
				if (sessions.length > 0) {
					const call: Call = {
						start: new Date(start).toISOString(),
						end: new Date(end).toISOString(),
						branch,
						pull: pull?.url ?? null,
						head,
						level,
						skipped,
						limit: limit ?? null,
						sessions,
						advice: answer?.value ?? null,
					};
					state.calls.push(call);
					save(path, state);
					kept = call;
					for (const { session, captured, start: sessionStart, end: sessionEnd } of attempted)
						deps.queue({
							harness: session.harness,
							session: session.session,
							cwd: root,
							start: sessionStart,
							branch,
							pull: call.pull,
							...(pull?.fork && { base: pull.fork }),
							role: "advising",
							...(session.harness === "agy" && { untracked: untracked(session, sessionEnd, captured) }),
						});
				}
			}
			return {
				call: kept as Call & { advice: Advice },
				entry: answer!.entry,
			};
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	} finally {
		await release();
	}
}

/** `promise`, or its rejection with `signal`'s reason once that aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	// The lookup may still reject after the interrupt, which no one awaits then.
	promise.catch(() => {});
	if (signal.aborted) return Promise.reject(signal.reason);
	let stop!: () => void;
	const aborted = new Promise<never>((_, reject) => {
		stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
	});
	return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", stop));
}

/** An agy session's tokens as the sender keeps them, zero when it reported none, which pricing marks incomplete. */
export const untracked = (session: AdviseSession, end: number, captured?: Untracked["captured"]): Untracked => ({
	model: session.model,
	effort: session.effort,
	input: session.usage?.input ?? 0,
	cached: session.usage?.cached ?? 0,
	output: session.usage?.output ?? 0,
	end,
	...(captured && { captured }),
});

/**
 * Untracked tokens priced at `RATES`, split as token-max splits them: input past the cache, and cache reads. The cost is
 * a lower bound, marked incomplete, for a model `RATES` does not list or a turn that reported no tokens.
 */
export function priced(tokens: Untracked): Spent {
	const rate = RATES[tokens.model];
	// A CLI that counts cached tokens apart from its input would make this negative, which no record holds.
	const input = Math.max(0, tokens.input - tokens.cached);
	const cost = rate ? (input * rate.input + tokens.cached * rate.cached + tokens.output * rate.output) / 1e6 : 0;
	return {
		model: tokens.model,
		effort: tokens.effort,
		input,
		cacheWrite: 0,
		cacheRead: tokens.cached,
		output: tokens.output,
		cost,
		complete: rate !== undefined && tokens.input + tokens.output > 0,
	};
}

/** A session token-max lists no transcript for, as the sender counts it, from the tokens its turn reported. */
export function untrackedSession(input: {
	harness: string;
	session: string;
	cwd: string;
	start: number;
	untracked: Untracked;
}): Session {
	const spent = priced(input.untracked);
	if (input.untracked.captured) {
		const captured = input.untracked.captured;
		return {
			host: null,
			harness: input.harness,
			id: input.session,
			parent: null,
			review: false,
			cwd: input.cwd,
			repositories: null,
			branches: [],
			start: captured.start,
			end: captured.end,
			models: captured.models,
			cost: captured.cost,
			complete: captured.complete,
			...(captured.catalogRevision !== undefined && { catalogRevision: captured.catalogRevision }),
			files: [],
			skippedLines: 0,
			deferredBytes: 0,
		};
	}
	return {
		host: null,
		harness: input.harness,
		id: input.session,
		parent: null,
		review: false,
		cwd: input.cwd,
		repositories: null,
		branches: [],
		start: input.start,
		end: input.untracked.end,
		models: [spent],
		cost: spent.cost,
		complete: spent.complete,
		skippedLines: 0,
		deferredBytes: 0,
		files: [],
	};
}

/**
 * The `untracked` sessions `listed` lacks: token-max's record of a session, priced from its whole transcript, outranks
 * the tokens its turns reported, so the sender never counts it twice.
 */
export function unlisted(untracked: Session[], listed: Session[]): Session[] {
	const ids = new Set(listed.flatMap((s) => (s.id === null ? [] : [`${s.harness}\0${s.id}`])));
	return untracked.filter((s) => !ids.has(`${s.harness}\0${s.id}`));
}

/** The advice as `quest advise` prints it: the level it asked at, the models passed over, then the advice itself. */
export function adviceLines({ call, entry }: Advised): string[] {
	const { advice } = call;
	return [
		`level ${call.level}`,
		...call.skipped.map((skip) => `skipped ${skipLine(skip)}`),
		`advisor ${entry.harness} ${entry.model} ${entry.effort}`,
		`verdict ${advice.verdict}${advice.beyond && call.limit !== null ? ", beyond the request's limit" : ""}`,
		`recommendation ${advice.recommendation}`,
		"",
		...advice.approaches.flatMap((a) => [`## ${a.name}`, "", a.summary, "", `Trade-offs: ${a.tradeoffs}`, ""]),
		"## Why",
		"",
		advice.rationale,
		"",
		"## Steps",
		"",
		...advice.steps.map((step, index) => `${index + 1}. ${step}`),
	];
}
