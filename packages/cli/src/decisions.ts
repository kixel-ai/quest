// The decisions a session made on this host, for the record sender to post and `quest usage` to roll up, beside the
// escapes of the PRs they concern. Each answer to a blocking question its transcript holds is one asked
// `DecisionRecord`, saying who asked, what the person picked, and how long they took; each `Agent:` entry its PR body
// edits introduced under `## Decisions` is one unasked `local-choice`. Dispute rulings are not read here.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import {
	type DecisionAnswer,
	type DecisionCategory,
	type DecisionRecord,
	type Repository,
	type Role,
	type SessionRecord,
	handBackWaits,
	section,
} from "@kixel-ai/quest-core/core";
import { type Answer, eachLine, parseLine, readClaudeMessages, readCodexMessages } from "./messages";
import { RECOMMENDED } from "./rules";
import { CLOCK_SKEW, type GitHubReader, type ObjectValue, object } from "@kixel-ai/quest-core/github/client";
import { transcriptFacts } from "./transcript";
import { digest, readObject, writeObject } from "./user-config";
import { type Pull, type Session, headedAt } from "./usage";
import { reachedBranches } from "./records";
import type { Started } from "./routing";

/** One answer a session's transcript holds, and when its question was asked, epoch ms, where the transcript says. */
export interface Asked {
	answer: Answer;
	asked: number | null;
}

/**
 * Each question the local session asked and a person answered, in the order its transcript holds them, or null for
 * a session whose answers cannot be indexed stably: one read on another host, whose transcript token-max could not
 * read whole, or with none. A transcript deleted since token-max listed it has none; one in a shape quest does not
 * know throws, for the caller to say.
 */
