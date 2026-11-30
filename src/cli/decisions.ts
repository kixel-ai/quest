// The decisions a session put to a person, read from its own transcript on this host: each answer to a blocking
// question becomes a `DecisionRecord`, saying who asked, what they recommended, what the person picked, and how long
// the person took, for the record sender to post and `quest usage` to roll up. Unasked choices, dispute rulings, and
// later outcomes are not read here.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	type DecisionAnswer,
	type DecisionCategory,
	type DecisionRecord,
	type Role,
	type SessionRecord,
	handBackWaits,
} from "../core";
import { type Answer, eachLine, parseLine, readClaudeMessages, readCodexMessages } from "./messages";
import { recorded, sameModel } from "./models-record";
import { RECOMMENDED } from "./rules";
import { transcriptFacts } from "./transcript";
import type { Pull, Session } from "./usage";

/** What `askedDecisions` reads one session's decisions from. */
export interface DecisionSources {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	session: Session;
	record: SessionRecord;
	/** The repository's PRs, for the `## Models` and `## Waiting` of the one the session worked on. */
	pulls: Pull[];
	/** The rules the session ran under, as `quest` names its own version. */
	rulesVersion: string;
}

/** The roles whose `Implementer:` line names the session, and so its writer A/B arm and cohort. */
const WRITING: readonly Role[] = ["implementing", "iterating"];

/** The option the Questions guide adds to every dialog, which asks for an explanation rather than deciding. */
const EXPLAIN = /^explain it first\b/i;

/** A typed answer the Questions guide reads as taking every recommendation. */
const DEFERS =
	/^\s*(whatever|what(ever)?\s+you)\s+(you\s+)?recommend(ed)?\b|^\s*(go\s+with\s+)?(your|the)\s+recommendations?\b/i;

/**
 * Each question the local session `sources.session` asked and a person answered, in the order its transcript holds
 * them, indexed from 1 so a resend replaces each in place. A session read on another host, or whose transcript
 * token-max could not read whole, has none, since a later resend could index it differently. A transcript in a shape
 * quest does not know throws, for the caller to say. The PR, its `## Waiting` depth, and the writer's arm are read as
 * they stand now; `firstSent` keeps what a decision was first sent with.
 */
