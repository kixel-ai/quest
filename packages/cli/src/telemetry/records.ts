// Each session's record, as the stop hook sends it: its PRs, role, spend, and waits.
import {
	branchQuest,
	type GatedRun,
	type Role,
	type Routing,
	type SessionRecord,
	type SessionWait,
} from "@kixel-ai/quest-core";
import type { LoggedWait } from "../pr/waits";
import { checkoutRoot } from "../quest/rules";
import type { Started } from "../review/routing";
import type { Pins, Pull, Session } from "./sessions";
import { type TranscriptFacts, transcriptFacts } from "./transcript";

/** The role the first role-bearing quest skill a session ran gives it; a skill not listed gives none. Retired skills stay while transcripts still run them. */
const SKILL_ROLES: Record<string, Role> = {
	"quest-plan": "planning",
	"quest-recurring": "planning",
	"quest-import": "planning",
	"quest-grill": "planning",
	"quest-delete": "planning",
	"quest-export": "planning",
	"quest-start": "implementing",
	"quest-iterate": "iterating",
	"quest-review": "reviewing",
	"quest-advice": "advising",
	"quest-advise": "advising",
	"quest-merge": "merging",
	"quest-complete": "merging",
	"quest-run": "coordinating",
	"quest-finish": "coordinating",
	"quest-yolo": "coordinating",
	"quest-back": "coordinating",
	"quest-spawn": "coordinating",
};

/** Coordinators can run one review while managing several unrelated workers. */
export function coordinates(facts: TranscriptFacts): boolean {
	return facts.delegated || facts.skills.some((name) => SKILL_ROLES[name] === "coordinating");
}

/** Branch prefixes of the skills whose PRs plan quests. */
const PLANNING = ["quest-plan/", "quest-recurring/", "quest-import/"];

/** What the records are built from. */
export interface RecordInput {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** The sessions to build records for, each once. */
	sessions: Session[];
	/** The PR each session's own branch heads, from `attribute`. */
	own: Map<Session, Pull>;
	/** A command target only applies when no branch or child PR accounts for the work. */
	commandOwn?: Map<Session, Pull>;
	/** Transcript facts shared with command attribution. */
	factsOf?: (session: Session) => TranscriptFacts | null;
	/** The repositories a session is known to be in, or null when unknown. */
	known?: (session: Session) => string[] | null;
	/** The sessions `quest review` started, whose branch and role stand over every inference below. */
	pins?: Pins;
	/** Session IDs a PR's review record names as reviewers. */
	reviewers: Set<string>;
	/** The waits and gate runs logged on this host, which only its own sessions (host null) are given. */
	waits: LoggedWait[];
	/** The sessions to build records for; by default, those on a PR. Every session still counts for lineage. */
	emit?: Set<Session>;
	/** The window's start, epoch ms: a person's wait that ended before it, like a logged one, is left out. */
	since: number;
	/** What `quest` routed a session for, as the host that ran it kept it, or null; by default, none. */
	routing?: (session: Session) => Routing | null;
	/** The version of the `quest` whose rules a session ran under; by default, `unknown`. */
	rulesVersion?: (session: Session) => string;
	/** Where a session started, or null when its start is unknown. */
	started?: (session: Session) => Started | null;
}

const id = (harness: string, session: string) => `${harness}\0${session}`;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Emit requested sessions or those attributed to a PR. Pins and reached branches win, then the PRs of
 * descendants, then an unambiguous command target, then inherited PRs. Loaded skills take precedence
 * over workflow commands because a writer can run a review and a reviewer can take an iteration hold.
 * Only local sessions supply transcripts and waits.
 */
