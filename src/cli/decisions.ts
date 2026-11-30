// The decisions a session put to a person, read from its own transcript on this host: each answer to a blocking
// question becomes a `DecisionRecord`, saying who asked, what they recommended, what the person picked, and how long
// the person took, for the record sender to post and `quest usage` to roll up. Unasked choices, dispute rulings, and
// later outcomes are not read here.
import {
	type DecisionAnswer,
	type DecisionCategory,
	type DecisionRecord,
	type Role,
	type SessionRecord,
} from "../core";
import { type Answer, readClaudeMessages, readCodexMessages } from "./messages";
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

/**
 * Each question the local session `sources.session` asked and a person answered, in the order its transcript holds
 * them, indexed from 1 so a resend replaces each in place. A session read on another host, or whose transcript
 * token-max could not read whole, has none, since a later resend could index it differently.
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
	const waiting = pull ? waitingItems(pull.body) : 0;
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
	const entries = files.flatMap((path) =>
		harness === "claude"
			? readClaudeMessages(path, id, 0, repositories)
			: harness === "codex"
				? readCodexMessages(path, 0, repositories)
				: [],
	);
	return entries.filter((each): each is Answer => each.kind === "answer");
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

/** The top-level items of a PR body's `## Waiting` section, the maintainer's queue on it. */
export function waitingItems(body: string): number {
	const heading = /^## Waiting[ \t]*\r?$/m.exec(body);
	if (!heading) return 0;
	const rest = body.slice(heading.index + heading[0].length);
	const end = /^## /m.exec(rest);
	return (end ? rest.slice(0, end.index) : rest).split(/\r?\n/).filter((line) => /^[-*] /.test(line)).length;
}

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
 * recommended options, another option when every pick is one, and an override when the person typed their own.
 */
function answerOf(a: Answer, picked: string[]): DecisionAnswer | null {
	if (a.recommended.length === 0 || picked.some((p) => EXPLAIN.test(p))) return null;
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
 * What a question was about, from the skill that asked it and the words its header, question, and options use: a
 * merge pick offers `/quest-merge`, a follow-up names one, an acceptance names `--accept`, and a planning skill's
 * questions are its plan. The rest go by the words of their header, else count as scope.
 */
function category(a: Answer): DecisionCategory {
	const words = [a.header ?? "", a.question, ...a.options].join("\n");
	if (/\/quest-merge\b/.test(words) || a.skill === "quest-merge") return "merge-pick";
	if (/\bfollow-?ups?\b/i.test(words)) return "follow-up";
	if (/--accept\b/.test(words)) return "review-accept";
	if (a.skill === "quest-plan" || a.skill === "quest-import") return "plan";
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
