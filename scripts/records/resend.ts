// `backfill.ts resend <owner/repo>`: queue the sessions this host still holds that the ingest store never received, as
// when hooks did not recognize a repository's checkouts. The next flush builds and posts them like any queued stop. The
// store keeps one row per harness and session, so sending one twice replaces it.
import { randomUUID } from "node:crypto";
import { GitHub } from "@kixel-ai/quest-github/client";
import { readStarted } from "../../packages/cli/src/review/routing";
import { fetchPrices } from "../../packages/cli/src/telemetry/prices";
import { enqueue, transcriptStart } from "../../packages/cli/src/telemetry/queue";
import { queuedSessions, type SendDependencies } from "../../packages/cli/src/telemetry/send";
import { eachLine } from "../../packages/cli/src/telemetry/session-logs";
import {
	currentNamer,
	currentNames,
	currentStarts,
	fold,
	owners,
	type Reviewed,
	type Session,
} from "../../packages/cli/src/telemetry/sessions";
import { coverage } from "../../packages/cli/src/telemetry/tokens";
import { readFor, storeTarget } from "./reprice";

/** What to look for. */
export interface Missing {
	/** The lowercase `owner/repo` names whose sessions to resend. */
	repositories: readonly string[];
	/** Sessions active since this instant, epoch ms. */
	since: number;
}

/** One repository's missing sessions. */
export interface Resent {
	/** Stops queued, by why: `reviewing` and `advising` for a session `quest review` ran, else `other`. */
	reviewing: number;
	advising: number;
	other: number;
	/** Missing sub-agents of those, which go with them. */
	agents: number;
	/** Their list-price cost, in USD. */
	cost: number;
}

/** What the resend found, for the script to log. */
export interface ResendReport {
	repositories: Map<string, Resent>;
	/** Missing sessions left alone, by why. */
	skipped: Map<string, number>;
}

/** How many sessions one query names: two UUID-sized names each, well under the query's length limit. */
const BATCH = 500;

const UNKNOWN = "of any repository, since nothing left on this host names theirs";

const name = (s: { harness: string; id: string | null }) => `${s.harness}\0${s.id}`;

/** A headless turn's marker in its first records, and how `quest review`, or the retired `quest advise`, opens its prompts. */
const HEADLESS = /"entrypoint":"sdk-cli"|"originator":"codex_exec"/;
const ATTENDED = /"entrypoint":"|"originator":"/;
const PROMPT =
	/Read the change from these files, written with|The change under review is the branch's own, |The branch is now at [0-9a-f]{40}; the last review/;

/** Who ran a session, by its transcript: a person or an agent's harness, `quest review` or the retired `quest advise`, or unclear. */
function runner(session: Session): "writer" | "quest" | "unclear" {
	// Antigravity records neither.
	if (session.harness === "agy") return "unclear";
	let headless: boolean | null = null;
	let prompted = false;
	for (const file of session.files) {
		eachLine(file, (line) => {
			if (headless === null && ATTENDED.test(line)) headless = HEADLESS.test(line);
			prompted ||= headless === true && PROMPT.test(line);
			return headless === false || prompted ? false : undefined;
		});
		if (headless !== null) break;
	}
	return headless === false ? "writer" : prompted ? "quest" : "unclear";
}

/**
 * Find the sessions of `missing.repositories` on this host that the configured ingest server never stored, and, unless
 * `dryRun`, queue them. A session a stored review round names is sent as that PR's reviewer. Another turn `quest review`
 * or the retired `quest advise` ran is sent as advising on the branch it named, never as the PR's writer. A session whose runner, repository, or branch is unclear is left and counted.
 */