export function askedDecisions(sources: DecisionSources): DecisionRecord[] {
	const { repository, session, record, pulls, rulesVersion } = sources;
	if (session.host !== null || session.id === null || session.skippedLines > 0 || session.files.length === 0)
		return [];
	let answers: Answer[];
	// A blocking question ends when its answer comes back, so an answer's instant finds when it was asked.
	const asked = new Map<number, number>();
	try {
		answers = readAnswers(session.harness, session.id, session.files, repository);
		if (answers.length === 0) return [];
		for (const q of transcriptFacts(session.harness, session.files).questions) asked.set(q.end, q.start);
	} catch (error) {
		// A transcript deleted since token-max listed it has nothing left to read.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const number = record.pulls.length === 1 ? record.pulls[0]! : null;
	const pull = number === null ? undefined : pulls.find((each) => each.number === number);
	const { model, effort } = mainModel(session);
	const writer = WRITING.includes(record.role) && pull ? armOf(pull.body, model) : null;
	const waiting = pull ? handBackWaits(pull.body).length : 0;
	return answers.map((a, i) => {
		const end = Date.parse(a.time);
		const start = asked.get(end);
		const recommended = a.recommended.map(label);
		const picked = pickedOptions(a);
		return {
			repository,
			number,
			session: session.id!,
			index: i + 1,
			at: a.time,
			title: title(a),
			actor: {
				role: record.role,
				harness: session.harness,
				model,
				effort,
				arm: writer?.arm ?? null,
				cohort: writer?.cohort ?? null,
			},
			category: category(a),
			surfaced: true,
			recommended: recommended.length ? recommended.join(", ") : null,
			// A typed answer is the person's own words, which stay on this host; its answer still says it was typed.
			picked: picked.every((p) => isOption(a, p)) ? picked.map(label).join(", ") || null : null,
			answer: answerOf(a, picked),
			outcome: null,
			load: { prompts: i + 1, waiting, answerMs: start === undefined ? null : end - start },
			disputes: [],
			rulesVersion,
		};
	});
}

/** A session's answers, every one its transcript holds, whatever window the caller reports. */
function readAnswers(harness: string, id: string, files: string[], repository: string): Answer[] {
	// Only answers are kept, so the repository each turn names is the caller's.
	const repositories = { name: () => repository, origin: () => null, names: () => true };
	return files.flatMap((path) => {
		if (harness === "claude")
			return readClaudeMessages(path, id, 0, repositories).filter((e): e is Answer => e.kind === "answer");
		if (harness !== "codex") return [];
		const answers = readCodexMessages(path, 0, repositories).filter((e): e is Answer => e.kind === "answer");
		const forked = forkInstant(path);
		return forked === null ? answers : answers.filter((a) => Date.parse(a.time) >= forked + FORK_COPY);
	});
}

/** How long after a fork's first instant Codex may still be stamping the history it copied from its parent. */
const FORK_COPY = 1_000;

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

/** The writer A/B arm and cohort of the newest `Implementer:` line naming `model` in a PR body, if any names one. */
function armOf(body: string, model: string): { arm: string; cohort: string | null } | null {
	const lines = recorded(body)
		.implementers.flatMap((each) => (each.fields ? [each.fields] : []))
		.filter((fields) => fields.arm !== null && sameModel(fields.model, model));
	const last = lines.at(-1);
	return last ? { arm: last.arm!, cohort: last.cohort } : null;
}

/** What a decision was first sent with, which a resend keeps, since the PR and its queue move on after the answer. */
interface FirstSent {
	number: number | null;
	prompts: number;
	waiting: number;
	arm: string | null;
	cohort: string | null;
	rulesVersion: string;
}

/** Days a session's first-sent context is kept untouched, beyond which a resend reads it afresh. */
const KEEP_DAYS = 90;

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/**
 * `decisions`, one session's, with the PR, load, arm, and rules each was first sent with, from `dir`, so a resend after
 * the PR's `## Waiting` cleared or the session moved on, or after an upgrade, rewrites none of them. With `keep`, those
 * not yet kept are kept as they stand now, the first send after their answer. Prompts count the session's questions
 * on the decision's own PR.
 */
export function firstSent(decisions: DecisionRecord[], dir: string, keep: boolean): DecisionRecord[] {
	const first = decisions[0];
	if (!first) return decisions;
	const path = join(dir, `${digest(JSON.stringify([first.repository, first.actor.harness, first.session]))}.json`);
	let kept: Record<string, FirstSent> = {};
	try {
		kept = JSON.parse(readFileSync(path, "utf8")) as Record<string, FirstSent>;
	} catch {
		// None kept yet, or a file left unreadable, which only loses what an earlier send knew.
	}
	const asked = new Map<number | null, number>();
	let added = false;
	const out = decisions.map((d) => {
		let was = kept[d.index];
		if (!was) {
			const prompts = (asked.get(d.number) ?? 0) + 1;
			was = {
				number: d.number,
				prompts,
				waiting: d.load.waiting,
				arm: d.actor.arm,
				cohort: d.actor.cohort,
				rulesVersion: d.rulesVersion,
			};
			kept[d.index] = was;
			added = true;
		}
		asked.set(was.number, Math.max(asked.get(was.number) ?? 0, was.prompts));
		return {
			...d,
			number: was.number,
			actor: { ...d.actor, arm: was.arm, cohort: was.cohort },
			load: { ...d.load, prompts: was.prompts, waiting: was.waiting },
			rulesVersion: was.rulesVersion,
		};
	});
	if (keep && added) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(`${path}.new`, JSON.stringify(kept));
		renameSync(`${path}.new`, path);
	}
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

/**
 * `decisions` as a host whose person did not agree to upload transcripts sends them: the question's words and option
 * labels stay on this host, and only its category and how the answer compared with the recommendation leave it.
 */
export const withoutText = (decisions: DecisionRecord[]): DecisionRecord[] =>
	decisions.map((d) => ({ ...d, title: `${d.category} question`, recommended: null, picked: null }));

/** An option's label without the `(Recommended)` mark, so a pick and its recommendation compare alike. */
const label = (option: string) => option.replace(RECOMMENDED, "").trim();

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
	if (picked.length === 1 && !isOption(a, picked[0]!) && DEFERS.test(picked[0]!)) return "agreed";
	if (!picked.every((p) => isOption(a, p))) return "override";
	const chosen = new Set(picked.map(label));
	const recommended = new Set(a.recommended.map(label));
	return chosen.size === recommended.size && [...chosen].every((p) => recommended.has(p)) ? "agreed" : "other-option";
}

