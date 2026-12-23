// The decisions a session made, read from its own transcript on this host, for a records flush to post.
// Each answer to a question is one asked
// `DecisionRecord`, saying who asked, what the person picked, and how long they took; each `Agent:` entry the session
// introduced into a PR body it posted is one unasked `local-choice`, as `postedEntries` finds them. Dispute rulings are
// not read here.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import {
	type DecisionAnswer,
	type DecisionCategory,
	type DecisionRecord,
	handBackWaits,
	type Repository,
	type Role,
	type SessionRecord,
} from "@kixel-ai/quest-core";
import { CLOCK_SKEW, type GitHubReader, type ObjectValue, object } from "@kixel-ai/quest-github/client";
import { RECOMMENDED_EITHER } from "../quest/rules";
import type { Started } from "../review/routing";
import { digest, readObject, writeObject } from "../sys/user-config";
import { FORK_COPY, type Posted, PULL_URL, postedEntries } from "./posted";
import { reachedBranches } from "./records";
import { headedAt, type Pull, type Session } from "./sessions";
import { agySkillLoads } from "./transcript";
import {
	type Answer,
	eachLine,
	missingAnswers,
	parseLine,
	readClaudeMessages,
	readCodexMessages,
	readT3Answers,
	repositories,
} from "./transcript-parse";

/** Load local T3 answers once per consenting repository group, even for sessions without JSONL files. */
export function projectedAnswers(state: string, admitted: ReadonlySet<string>, notes: string[]) {
	let answers: Answer[] = [];
	try {
		if (existsSync(state))
			answers = readT3Answers(state, 0, repositories()).filter((a) => admitted.has(a.repository.toLowerCase()));
	} catch (error) {
		notes.push(`Could not read T3 decisions: ${error instanceof Error ? error.message : String(error)}`);
	}
	return (session: Session) => answers.filter((a) => a.harness === session.harness && a.session === session.id);
}