export async function resendMissing(
	deps: SendDependencies,
	missing: Missing,
	{ dryRun = false } = {},
): Promise<ResendReport> {
	const { target, url } = storeTarget(deps.env, "resend");
	const served = await coverage(target, deps.fetch)();
	for (const repository of missing.repositories)
		if (!served.has(repository)) throw new Error(`${url} does not serve ${repository}`);
	const prices = await fetchPrices(deps, target, console.error);
	const exported = await deps.sessions(prices, new Date(missing.since));
	if (exported === null) throw new Error("token-max is not installed, so no record can be priced");
	// A clone may still name a repository from before its rename, as the flush that sends these resolves.
	const current = currentNamer(new GitHub(deps.github()), [], async () => served);
	const listed = await currentNames(current, exported);

	const local = fold(listed).kept.filter((s): s is Session & { id: string } => s.host === null && s.id !== null);
	const stored = new Set<string>();
	const rounds = new Map<string, { repository: string; number: number }>();
	for (let at = 0; at < local.length; at += BATCH) {
		const batch = local.slice(at, at + BATCH);
		for (const row of await readFor(deps, batch, (keys) => `SELECT harness, session FROM sessions FINAL WHERE ${keys}`))
			stored.add(`${row("harness")}\0${row("session")}`);
		for (const row of await readFor(
			deps,
			batch,
			(
				keys,
			) => `SELECT harness, session, argMax(repository, round) AS repository, toString(argMax(number, round)) AS number
FROM review_rounds FINAL WHERE ${keys} GROUP BY harness, session`,
		))
			rounds.set(`${row("harness")}\0${row("session")}`, {
				repository: row("repository"),
				number: Number(row("number")),
			});
	}

	const report: ResendReport = { repositories: new Map(), skipped: new Map() };
	const skip = (why: string) => void report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
	const known = owners(
		listed,
		await currentStarts(current, listed, (harness, session) => readStarted(deps.env, harness, session)),
	);
	const queued = queuedSessions(deps.env);
	const wanted = new Set(missing.repositories);
	const byId = new Map(local.map((s) => [name(s), s]));
	const sending = new Map<string, Resent>();
	const agents: (typeof local)[number][] = [];
	for (const s of local) {
		if (stored.has(name(s)) || queued.has(name(s))) continue;
		const round = rounds.get(name(s));
		const names = round ? [round.repository] : known(s);
		// Claude Code's sub-agents queue no stop of their own: a parent's upload brings them.
		if (s.harness === "claude" && s.parent !== null) {
			agents.push(s);
			continue;
		}
		if (names === null) {
			skip(UNKNOWN);
			continue;
		}
		if (!names.some((each) => wanted.has(each))) continue;
		if (names.length > 1) {
			skip("in a checkout of several repositories");
			continue;
		}
		let start: number | null;
		let ran: ReturnType<typeof runner>;
		try {
			start = s.files.length ? transcriptStart(s.harness, s.files[0]!) : null;
			ran = round ? "quest" : runner(s);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			skip("whose transcript is gone");
			continue;
		}
		const branch = [...s.branches].sort((a, b) => b.last - a.last)[0]?.name;
		if (start === null || ran === "unclear" || (ran === "quest" && !round && branch === undefined)) {
			skip("that name no writer, review round, or branch");
			continue;
		}
		const repository = names[0]!;
		const role = ran === "writer" ? "other" : round ? "reviewing" : "advising";
		const reviewed: Reviewed | undefined =
			role === "other"
				? undefined
				: {
						pull: round ? `https://github.com/${repository}/pull/${round.number}` : null,
						branch: branch ?? `pull/${round!.number}`,
						role,
					};
		const total = report.repositories.get(repository) ?? {
			reviewing: 0,
			advising: 0,
			other: 0,
			agents: 0,
			cost: 0,
		};
		total[role]++;
		total.cost += s.cost;
		report.repositories.set(repository, total);
		sending.set(name(s), total);
		if (!dryRun)
			enqueue(deps.env, {
				harness: s.harness,
				session: s.id,
				start,
				queued: randomUUID(),
				url,
				root: s.cwd ?? "",
				origin: repository,
				prefix: "",
				...(reviewed && { reviewed }),
			});
	}
	for (const s of agents) {
		// Bounded by the sessions' count, so a cycle in recorded lineage cannot loop.
		let at: Session | undefined = s;
		for (let depth = 0; at && !sending.has(name(at)) && depth < local.length; depth++)
			at = at.parent === null ? undefined : byId.get(`${at.harness}\0${at.parent}`);
		const total = at && sending.get(name(at));
		if (total) {
			total.agents++;
			total.cost += s.cost;
			continue;
		}
		const names = known(s);
		if (names === null) skip(UNKNOWN);
		else if (names.some((each) => wanted.has(each))) skip("of the repositories spawned by a session not sent");
	}
	return report;
}

/** The report's lines, for a log. */
export function resendLines(report: ResendReport, dryRun: boolean): string[] {
	const lines = [...report.repositories].map(
		([repository, { reviewing, advising, other, agents, cost }]) =>
			`${dryRun ? "would send" : "queued"} ${reviewing + advising + other} missing sessions of ${repository} ` +
			`(${reviewing} reviewing, ${advising} advising, ${other} other) with ${agents} sub-agents, $${cost.toFixed(2)} at list price`,
	);
	if (lines.length === 0) lines.push("no missing sessions to send");
	return [...lines, ...[...report.skipped].map(([why, count]) => `left ${count} missing sessions ${why}`)];
}
