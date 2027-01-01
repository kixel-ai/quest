// Each session's record, as the stop hook sends it: the branches it reached, its role, spend, and waits. The server names
// the PRs those branches head, since a PR may open only after its session was sent.
import { branchQuest } from "@kixel-ai/quest-core/doc";
import { PLANNING } from "@kixel-ai/quest-core/pr-policy";
import type { GatedRun, Role, Routing, SessionRecord, SessionWait } from "@kixel-ai/quest-core/record";
import type { LoggedWait } from "../pr/waits";
import type { ReachedBranch, Started } from "../review/routing";
import { claudeResumeLineage } from "./session-logs";
import type { Pins, Session } from "./sessions";

/** What the records are built from. */
interface RecordInput {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** Every session read, each once, since those not emitted still count for lineage and waits. */
	sessions: Session[];
	/** The sessions to build records for. */
	emit: Set<Session>;
	/** The repositories a session's checkout pushes to, or null when unknown. */
	known: (session: Session) => string[] | null;
	/** The sessions `quest review` started, whose branch and role stand over every inference below. */
	pins?: Pins;
	/** The waits and gate runs logged on this host, which only its own sessions (host null) are given. */
	waits: LoggedWait[];
	/** The window's start, epoch ms: a wait that ended before it is left out. */
	since: number;
	/** What `quest` routed a session for, as the host that ran it kept it, or null; by default, none. */
	routing?: (session: Session) => Routing | null;
	/** The role `quest records route --role` kept for a session, or null; by default, none. */
	role?: (session: Session) => Role | null;
	/** The version of the `quest` whose rules a session ran under; by default, `unknown`. */
	rulesVersion?: (session: Session) => string;
	/** Where a session started, or null when its start is unknown. */
	started?: (session: Session) => Started | null;
}

const id = (harness: string, session: string) => `${harness}\0${session}`;
const iso = (ms: number) => new Date(ms).toISOString();

/** The number of the PR at `url` when it is one of `repository`, else null. */
function pullIn(repository: string, url: string): number | null {
	const prefix = `https://github.com/${repository}/pull/`;
	const number = url.toLowerCase().startsWith(prefix) ? url.slice(prefix.length) : "";
	return /^[1-9]\d*$/.test(number) ? Number(number) : null;
}