export function sessionAnswers(session: Session, repository: string): Asked[] | null {
	if (session.host !== null || session.id === null || session.skippedLines > 0 || session.files.length === 0)
		return null;
	try {
		const answers = readAnswers(session.harness, session.id, session.files, repository);
		if (answers.length === 0) return [];
		// Match answers to their question timings, including questions that let the agent keep working.
		const started = new Map<number, number>();
		for (const q of transcriptFacts(session.harness, session.files).questions) started.set(q.end, q.start);
		return answers.map((answer) => ({ answer, asked: started.get(Date.parse(answer.time)) ?? null }));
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

/** What `askedDecisions` builds one session's decisions from. */
export interface DecisionSources {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	session: Session;
	record: SessionRecord;
	answers: Asked[];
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
 * The session's decisions, one per answer in `sources.answers`, indexed from 1 so a resend replaces each in place.
 * Each names the PR its session's branch headed when the person answered, from the session's own repositories as
 * session attribution matches them, else the session's one PR where the session ran on no branch then, as a detached
 * reviewer does, and none on a branch that headed no PR yet or whose repositories are unknown. Its
 * `## Waiting` depth comes from that PR's body as it stood then, a writer's arm from its routing, and its prompts count the
 * session's answers on that PR up to it.
 */
export function askedDecisions(sources: DecisionSources): DecisionRecord[] {
	const { repository, session, record, answers, pulls, history, start = null, known } = sources;
	if (session.id === null) return [];
	const { model, effort } = mainModel(session);
	const prompts = new Map<number | null, number>();
	return answers.map(({ answer: a, asked }, i) => {
		const end = Date.parse(a.time);
		const number = pullAt(session, start, known, record, pulls, end);
		const body = number === null ? null : bodyAt(number, pulls, history, end);
		const writer = WRITING.includes(record.role) && record.routing?.arm ? record.routing : null;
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
			recommended: null,
			picked: null,
			answer: answerOf(a, picked),
			load: {
				prompts: prompts.get(number)!,
				waiting: body === null ? 0 : handBackWaits(body).length,
				answerMs: asked === null ? null : end - asked,
			},
			rulesVersion: record.rulesVersion,
		};
	});
}

/** The branch the session last began naming at or before `at`, epoch ms, and when, or null where it named none by then. */
function branchAt(session: Session, start: Started | null, at: number): { name: string; first: number } | null {
	const begun = reachedBranches(session, start)
		.filter((b) => b.first <= at)
		.sort((x, y) => y.first - x.first);
	return begun[0] ?? null;
}

/** The PR an answer at `at` concerns, as `askedDecisions` says. */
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

/** The `Agent:` entries a PR body lists under `## Decisions`, each with its whitespace collapsed. */
export function agentEntries(body: string): string[] {
	const bounds = section(body, "Decisions");
	if (bounds === null) return [];
	const items: string[] = [];
	let open: string[] | null = null;
	for (const line of body.slice(bounds.start, bounds.end).split(/\r?\n/)) {
		const item = /^[-*+][ \t]+(.*)$/.exec(line);
		if (item) {
			open = /^Agent:/.test(item[1]!) ? [item[1]!.replace(/^Agent:/, "")] : null;
			if (open) items.push("");
		} else if (open && /^[ \t]+\S/.test(line) && !/^[ \t]+[-*+][ \t]/.test(line)) open.push(line);
		else open = null;
		if (open) items[items.length - 1] = open.join(" ").replace(/\s+/g, " ").trim();
	}
	return items.filter((entry) => entry !== "");
}

/**
 * Why an edit that introduced `Agent:` entries claims none: several of this host's sessions were on its PR's branch,
 * it removed an entry as it added one, so it may reword it, or its PR has more edits than are read and the entry is
 * already in the oldest read.
 */
export type UnclaimedReason = "sessions" | "reworded" | "truncated";

/** An edit whose new `Agent:` entries no session claims, and why. */
export interface UnclaimedEdit {
	number: number;
	/** When it landed, ISO 8601 UTC. */
	at: string;
	entries: number;
	reason: UnclaimedReason;
}

/** Another session of this host, which claims nothing but makes an edit it was on ambiguous. */
export interface Bystander {
	session: Session;
	start: Started | null;
	known: string[] | null;
}

/** One session whose decisions are read, as `readDecisions` takes it. */
export interface DecidingSession {
	session: Session;
	record: SessionRecord;
	/** Its transcript's answers, none where it asked nothing or cannot be indexed. */
	answers: Asked[];
	start: Started | null;
	known: string[] | null;
}

/** What `readDecisions` reads. */
export interface DecisionRead {
	repository: string;
	sessions: DecidingSession[];
	bystanders: Bystander[];
	pulls: Pull[];
	/** Reads PRs' body histories, as `bodyHistory` does. */
	history: (numbers: number[]) => Promise<Map<number, BodyVersion[]>>;
	/** Whether a session filled a seat `quest review` or `quest advise` started, as `readSeat` keeps it. */
	seated: (session: Session) => boolean;
}

/** Each of `sources.sessions`' decisions, asked then unasked, and the edits whose entries none could claim. */
export interface SessionDecisions {
	decisions: DecisionRecord[][];
	unclaimed: UnclaimedEdit[];
}

/**
 * Each session's decisions, reading the body history of each PR its asked decisions name or a writing session
 * worked on. An `Agent:` entry is claimed by the one writing session of this host on its PR's branch when the edit
 * first holding its text landed, as `onPull` says; a sub-agent on it with its parent leaves it to the parent. A later
 * edit that carries an entry claims nothing, so it counts once, and one removed later still counts.
 */
export async function readDecisions(sources: DecisionRead): Promise<SessionDecisions> {
	const { repository, sessions, bystanders, pulls, seated } = sources;
	// Only a seat quest started, a sub-agent of one, or a review thread token-max flags, reads a PR without writing its
	// `## Decisions`. A sub-agent shares its parent's harness and host, so its parent's seat is looked up by ID alone.
	const writes = ({ session }: Bystander) =>
		!seated(session) && (session.parent === null || !seated({ ...session, id: session.parent })) && !session.review;
	const writers = sessions.filter(writes).map((each): Present => ({ ...each, pins: each.record.pulls }));
	const worked = new Set(writers.flatMap((each) => candidates(each, pulls)));
	const named = sessions.flatMap((each) =>
		askedDecisions({ repository, ...each, pulls, history: new Map() }).flatMap((d) =>
			d.number === null ? [] : [d.number],
		),
	);
	const numbers = [...new Set([...worked, ...named])];
	const history = numbers.length > 0 ? await sources.history(numbers) : new Map<number, BodyVersion[]>();
	const asked = sessions.map((each) => askedDecisions({ repository, ...each, pulls, history }));
	const claims = sessions.map((): { at: number; number: number; body: string }[] => []);
	const everyone = [...writers, ...bystanders.filter(writes).map((each) => ({ ...each, pins: [] }))];
	const unclaimed: UnclaimedEdit[] = [];
	for (const pull of pulls.filter((p) => worked.has(p.number))) {
		const read = history.get(pull.number) ?? [];
		const versions = read.length > 0 ? read : [{ at: pull.created, body: pull.body }];
		const seen = new Set<string>();
		let previous: string[] = [];
		versions.forEach((version, i) => {
			const entries = [...new Set(agentEntries(version.body))];
			const added = entries.filter((entry) => !seen.has(entry));
			const removed = previous.filter((entry) => !entries.includes(entry));
			for (const entry of entries) seen.add(entry);
			previous = entries;
			if (added.length === 0) return;
			const on = everyone.filter((each) => onPull(each, pulls, pull, version.at));
			const ids = new Set(on.map((each) => `${each.session.harness}\0${each.session.id}`));
			const claimants = on.filter(({ session: s }) => s.parent === null || !ids.has(`${s.harness}\0${s.parent}`));
			// An edit no session here was on, as another host's or a person's, is not this host's to report.
			if (claimants.length === 0) return;
			const reason: UnclaimedReason | null =
				i === 0 && read.length >= HISTORY_EDITS
					? "truncated"
					: removed.length > 0
						? "reworded"
						: claimants.length > 1
							? "sessions"
							: null;
			if (reason !== null) {
				unclaimed.push({
					number: pull.number,
					at: new Date(version.at).toISOString(),
					entries: added.length,
					reason,
				});
				return;
			}
			const mine = sessions.findIndex((each) => each.session === claimants[0]!.session);
			if (mine >= 0)
				claims[mine]!.push(...added.map(() => ({ at: version.at, number: pull.number, body: version.body })));
		});
	}
	const decisions = sessions.map((each, i) => {
		const { session, record } = each;
		if (session.id === null) return asked[i]!;
		const { model, effort } = mainModel(session);
		const writer = WRITING.includes(record.role) && record.routing?.arm ? record.routing : null;
		// Stable sort keeps an edit's entries in body order.
		const unasked = [...claims[i]!]
			.sort((x, y) => x.at - y.at)
			.map(({ at, number, body }, j): DecisionRecord => ({
				repository,
				number,
				session: session.id!,
				index: j + 1,
				at: new Date(at).toISOString(),
				// Only that an entry was made leaves the host, never its words.
				title: "local-choice entry",
				actor: {
					role: record.role,
					harness: session.harness,
					model,
					effort,
					arm: writer?.arm ?? null,
					cohort: writer?.cohort ?? null,
				},
				category: "local-choice",
				surfaced: false,
				recommended: null,
				picked: null,
				answer: null,
				load: {
					prompts: asked[i]!.filter((d) => d.number === number && Date.parse(d.at) <= at).length,
					waiting: handBackWaits(body).length,
					answerMs: null,
				},
				rulesVersion: record.rulesVersion,
			}));
		return [...asked[i]!, ...unasked];
	});
	return { decisions, unclaimed };
}

/** A writing session as claiming reads it, with the PRs its record names, which `onPull` reads for one with no transcript. */
interface Present extends Bystander {
	pins: number[];
}

/** The PRs a session may have edited: those its record names, and those headed from a branch it reached. */
function candidates({ session, start, pins }: Present, pulls: Pull[]): number[] {
	const names = new Set(reachedBranches(session, start).map((b) => b.name));
	return [...pins, ...pulls.filter((p) => names.has(p.branch)).map((p) => p.number)];
}

/**
 * Whether a session of this host was on `pull`'s branch at `at`, epoch ms: begun by then, since a session makes its
 * edit after its first line, and ended no more than `CLOCK_SKEW` before, as a transcript may stop short of the edit.
 * One with no transcript, as an Antigravity writer quest launched, is on the PRs its record names from its pin.
 */
function onPull(present: Present, pulls: Pull[], pull: Pull, at: number): boolean {
	const { session, start, known, pins } = present;
	if (session.host !== null || session.id === null) return false;
	if (at < session.start || at > session.end + CLOCK_SKEW) return false;
	if (session.files.length === 0 && reachedBranches(session, start).length === 0) return pins.includes(pull.number);
	const when = Math.max(Math.min(at, session.end), session.start, pull.created);
	const branch = branchAt(session, start, when);
	return (
		branch !== null &&
		branch.name !== "HEAD" &&
		headedAt(pulls, session, known, start, branch.name, branch.first, when)?.number === pull.number
	);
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

/** What a decision was first sent with, which a resend keeps, since the PR and its queue move on after the answer. */
interface FirstSent {
	number: number | null;
	prompts: number;
	waiting: number;
	arm: string | null;
	cohort: string | null;
	rulesVersion: string;
}

/** Where the first-sent context of `decision`'s session is kept. */
const firstSentPath = (dir: string, decision: DecisionRecord) =>
	join(dir, `${digest(JSON.stringify([decision.repository, decision.actor.harness, decision.session]))}.json`);

/** Where `firstSent` keeps a decision: an asked one by its index, an unasked one apart, so neither reads as the other. */
const slot = (d: DecisionRecord) => (d.surfaced ? String(d.index) : `u${d.index}`);

/** Days a session's first-sent context is kept untouched, beyond which a resend reads it afresh. */
const KEEP_DAYS = 90;

/**
 * `decisions`, one session's, with the PR, load, arm, and rules each was first sent with, from `dir`, so a resend after
 * an upgrade, or once the PR's newest edits no longer reach back to the answer, rewrites none of them. With `keep`,
 * those not yet kept are kept as they stand now.
 */
export function firstSent(decisions: DecisionRecord[], dir: string, keep: boolean): DecisionRecord[] {
	const first = decisions[0];
	if (!first) return decisions;
	const path = firstSentPath(dir, first);
	const kept = readObject(path) as Record<string, FirstSent>;
	let added = false;
	const out = decisions.map((d) => {
		let was = kept[slot(d)];
		if (!was) {
			was = {
				number: d.number,
				prompts: d.load.prompts,
				waiting: d.load.waiting,
				arm: d.actor.arm,
				cohort: d.actor.cohort,
				rulesVersion: d.rulesVersion,
			};
			kept[slot(d)] = was;
			added = true;
		}
		return {
			...d,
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
	if (picked.length === 1 && !isOption(a, picked[0]!) && defers(picked[0]!)) return "agreed";
	if (!picked.every((p) => isOption(a, p))) return "override";
	const chosen = new Set(picked.map(label));
	const recommended = new Set(a.recommended.map(label));
	return chosen.size === recommended.size && [...chosen].every((p) => recommended.has(p)) ? "agreed" : "other-option";
}

/** The skills whose dialogs offer to accept a review's open findings, as the review checkpoint does. */
const REVIEWING = ["quest-review", "quest-iterate", "quest-advice"];

/**
 * What a question was about: a merge pick offers `/quest-merge`, a planning skill's questions are its plan whatever
 * words they use, and an acceptance names `--accept` or, in a review skill's dialog, offers `Accept`. Of the rest, a follow-up names one, and
 * others go by the words of their header, else count as scope.
 */
function category(a: Answer): DecisionCategory {
	const words = [a.header ?? "", a.question, ...a.options].join("\n");
	if (/\/quest-merge\b/.test(words)) return "merge-pick";
	if (a.skill === "quest-plan" || a.skill === "quest-import") return "plan";
	const reviewing = a.skill !== null && REVIEWING.includes(a.skill);
	if (/--accept\b/.test(words) || (reviewing && a.options.some((option) => /^accept\b/i.test(label(option)))))
		return "review-accept";
	if (/\bfollow-?ups?\b/i.test(words)) return "follow-up";
	const header = a.header ?? "";
	if (/\b(api|wire|breaking)\b/i.test(header)) return "public-api";
	if (/\b(architecture|design)\b/i.test(header)) return "architecture";
	return "scope";
}

/** Decisions of one rules version, category, and proposing seat: how many were asked, and how the maintainer answered. */
export interface DecisionRow {
	rulesVersion: string;
	category: DecisionCategory;
	role: Role;
	harness: string;
	model: string;
	effort: string;
	arm: string | null;
	cohort: string | null;
	/** The decisions asked and those made unasked, and the PRs they concern, those on no one PR left out. */
	asked: number;
	unasked: number;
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
	/**
	 * The PRs merged at least 7 days, whose escape is judged, that a decision of the row was answered on by their
	 * merge: the N of the escape rate, since a PR's escape is one outcome however many decisions it holds.
	 */
	judged: number;
	/** Those of them that a fix opened within 7 days of their merge names under `## Caused by`. */
	escaped: number;
	/** The Wilson 95% interval of `escaped / judged`; null while none were judged. */
	escape: { low: number; high: number } | null;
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

/** A PR's merge, epoch ms, and its 7-day escape as `quest usage` judges it, null while unjudged. */
export interface PullEscape {
	merged: number;
	escaped: boolean | null;
}

/**
 * The decisions rolled up by rules version, category, role, harness, model, effort, arm, and cohort, in that order.
 * `merges` gives each merged PR's escape, so a decision's later revert is read from the fixes naming its PR rather
 * than sent with it; a decision answered after its PR merged, as on a branch kept after the merge, judges nothing.
 */
export function decisionRows(decisions: DecisionRecord[], merges: Map<number, PullEscape>): DecisionRow[] {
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
			const asked = group.filter((d) => d.surfaced).length;
			const agreed = count("agreed");
			const judged = new Map<number, boolean>();
			for (const d of group) {
				const merge = d.number === null ? undefined : merges.get(d.number);
				if (merge && merge.escaped !== null && Date.parse(d.at) <= merge.merged)
					judged.set(d.number!, merge.escaped);
			}
			const escapes = [...judged.values()].filter(Boolean).length;
			return {
				rulesVersion,
				category,
				role: actor.role,
				harness: actor.harness,
				model: actor.model,
				effort: actor.effort,
				arm: actor.arm,
				cohort: actor.cohort,
				asked,
				unasked: group.length - asked,
				pulls: new Set(group.flatMap((d) => (d.number === null ? [] : [d.number]))).size,
				answered,
				agreed,
				otherOption: count("other-option"),
				override: count("override"),
				agreement: wilson(agreed, answered),
				medianAnswerMs: median(group.flatMap((d) => (d.load.answerMs === null ? [] : [d.load.answerMs]))),
				judged: judged.size,
				escaped: escapes,
				escape: wilson(escapes, judged.size),
			};
		});
}

/** Decisions of one rules version and proposing seat across categories, and the share of them surfaced. */
export interface SurfacingRow {
	rulesVersion: string;
	role: Role;
	harness: string;
	model: string;
	effort: string;
	arm: string | null;
	cohort: string | null;
	asked: number;
	unasked: number;
	/** The Wilson 95% interval of `asked / (asked + unasked)`; never null, since a row holds a decision. */
	surfaced: { low: number; high: number };
}

/**
 * The decisions rolled up by rules version, role, harness, model, effort, arm, and cohort, in that order: how many
 * were asked and made unasked. Unasked decisions are all `local-choice`, which no asked one is, so only a seat's
 * total compares how often it surfaces what it decides.
 */
export function surfacingRows(decisions: DecisionRecord[]): SurfacingRow[] {
	const groups = new Map<string, DecisionRecord[]>();
	for (const d of decisions) {
		const { role, harness, model, effort, arm, cohort } = d.actor;
		const id = JSON.stringify([d.rulesVersion, role, harness, model, effort, arm, cohort]);
		groups.set(id, [...(groups.get(id) ?? []), d]);
	}
	return [...groups]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, group]) => {
			const { rulesVersion, actor } = group[0]!;
			const asked = group.filter((d) => d.surfaced).length;
			return {
				rulesVersion,
				role: actor.role,
				harness: actor.harness,
				model: actor.model,
				effort: actor.effort,
				arm: actor.arm,
				cohort: actor.cohort,
				asked,
				unasked: group.length - asked,
				surfaced: wilson(asked, group.length)!,
			};
		});
}