/** Merge local answers in resolution order, preferring the native copy of each question. */
export function sessionAnswers(
	session: Session,
	repository: string,
	projected?: (session: Session) => Answer[],
): Answer[] | null {
	if (session.host !== null || session.id === null || session.skippedLines > 0) return null;
	let native: Answer[] = [];
	try {
		native = readAnswers(session.harness, session.id, session.files, repository);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	let extra = projected?.(session) ?? [];
	if (session.harness === "agy" && extra.length) {
		const loads = agySkillLoads(session.files.filter((path) => existsSync(path)));
		extra = extra.map((a) => {
			const asked = a.askedAt ?? Date.parse(a.time);
			return { ...a, skill: loads.filter((l) => l.at <= asked).at(-1)?.skill ?? null };
		});
	}
	if (!session.files.length && !extra.length) return null;
	return [...native, ...missingAnswers(native, extra)].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

/**
 * Each post of a PR body the local session made that introduced `Agent:` entries, in the order its transcript holds
 * them, as `postedEntries` reads them, or null for a session whose posts cannot be indexed stably, as for
 * `sessionAnswers`. A transcript deleted since token-max listed it has none.
 */
export function sessionPosts(session: Session, repository: string): Posted[] | null {
	if (session.host !== null || session.id === null || session.skippedLines > 0 || session.files.length === 0)
		return null;
	try {
		return postedEntries(session.harness, session.id, session.files, repository);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** A PR body as one edit left it, and when, epoch ms. */
export interface BodyVersion {
	at: number;
	body: string;
}

/** What `sessionDecisions` builds one session's decisions from. */
export interface DecisionSources {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	session: Session;
	record: SessionRecord;
	answers: Answer[];
	/** Its PR body posts that introduced `Agent:` entries, as `postedEntries` reads them. */
	posts: Posted[];
	/** The repository's PRs, for the branch each answer came on and the body its PR had then. */
	pulls: Pull[];
	/** Each PR's bodies, oldest first, as `bodyHistory` reads them; a PR without any reads as its current body. */
	history: Map<number, BodyVersion[]>;
	/** Where the session started, whose noted branches a Codex rollout lacks, or null when unknown. */
	start?: Started | null;
	/** The repositories the session's checkout belongs to, as `owners` gives them, or null when unknown. */
	known: string[] | null;
}

/** The roles whose routing names the session's writer A/B arm and cohort. */
const WRITING: readonly Role[] = ["implementing", "iterating"];

/** The option the Questions guide adds to every dialog, which asks for an explanation rather than deciding. */
const EXPLAIN = /^explain it first\b/i;

/** Typed answers the Questions guide reads as taking every recommendation, once case and punctuation are dropped. */
const DEFERS = new Set([
	"whatever you recommend",
	"whatever you recommended",
	"whatever you think",
	"your recommendation",
	"your recommendations",
	"go with your recommendation",
	"go with your recommendations",
	"go with the recommendation",
	"go with the recommendations",
	"as recommended",
	"recommended",
]);

const defers = (text: string) =>
	DEFERS.has(
		text
			.toLowerCase()
			.replace(/[^a-z ]+/g, " ")
			.replace(/\s+/g, " ")
			.trim(),
	);

/**
 * The session's decisions: one asked per answer in `sources.answers`, then one unasked per entry its `sources.posts`
 * introduced, each indexed from 1 apart so a resend replaces each in place. An answer names the one repository PR its
 * question or header links by URL; where it links none or several, a coordinator's names none, and a branch-bound
 * role's names the PR its session's branch headed when the person answered, from the session's own repositories as session attribution matches them,
 * else the session's one PR where the session ran on no branch then, as a detached reviewer does, and none on a branch
 * that headed no PR yet or whose repositories are unknown. An entry names the PR its post names, else the one its
 * branch headed then. Each `## Waiting` depth comes from that PR's body as it stood then, or as the post left it, a
 * writer's arm from its routing, and its prompts count the session's answers on that PR up to it.
 */
export function sessionDecisions(sources: DecisionSources): DecisionRecord[] {
	const { repository, session, record, answers, posts, pulls, history, start = null, known } = sources;
	if (session.id === null) return [];
	const { model, effort } = mainModel(session);
	const writer = WRITING.includes(record.role) && record.routing?.arm ? record.routing : null;
	const actor = {
		role: record.role,
		harness: session.harness,
		model,
		effort,
		arm: writer?.arm ?? null,
		cohort: writer?.cohort ?? null,
	};
	const prompts = new Map<number | null, number>();
	const asked = answers.map((a, i): DecisionRecord => {
		const end = Date.parse(a.time);
		const linked = askedPull(a, repository, pulls);
		const number = linked ?? (BRANCH_BOUND[record.role] ? pullAt(session, start, known, record, pulls, end) : null);
		const body = number === null ? null : bodyAt(number, pulls, history, end);
		prompts.set(number, (prompts.get(number) ?? 0) + 1);
		const picked = pickedOptions(a);
		return {
			repository,
			number,
			session: session.id!,
			index: i + 1,
			at: a.time,
			// Only what a decision was about leaves the host, never the question's words or its option labels.
			title: `${category(a)} question`,
			actor,
			category: category(a),
			surfaced: true,
			dialogId: a.dialogId,
			recommended: null,
			picked: null,
			answer: answerOf(a, picked),
			load: {
				prompts: prompts.get(number)!,
				waiting: body === null ? 0 : handBackWaits(body).length,
				answerMs: a.askedAt === null ? null : end - a.askedAt,
			},
			rulesVersion: record.rulesVersion,
		};
	});
	const unasked = posts.flatMap((post) => {
		// A number the transcript names counts only as one of the repository's PRs, as a mistyped or failed edit may name
		// an issue, which GitHub has no body history for.
		const named = pulls.some((p) => p.number === post.number) ? post.number : null;
		const number = named ?? pullAt(session, start, known, record, pulls, post.at);
		// The post's own edit lands just after its call.
		const body = number === null ? null : bodyAt(number, pulls, history, post.at + CLOCK_SKEW);
		const before = asked.filter((d) => d.number === number && Date.parse(d.at) <= post.at).length;
		return post.entries.map(() => ({ number, at: new Date(post.at).toISOString(), before, body }));
	});
	return [
		...asked,
		...unasked.map(
			({ number, at, before, body }, i): DecisionRecord => ({
				repository,
				number,
				session: session.id!,
				index: i + 1,
				at,
				// Only that an entry was made leaves the host, never its words.
				title: "local-choice entry",
				actor,
				category: "local-choice",
				surfaced: false,
				dialogId: null,
				recommended: null,
				picked: null,
				answer: null,
				load: { prompts: before, waiting: body === null ? 0 : handBackWaits(body).length, answerMs: null },
				rulesVersion: record.rulesVersion,
			}),
		),
	];
}

/**
 * Whether a role's checkout branch names the PR it asks about; a coordinator's does not, running on `main` or another
 * PR's branch while it asks about others.
 */
const BRANCH_BOUND: Record<Role, boolean> = {
	planning: true,
	implementing: true,
	iterating: true,
	reviewing: true,
	classifying: true,
	breaking: true,
	coordinating: false,
	merging: false,
	advising: false,
	auditing: false,
	interactive: false,
};

/** The `repository` PR numbers an answer's question or header links, distinct. */
function linkedPulls(answer: Answer, repository: string): Set<number> {
	const found = new Set<number>();
	for (const text of [answer.question, answer.header ?? ""])
		for (const [, repo, n] of text.matchAll(new RegExp(PULL_URL.source, "gi")))
			if (repo!.toLowerCase() === repository) found.add(Number(n));
	return found;
}

/**
 * The one PR an answer's question or header links, if it is among the repository's read `pulls`, else null; several
 * links are null even where only one was read, as `pulls` holds only recently updated PRs.
 */
function askedPull(answer: Answer, repository: string, pulls: Pull[]): number | null {
	const linked = [...linkedPulls(answer, repository)];
	return linked.length === 1 && pulls.some((p) => p.number === linked[0]) ? linked[0]! : null;
}

/** The branch the session last began naming at or before `at`, epoch ms, and when, or null where it named none by then. */
function branchAt(session: Session, start: Started | null, at: number): { name: string; first: number } | null {
	const begun = reachedBranches(session, start)
		.filter((b) => b.first <= at)
		.sort((x, y) => y.first - x.first);
	return begun[0] ?? null;
}

/** The PR a decision at `at` concerns, as `sessionDecisions` says of an answer. */
function pullAt(
	session: Session,
	start: Started | null,
	known: string[] | null,
	record: SessionRecord,
	pulls: Pull[],
	at: number,
): number | null {
	const branch = branchAt(session, start, at);
	if (branch !== null && branch.name !== "HEAD")
		return headedAt(pulls, session, known, start, branch.name, branch.first, at)?.number ?? null;
	const only = record.pulls.length === 1 ? pulls.find((p) => p.number === record.pulls[0]) : undefined;
	return only && only.created <= at ? only.number : null;
}

/** PR `number`'s body as it stood at `at`, from its edits where read, else as it stands now. */
function bodyAt(number: number, pulls: Pull[], history: Map<number, BodyVersion[]>, at: number): string | null {
	const versions = history.get(number) ?? [];
	if (versions.length > 0) return (versions.filter((v) => v.at <= at).at(-1) ?? versions[0]!).body;
	return pulls.find((p) => p.number === number)?.body ?? null;
}

/** The PRs read per query, and the body edits read of each, the newest. */
const HISTORY_BATCH = 20;
const HISTORY_EDITS = 100;

/**
 * Each of PRs `numbers`' bodies as its edits left them, oldest first; a PR never edited has none, its body being the
 * one it opened with. Only a PR's newest 100 edits are read, so an answer older than all of them reads the oldest.
 */
export async function bodyHistory(
	client: GitHubReader,
	repository: Repository,
	numbers: number[],
): Promise<Map<number, BodyVersion[]>> {
	const found = new Map<number, BodyVersion[]>();
	const unique = [...new Set(numbers)];
	for (let start = 0; start < unique.length; start += HISTORY_BATCH) {
		const batch = unique.slice(start, start + HISTORY_BATCH);
		const data = await client.graphql(
			`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${batch
				.map(
					(n) =>
						`p${n}: pullRequest(number: ${n}) { userContentEdits(first: ${HISTORY_EDITS}) { nodes { editedAt diff } } }`,
				)
				.join(" ")} } }`,
			{ owner: repository.owner, name: repository.repo },
		);
		const pulls = object(data.repository);
		for (const n of batch) {
			const pull = pulls[`p${n}`];
			if (pull === null || pull === undefined) continue;
			const nodes = (object(object(pull).userContentEdits).nodes ?? []) as ObjectValue[];
			found.set(
				n,
				nodes
					.flatMap((edit) => {
						const at = Date.parse(String(edit.editedAt));
						// An edit whose text GitHub no longer keeps, as after its author deleted it, says nothing.
						return typeof edit.diff === "string" && !Number.isNaN(at) ? [{ at, body: edit.diff }] : [];
					})
					.sort((x, y) => x.at - y.at),
			);
		}
	}
	return found;
}

/** A session's answers, every one its transcript holds, whatever window the caller reports. */
function readAnswers(harness: string, id: string, files: string[], repository: string): Answer[] {
	// Only answers are kept, so the repository each turn names is the caller's.
	const repositories = { name: () => repository, origin: () => null, names: () => true, fetches: () => true };
	return files.flatMap((path) => {
		if (harness === "claude")
			return readClaudeMessages(path, id, 0, repositories).filter((e): e is Answer => e.kind === "answer");
		if (harness !== "codex") return [];
		const answers = readCodexMessages(path, 0, repositories).filter((e): e is Answer => e.kind === "answer");
		const forked = forkInstant(path);
		return forked === null ? answers : answers.filter((a) => Date.parse(a.time) >= forked + FORK_COPY);
	});
}

/**
 * When a forked Codex rollout began, epoch ms, or null for one that is no fork. A fork copies its parent's history,
 * answers included, stamped with the fork's own instant, so those answers are its parent's to count.
 */
function forkInstant(path: string): number | null {
	let found: number | null = null;
	eachLine(path, (line, complete) => {
		const meta = parseLine(path, line, complete);
		const payload = meta?.payload as Record<string, unknown> | undefined;
		if (meta?.type === "session_meta" && typeof payload?.forked_from_id === "string")
			found = Date.parse(String(meta.timestamp));
		return false;
	});
	return found !== null && Number.isNaN(found) ? null : found;
}

/** The model and effort that wrote most of the session's output, `unknown` where the transcript names none. */
function mainModel(session: Session): { model: string; effort: string } {
	const top = [...session.models].sort((a, b) => b.output - a.output)[0];
	return { model: top?.model ?? "unknown", effort: top?.effort ?? "unknown" };
}

/** What a decision was first sent with, which a resend keeps, since the PR and its queue move on after the answer. */
interface FirstSent {
	index: number;
	number: number | null;
	prompts: number;
	waiting: number;
	arm: string | null;
	cohort: string | null;
	rulesVersion: string;
}

/** Where the first-sent context of `decision`'s session is kept. */
const firstSentPath = (dir: string, decision: DecisionRecord) =>
	join(
		dir,
		`questions-${digest(JSON.stringify([decision.repository, decision.actor.harness, decision.session]))}.json`,
	);

/** A late or unavailable projection can change positions. Keep the wire index with the question instead. */
function slots(answers: Answer[]) {
	let anonymous = 0;
	return (d: DecisionRecord) => {
		if (!d.surfaced) return `u${d.index}`;
		if (d.dialogId === null) return `a${++anonymous}`;
		return JSON.stringify([d.dialogId, answers[d.index - 1]?.questionIndex ?? d.index]);
	};
}

/** Days a session's first-sent context is kept untouched, beyond which a resend reads it afresh. */
const KEEP_DAYS = 90;

/**
 * `decisions`, one session's, with the PR, load, arm, and rules each was first sent with, from `dir`, so a resend after
 * an upgrade, or once the PR's newest edits no longer reach back to the answer, rewrites none of them. With `keep`,
 * those not yet kept are kept as they stand now.
 */
export function firstSent(
	decisions: DecisionRecord[],
	dir: string,
	keep: boolean,
	answers: Answer[] = [],
): DecisionRecord[] {
	const first = decisions[0];
	if (!first) return decisions;
	const path = firstSentPath(dir, first);
	const kept = readObject(path) as Record<string, FirstSent>;
	const slot = slots(answers);
	let last = 0;
	const prompts = new Map<number | null, number>();
	for (const [key, context] of Object.entries(kept)) {
		if (key.startsWith("u")) continue;
		last = Math.max(last, context.index);
		prompts.set(context.number, Math.max(prompts.get(context.number) ?? 0, context.prompts));
	}
	let added = false;
	const out = decisions.map((d) => {
		const key = slot(d);
		let was = kept[key];
		if (!was) {
			was = {
				index: d.surfaced ? ++last : d.index,
				number: d.number,
				prompts: d.surfaced ? (prompts.get(d.number) ?? 0) + 1 : d.load.prompts,
				waiting: d.load.waiting,
				arm: d.actor.arm,
				cohort: d.actor.cohort,
				rulesVersion: d.rulesVersion,
			};
			if (d.surfaced) prompts.set(d.number, was.prompts);
			kept[key] = was;
			added = true;
		}
		return {
			...d,
			index: was.index,
			number: was.number,
			actor: { ...d.actor, arm: was.arm, cohort: was.cohort },
			load: { ...d.load, prompts: was.prompts, waiting: was.waiting },
			rulesVersion: was.rulesVersion,
		};
	});
	if (keep && added) writeObject(path, kept);
	return out;
}

/** Forget the first-sent context of sessions no send has added to in 90 days, which a later resend reads afresh. */
export function pruneFirstSent(dir: string, now: number): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	const oldest = now - KEEP_DAYS * 86_400_000;
	for (const name of names) {
		const each = join(dir, name);
		if (statSync(each).mtimeMs < oldest) rmSync(each, { force: true });
	}
}

/** Those of `decisions`, one session's, that `firstSent` keeps nothing for in `dir` yet. */
export function unsent(decisions: DecisionRecord[], dir: string, answers: Answer[]): DecisionRecord[] {
	const first = decisions[0];
	if (!first) return [];
	const kept = readObject(firstSentPath(dir, first));
	const slot = slots(answers);
	return decisions.filter((d) => !kept[slot(d)]);
}

/** An option's label without the `(Recommended)` mark, so a pick and its recommendation compare alike. */
const label = (option: string) => option.replace(RECOMMENDED_EITHER, "").trim();

/** Whether `pick` is one of the question's options, with or without its `(Recommended)` mark. */
const isOption = (a: Answer, pick: string) => a.options.some((option) => label(option) === label(pick));

/**
 * What the person picked, as option labels where they picked options. A harness that joins a multi-select's picks
 * into one string, as Claude Code does, has it split back when every part is an option.
 */
function pickedOptions(a: Answer): string[] {
	if (a.picked.length !== 1 || isOption(a, a.picked[0]!)) return a.picked;
	const parts = a.picked[0]!.split(/,\s*/);
	return parts.length > 1 && parts.every((part) => isOption(a, part)) ? parts : a.picked;
}

/**
 * How the answer compares with the recommendation: null where none was made, as the guide asks of every prompt, or
 * where the person asked for an explanation instead of deciding; else agreed when the picks are exactly the
 * recommended options or the person typed that they take the recommendation, another option when every pick is one,
 * and an override when the person typed their own.
 */
function answerOf(a: Answer, picked: string[]): DecisionAnswer | null {
	if (a.recommended.length === 0 || picked.some((p) => EXPLAIN.test(p))) return null;
	if (picked.length === 1 && !isOption(a, picked[0]!) && defers(picked[0]!)) return "agreed";
	if (!picked.every((p) => isOption(a, p))) return "override";
	const chosen = new Set(picked.map(label));
	const recommended = new Set(a.recommended.map(label));
	return chosen.size === recommended.size && [...chosen].every((p) => recommended.has(p)) ? "agreed" : "other-option";
}

/** The skills whose dialogs offer to accept a review's open findings, as the review checkpoint does. */
const REVIEWING = ["quest-review", "quest-iterate", "quest-advice"];

/** Whether any of `options` opens with one of `words`, a regular expression's alternatives. */
const opens = (options: string[], words: string) =>
	options.some((option) => new RegExp(`^(?:${words})\\b`, "i").test(option));

/**
 * What a question was about, the first that matches. A coordinator asks its workers' questions and T3 Code records no
 * skill for some harnesses, so the options the guide has each kind of prompt offer name it before the session's skill.
 */
function category(a: Answer): DecisionCategory {
	const options = a.options.map(label);
	const words = [a.header ?? "", a.question, ...options].join("\n");
	const pull = /\/pull\/\d+|\bPR\b/.test(words);
	if (/\/quest-merge\b/.test(words)) return "merge-pick";
	if (a.skill === "quest-import") return "import";
	if (/\/issues\/\d+/.test(a.question) && opens(options, "plan|fix|close")) return "import";
	if (a.skill === "quest-plan") return "plan";
	const reviewing = a.skill !== null && REVIEWING.includes(a.skill);
	if (/--accept\b/.test(words) || (reviewing && opens(options, "accept"))) return "review-accept";
	if (opens(options, "take (?:(?:it|this) )?over")) return "takeover";
	if (opens(options, "do it now|done")) return "maintainer-action";
	if (pull && opens(options.slice(0, 1), "merge|land")) return "merge-pick";
	if (pull && opens(options.slice(0, 1), "close")) return "pr-close";
	if (opens(options, "(?:delete|drop|retire) (?:(?:the|this|these|all|both|\\d+) )*quests?")) return "quest-drop";
	if (/\bfollow-?ups?\b/i.test(words)) return "follow-up";
	const header = a.header ?? "";
	if (/\b(api|wire|breaking)\b/i.test(header)) return "public-api";
	if (/\b(architecture|design)\b/i.test(header)) return "architecture";
	if (/\bconfirm (?:the|this) goal\b/i.test(words)) return "plan";
	if (pull) return "pr-decision";
	if (/\bquest\/[\w./-]+\.md\b/.test(words)) return "quest-waiting";
	return "scope";
}