/** Build the record of each session in `emit`. Only local sessions supply waits. */
export function buildRecords(input: RecordInput): Map<Session, SessionRecord> {
	const named = input.sessions.filter((s): s is Session & { id: string } => s.id !== null);
	const byId = new Map(named.map((s) => [id(s.harness, s.id), s]));
	const parentOf = (s: Session) => (s.parent === null ? undefined : byId.get(id(s.harness, s.parent)));
	const pinOf = (s: Session) => (s.id === null ? undefined : input.pins?.get(id(s.harness, s.id)));
	const startOf = (s: Session) => input.started?.(s) ?? null;
	const branchOf = (s: Session): string | null => {
		const start = startOf(s);
		return pinOf(s)?.branch ?? reachedBranches(s, start)[0]?.name ?? start?.branch ?? null;
	};
	// A role the session kept itself counts below a review's, so a writer that runs its own review stays a writer.
	const explicitRole = (s: Session): Role | null =>
		pinOf(s)?.role ?? (s.review ? "reviewing" : (input.role?.(s) ?? null));
	const roleOf = (s: Session, depth = 0): Role => {
		const explicit = explicitRole(s);
		if (explicit) return explicit;
		const parent = parentOf(s);
		// A sub-agent with no role of its own works for its parent, unless that parent hands out whole PRs. Bounded by the
		// sessions' count, so a cycle in recorded lineage cannot loop.
		if (parent && depth < input.sessions.length) {
			const inherited = roleOf(parent, depth + 1);
			if (inherited !== "coordinating") return inherited;
		}
		const branch = branchOf(s);
		if (branch && PLANNING.test(branch)) return "planning";
		return branch?.startsWith("quest/") ? "implementing" : "interactive";
	};

	const waits = assignWaits(named, input.waits, parentOf, input.since);
	const records = new Map<Session, SessionRecord>();
	for (const s of input.sessions) {
		if (!input.emit.has(s)) continue;
		const branch = branchOf(s);
		const pin = pinOf(s);
		const reviewed = pin?.pull ? pullIn(input.repository, pin.pull) : null;
		const logged = waits.get(s) ?? [];
		const timed: SessionWait[] | null =
			s.host !== null
				? null
				: logged
						.flatMap(timedWaits)
						.filter((w) => Date.parse(w.end) >= input.since)
						.map((w) => ({ ...w, start: iso(Math.max(Date.parse(w.start), input.since)) }))
						.sort((a, b) => a.start.localeCompare(b.start));
		const gated: GatedRun[] = logged.flatMap((w) =>
			w.kind === "gate" ? [{ command: w.command, start: w.start, admitted: w.admitted, end: w.end, cpu: w.cpu }] : [],
		);
		const resumeLineage = claudeResumeLineage(s);
		records.set(s, {
			harness: s.harness,
			session: s.id,
			parent: s.parent,
			...(resumeLineage && { resumeLineage }),
			repository: input.repository,
			branch,
			quest: branch?.startsWith("quest/") ? branchQuest(branch) : null,
			pulls: reviewed === null ? [] : [reviewed],
			reachedBranches: sentBranches(s, input.repository, input.known(s), pin, startOf(s)),
			role: roleOf(s),
			roleExplicit: explicitRole(s) !== null,
			...spendOf(s),
			start: iso(s.start),
			end: iso(s.end),
			waits: timed,
			gated: s.host === null ? gated : null,
			// Quest samples no shell calls; the field holds older senders' measurements.
			shell: null,
			split: null,
			routing: input.routing?.(s) ?? null,
			rulesVersion: input.rulesVersion?.(s) ?? "unknown",
		});
	}
	return records;
}

/**
 * The branches the server matches `session` to a PR by, once for each repository in `known`: those it reached, latest
 * first, then the one it started on unless it is among them. The server prefers the branch left last, then the one
 * listed first.
 *
 * A branch taken with its PR heads that one alone, so it is left out when the PR is in another repository. A review
 * that recorded on no PR counts first on the branch it reviewed, and only from where its checkout pushes: a stranger
 * fork's PR of the same name is one the review skipped.
 */
function sentBranches(
	session: Session,
	repository: string,
	known: string[] | null,
	pin: ReturnType<Pins["get"]>,
	start: Started | null,
): NonNullable<SessionRecord["reachedBranches"]> {
	const at = (name: string, first: number, last: number, repositories: string[], pull: number | null = null) =>
		repositories.map((headRepository) => ({ name, first: iso(first), last: iso(last), headRepository, pull }));
	// It was on the branch it started on from its start, however late that branch was noted.
	const reached = reachedBranches(session, start).map((b) =>
		b.name === start?.branch ? { ...b, first: Math.min(b.first, session.start) } : b,
	);
	const pinned = pin && pin.pull === null ? pin : null;
	const last = Math.max(session.end, ...reached.map((b) => b.last));
	const others = [
		...reached,
		...(start?.branch && !reached.some((b) => b.name === start.branch)
			? [{ name: start.branch, first: session.start, last: session.start }]
			: []),
	].filter((b) => b.name !== pinned?.branch);
	return [
		...(pinned ? at(pinned.branch, session.start, last, [pinned.pushed]) : []),
		// Another repository may use the same branch name, so one counts only where its repository is known.
		...others.flatMap((b: ReachedBranch) => {
			if (known === null) return [];
			if (b.pull === undefined) return at(b.name, b.first, b.last, known);
			const pull = pullIn(repository, b.pull);
			return pull === null ? [] : at(b.name, b.first, b.last, known.slice(0, 1), pull);
		}),
	];
}