/** The longest title kept, so a long question stays one readable line. */
const TITLE = 200;

/** One line naming the question: its header and its first line. */
function title(a: Answer): string {
	const first =
		a.question
			.split(/\r?\n/)
			.find((line) => line.trim() !== "")
			?.trim() ?? a.question.trim();
	const text = a.header ? `${a.header}: ${first}` : first;
	return text.length > TITLE ? `${text.slice(0, TITLE - 1)}…` : text || "(no question text)";
}

/**
 * What a question was about: a merge pick offers `/quest-merge`, an acceptance offers `Accept` or names `--accept`,
 * and a planning skill's questions are its plan, whatever words they use. Of the rest, a follow-up names one, and
 * others go by the words of their header, else count as scope.
 */
function category(a: Answer): DecisionCategory {
	const words = [a.header ?? "", a.question, ...a.options].join("\n");
	if (/\/quest-merge\b/.test(words)) return "merge-pick";
	if (/--accept\b/.test(words) || a.options.some((option) => /^accept\b/i.test(label(option))))
		return "review-accept";
	if (a.skill === "quest-plan" || a.skill === "quest-import") return "plan";
	if (/\bfollow-?ups?\b/i.test(words)) return "follow-up";
	const header = a.header ?? "";
	if (/\b(api|wire|breaking)\b/i.test(header)) return "public-api";
	if (/\b(architecture|design)\b/i.test(header)) return "architecture";
	return "scope";
}

/** Asked decisions of one rules version, category, and proposing seat, and how the maintainer answered them. */
export interface DecisionRow {
	rulesVersion: string;
	category: DecisionCategory;
	role: Role;
	harness: string;
	model: string;
	effort: string;
	arm: string | null;
	cohort: string | null;
	/** The decisions asked, and the PRs they were asked on, those asked on no one PR left out. */
	asked: number;
	pulls: number;
	/** Those answered against a recommendation: the N of the agreement rate. */
	answered: number;
	agreed: number;
	otherOption: number;
	override: number;
	/** The Wilson 95% interval of `agreed / answered`, never a bare rate; null while none were answered. */
	agreement: { low: number; high: number } | null;
	/** The median milliseconds from asking to the answer, over the decisions timed; null for none. */
	medianAnswerMs: number | null;
}

/** The Wilson score interval of `k` successes in `n` trials at 95% confidence, or null for none. */
export function wilson(k: number, n: number): { low: number; high: number } | null {
	if (n === 0) return null;
	const z = 1.959964;
	const p = k / n;
	const center = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
	const half = (z / (1 + (z * z) / n)) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The decisions rolled up by rules version, category, role, harness, model, effort, arm, and cohort, in that order. */
export function decisionRows(decisions: DecisionRecord[]): DecisionRow[] {
	const groups = new Map<string, DecisionRecord[]>();
	for (const d of decisions) {
		const { role, harness, model, effort, arm, cohort } = d.actor;
		const id = JSON.stringify([d.rulesVersion, d.category, role, harness, model, effort, arm, cohort]);
		groups.set(id, [...(groups.get(id) ?? []), d]);
	}
	return [...groups]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, group]) => {
			const { rulesVersion, category, actor } = group[0]!;
			const count = (answer: DecisionAnswer) => group.filter((d) => d.answer === answer).length;
			const answered = group.filter((d) => d.answer !== null).length;
			const agreed = count("agreed");
			return {
				rulesVersion,
				category,
				role: actor.role,
				harness: actor.harness,
				model: actor.model,
				effort: actor.effort,
				arm: actor.arm,
				cohort: actor.cohort,
				asked: group.length,
				pulls: new Set(group.flatMap((d) => (d.number === null ? [] : [d.number]))).size,
				answered,
				agreed,
				otherOption: count("other-option"),
				override: count("override"),
				agreement: wilson(agreed, answered),
				medianAnswerMs: median(group.flatMap((d) => (d.load.answerMs === null ? [] : [d.load.answerMs]))),
			};
		});
}