export function buildRecords(input: RecordInput): Map<Session, SessionRecord> {
	const named = input.sessions.filter((s): s is Session & { id: string } => s.id !== null);
	const byId = new Map(named.map((s) => [id(s.harness, s.id), s]));
	const children = new Map<Session, Session[]>();
	for (const s of input.sessions) {
		const parent = s.parent === null ? undefined : byId.get(id(s.harness, s.parent));
		if (parent && parent !== s) children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const parentOf = (s: Session) => (s.parent === null ? undefined : byId.get(id(s.harness, s.parent)));
	const pinOf = (s: Session) => (s.id === null ? undefined : input.pins?.get(id(s.harness, s.id)));
	// The branch it reached last, as its transcript or kept start names it, else the one it started on.
	const lastBranch = (s: Session) => {
		const start = input.started?.(s) ?? null;
		return reachedBranches(s, start)[0]?.name ?? start?.branch ?? null;
	};

	// Another host's directories cannot be looked up here, so its sessions compare their exact directories.
	const rootOf = (s: Session) => (s.cwd === null ? null : s.host === null ? checkoutRoot(s.cwd) : s.cwd);
	// Whether a chain of ancestors in this session's checkout reaches one `quest review` queued, so a grandchild keeps its
	// PR as a child does. Bounded by the sessions' count, so a cycle in recorded lineage cannot loop.
	const inReview = (s: Session, depth = 0): boolean => {
		const parent = parentOf(s);
		const root = rootOf(s);
		if (!parent || root === null || root !== rootOf(parent) || depth >= input.sessions.length) return false;
		return pinOf(parent)?.role !== undefined || inReview(parent, depth + 1);
	};
	// A review child inherits the queued target even when its checkout heads a different PR.
	const ownOf = (s: Session) => (inReview(s) ? undefined : input.own.get(s));
	const commandOf = (s: Session) => (inReview(s) ? undefined : input.commandOwn?.get(s));
	const descendants = (s: Session, seen = new Set<Session>()): Pull[] => {
		seen.add(s);
		return (children.get(s) ?? []).flatMap((child) => {
			if (seen.has(child)) return [];
			const below = descendants(child, seen);
			const own = ownOf(child) ?? (below.length ? undefined : commandOf(child));
			return own ? [own, ...below] : below;
		});
	};
	// Bounded by the sessions' count, so a cycle in recorded lineage cannot loop.
	const pullsOf = (s: Session, depth = 0): { pulls: Pull[]; via: "own" | "parent" | "children" | "none" } => {
		const own = ownOf(s);
		if (own) return { pulls: [own], via: "own" };
		const found = descendants(s);
		if (found.length) {
			const unique = [...new Map(found.map((p) => [p.number, p])).values()].sort((a, b) => a.number - b.number);
			return { pulls: unique, via: "children" };
		}
		const command = commandOf(s);
		if (command) return { pulls: [command], via: "own" };
		const parent = parentOf(s);
		if (parent && depth < input.sessions.length) {
			// A session known to be in another repository keeps out of its parent's PRs, as a sub-agent in another
			// checkout does. One anywhere in the checkout `quest review` ran in keeps the PR it reviewed, a fork's included.
			const known = input.known?.(s) ?? null;
			const inherited = pullsOf(parent, depth + 1).pulls.filter(
				(p) => known === null || inReview(s) || (p.repository !== null && known.includes(p.repository)),
			);
			if (inherited.length) return { pulls: inherited, via: "parent" };
		}
		return { pulls: [], via: "none" };
	};

	const factsOf = input.factsOf ?? sessionFacts();
	const roleOf = (s: Session, depth = 0): Role => {
		const pinned = pinOf(s)?.role;
		if (pinned) return pinned;
		if (s.review || (s.id !== null && input.reviewers.has(s.id))) return "reviewing";
		const facts = factsOf(s);
		const skills = facts?.skills ?? [];
		const fromSkill = skills.map((name) => SKILL_ROLES[name]).find((role): role is Role => role !== undefined);
		if (fromSkill) return fromSkill;
		const own = ownOf(s);
		const parent = parentOf(s);
		// A sub-agent with no skill of its own works for its parent, unless that parent hands out whole PRs.
		if (parent && depth < input.sessions.length) {
			const inherited = roleOf(parent, depth + 1);
			if (inherited !== "coordinating") return inherited;
		}
		const branch = own?.branch ?? pinOf(s)?.branch ?? lastBranch(s);
		if (branch && PLANNING.some((prefix) => branch.startsWith(prefix))) return "planning";
		// A brainstorm delegates its second source, not work.
		const delegated = facts?.delegated && !skills.includes("quest-brainstorm");
		if (!own && (pullsOf(s).via === "children" || (delegated && !branch?.startsWith("quest/")))) return "coordinating";
		const commands = facts?.commands;
		if (commands?.includes("start")) return "implementing";
		if (commands?.includes("iterate")) return "iterating";
		if (commands?.length) return own && s.start < own.created ? "implementing" : "reviewing";
		if (skills.includes("quest-brainstorm")) return own && s.start < own.created ? "implementing" : "planning";
		if (own) return s.start < own.created ? "implementing" : "iterating";
		if (branch?.startsWith("quest/")) return "implementing";
		return "interactive";
	};

	const waits = assignWaits(named, input.waits, parentOf, input.since);
	const records = new Map<Session, SessionRecord>();
	for (const s of input.sessions) {
		const { pulls, via } = pullsOf(s);
		if (input.emit ? !input.emit.has(s) : pulls.length === 0) continue;
		const own = ownOf(s);
		const branch =
			own?.branch ??
			pinOf(s)?.branch ??
			(via === "none" ? lastBranch(s) : pulls.length === 1 ? pulls[0]!.branch : null);
		const facts = factsOf(s);
		// Antigravity names no session in its commands' environment, so its waits stay unknown.
		const local = s.harness === "agy" ? null : facts;
		const person: SessionWait[] = (local?.questions ?? [])
			.filter((q) => q.blocking)
			.map((q) => ({
				kind: "person",
				start: iso(q.start),
				end: iso(q.end),
				until: null,
			}));
		const logged = waits.get(s) ?? [];
		const timed: SessionWait[] | null =
			local === null
				? null
				: [...logged.flatMap(timedWaits), ...person]
						.filter((w) => Date.parse(w.end) >= input.since)
						.map((w) => ({ ...w, start: iso(Math.max(Date.parse(w.start), input.since)) }))
						.sort((a, b) => a.start.localeCompare(b.start));
		const turns = facts?.turns
			.filter((t) => t.end > input.since)
			.map((t) => ({ start: iso(Math.max(t.start, input.since)), end: iso(t.end) }));
		const gated: GatedRun[] = logged.flatMap((w) =>
			w.kind === "gate" ? [{ command: w.command, start: w.start, admitted: w.admitted, end: w.end, cpu: w.cpu }] : [],
		);
		records.set(s, {
			harness: s.harness,
			session: s.id,
			parent: s.parent,
			repository: input.repository,
			branch,
			quest: branch?.startsWith("quest/") ? branchQuest(branch) : null,
			pulls: pulls.map((p) => p.number),
			role: roleOf(s),
			...(pinOf(s)?.breakerVerdict && { breakerVerdict: pinOf(s)!.breakerVerdict }),
			...spendOf(s),
			start: iso(s.start),
			end: iso(s.end),
			waits: timed,
			...(local?.emptyPolls && { emptyPolls: local.emptyPolls }),
			...(turns?.length ? { turns } : {}),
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

/** Read each local transcript once across attribution and record building. */
export function sessionFacts() {
	const facts = new Map<Session, TranscriptFacts | null>();
	return (s: Session): TranscriptFacts | null => {
		if (s.host !== null) return null;
		if (!facts.has(s)) facts.set(s, readFacts(s));
		return facts.get(s)!;
	};
}

/**
 * A local session's transcript facts, or null when they cannot be read: a file deleted since token-max read it, or
 * one with lines token-max could not read either, whose cost is already a lower bound. Any other failure is a shape
 * quest does not know, and throws.
 */
function readFacts(s: Session): TranscriptFacts | null {
	try {
		return transcriptFacts(s.harness, s.files, s);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || s.skippedLines > 0) return null;
		throw error;
	}
}

/**
 * The branches `session` reached, latest first: those its transcript named with those its kept start noted, which a
 * Codex rollout, naming only the branch it started on, otherwise misses.
 */
export function reachedBranches(session: Session, start: Started | null): Session["branches"] {
	const merged = new Map(session.branches.map((b) => [b.name, b]));
	for (const b of start?.branches ?? []) {
		const named = merged.get(b.name);
		merged.set(
			b.name,
			named ? { name: b.name, first: Math.min(named.first, b.first), last: Math.max(named.last, b.last) } : b,
		);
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