/** A record's pricing and token fields, as token-max priced `s`. */
export function spendOf(s: Session): Pick<SessionRecord, "models" | "catalogRevision" | "cost" | "complete"> {
	return {
		...(s.catalogRevision === undefined ? {} : { catalogRevision: s.catalogRevision }),
		models: s.models.map((m) => ({
			model: m.model,
			effort: m.effort,
			input: m.input,
			cacheWrite: m.cacheWrite,
			cacheRead: m.cacheRead,
			output: m.output,
			cost: m.cost,
			complete: m.complete,
			...(m.unpricedCodes === undefined ? {} : { unpricedCodes: m.unpricedCodes }),
		})),
		cost: s.cost,
		complete: s.complete,
	};
}

/** Whether `record`'s cost is exact, as the store's `cost_complete` reads it: no request or model went unpriced. */
export const priced = (record: Pick<SessionRecord, "models" | "complete">): boolean =>
	record.complete && record.models.every((m) => m.complete);

/** The waits a logged line times: a gate run's queue until its admission, and its run from then. */
function timedWaits(w: LoggedWait): SessionWait[] {
	if (w.kind !== "gate") return [{ kind: w.kind, start: w.start, end: w.end, until: w.until }];
	const queued: SessionWait = { kind: "gate-queue", start: w.start, end: w.admitted ?? w.end, until: null };
	return w.admitted === null ? [queued] : [queued, { kind: "gate-run", start: w.admitted, end: w.end, until: null }];
}

/**
 * The branches `session` reached, latest first: those its transcript named with those its kept start noted, which a
 * Codex rollout, naming only the branch it started on, otherwise misses.
 */
function reachedBranches(session: Session, start: Started | null): ReachedBranch[] {
	const merged = new Map<string, ReachedBranch>(session.branches.map((b) => [b.name, b]));
	for (const b of start?.branches ?? []) {
		const named = merged.get(b.name);
		merged.set(b.name, named ? { ...b, first: Math.min(named.first, b.first), last: Math.max(named.last, b.last) } : b);
	}
	return [...merged.values()].sort((a, b) => b.last - a.last);
}

/**
 * Each logged wait's session on this host. A wait names the sessions in its command's environment; where it names
 * several, as when one harness started the other, the innermost is the one that started last. A Claude sub-agent's
 * commands carry its parent's ID, so a wait goes to the one sub-agent of it running then in the wait's directory,
 * the deepest checkout matching, and stays with the parent when none or several match.
 */
function assignWaits(
	sessions: (Session & { id: string })[],
	logged: LoggedWait[],
	parentOf: (s: Session) => Session | undefined,
	since: number,
): Map<Session, LoggedWait[]> {
	const local = sessions.filter((s) => s.host === null);
	const byId = new Map(local.map((s) => [id(s.harness, s.id), s]));
	const assigned = new Map<Session, LoggedWait[]>();
	for (const wait of logged) {
		const start = Date.parse(wait.start);
		const end = Date.parse(wait.end);
		// A session's start is its first request in the window, so before the window no start orders a wait: any
		// session it names may own it, and a sub-agent owns it by running at any point of it.
		const clipped = start < since;
		const named = wait.sessions.flatMap((n) => byId.get(id(n.harness, n.session)) ?? []);
		const owner = named.filter((s) => clipped || s.start <= start).sort((a, b) => b.start - a.start)[0];
		if (!owner) continue;
		const inside = (dir: string | null) =>
			dir !== null && (wait.directory === dir || wait.directory.startsWith(dir.endsWith("/") ? dir : `${dir}/`));
		const running = local.filter(
			(s) =>
				s.harness === "claude" &&
				parentOf(s) === owner &&
				(clipped ? s.start <= end : s.start <= start) &&
				start <= s.end &&
				inside(s.cwd),
		);
		const depth = Math.max(-1, ...running.map((s) => s.cwd!.length));
		const deepest = running.filter((s) => s.cwd!.length === depth);
		// A parent waits on its foreground sub-agent, so the one sub-agent running there is the waiter.
		const target = deepest.length === 1 ? deepest[0]! : owner;
		assigned.set(target, [...(assigned.get(target) ?? []), wait]);
	}
	return assigned;
}
