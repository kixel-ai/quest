// Rank ready work without mistaking epic membership for downstream work.

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { branchQuest, type Doc, entries, pending, permanent, SCHEDULED, treeIndex } from "./doc";
import type { Repository } from "./forge";
import { type Evidence, evidenceFound, type Ref, references } from "./liveness";
import { handBackItems } from "./pr-body";
import { ready, treeOrder } from "./ready";
import { check, formatFinding, ROOT } from "./rules";
import {
	action,
	decision,
	onMaintainer,
	prose,
	standingWaits,
	type Wait,
	type WaitItem,
	waitItems,
	waitProblem,
} from "./waiting";

/** What `quest unblocked --json` prints of each quest, before what runs it. */
export const rankedQuest = s.object({
	path: s.string(),
	/** Distinct transitive dependents; other prerequisites may still remain. */
	dependents: s.number(),
});

export type RankedQuest = Infer<typeof rankedQuest>;

/**
 * How much finishing a quest matters: the milestone its subtree belongs to, and
 * its distinct transitive dependents. Validates the graph and document
 * structure; callers validate filesystem links.
 */
interface Ranking {
	/** The rank of the root's child that holds `path`, lowest first; the root itself sorts last. */
	priority(path: string): number;
	/** Distinct transitive dependents of `path`, excluding epic membership and milestones, including what an epic requiring it holds back. */
	impact(path: string): number;
}

/** Rank `docs`' quests by milestone, then downstream impact. */
function ranking(docs: Doc[], shared = treeIndex(docs)): Ranking {
	const findings = check(docs, () => true, shared);
	if (findings.length > 0) throw new Error(findings.map(formatFinding).join("\n"));

	const byPath = shared.byPath;
	const reverse = new Map<string, { path: string; structural: boolean }[]>();
	const depend = (target: string, path: string, structural: boolean) => {
		const dependents = reverse.get(target) ?? [];
		dependents.push({ path, structural });
		reverse.set(target, dependents);
	};
	for (const doc of docs) {
		// An epic's `Required` holds back everything under it, so each of those
		// quests depends on its blockers, milestones' included.
		for (const target of shared.gates(doc)) depend(target, doc.path, false);
		for (const child of shared.children(doc)) depend(child.path, doc.path, true);
	}

	// Assign the root's subtrees their priority before scoring. In particular,
	// many later-milestone dependents cannot promote a later candidate.
	const priority = new Map<string, number>();
	const assign = (path: string, rank: number) => {
		if (priority.has(path)) return;
		priority.set(path, rank);
		const doc = byPath.get(path);
		if (doc) for (const child of shared.children(doc)) assign(child.path, rank);
	};
	const root = byPath.get(ROOT);
	if (root) {
		shared.children(root).forEach((child, index) => {
			assign(child.path, index);
		});
	}

	const impact = (path: string): number => {
		const visited = new Set([path]);
		const dependents = new Set<string>();
		const pending = [path];
		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			for (const edge of reverse.get(next) ?? []) {
				if (!edge.structural && !permanent(edge.path) && edge.path !== path) dependents.add(edge.path);
				// Membership does not score, but traversing it lets a real
				// dependency on an epic reach that epic's remaining work.
				if (visited.has(edge.path)) continue;
				visited.add(edge.path);
				pending.push(edge.path);
			}
		}
		return dependents.size;
	};

	return { priority: (path) => priority.get(path) ?? Infinity, impact };
}

/**
 * The quests ready on `today`, a `YYYY-MM-DD` date, that neither they nor an
 * epic above them wait on under `## Waiting`: milestone order, descending
 * downstream impact, then existing ready order. Readiness and impact are local
 * facts, independent of claims or whether an outside condition has cleared.
 */
export function unblocked(docs: Doc[], today: string): RankedQuest[] {
	const shared = treeIndex(docs);
	const rank = ranking(docs, shared);
	const byPath = shared.byPath;
	return ready(docs, today)
		.filter((path) => standingWaits(shared, byPath.get(path)!).length === 0)
		.map((path) => ({ path, dependents: rank.impact(path) }))
		.sort((a, b) => rank.priority(a.path) - rank.priority(b.path) || b.dependents - a.dependents);
}

export const gate = s.object({
	/** Quests stalled by this section's waits and nothing else. */
	alone: s.number(),
	/** Quests stalled by this section's waits together with other sections'. */
	jointly: s.number(),
});

/** The blocked quests one document's `## Waiting` section holds back. */
export type Gate = Infer<typeof gate>;

/**
 * Every document whose own `## Waiting` section stalls a blocked quest, in
 * tree order. A dependent is stalled when it has no future `Scheduled` date or
 * `## Waiting` item of its own or on an epic above it, and every open quest
 * its `Required` entries name is ready but held back by a wait on it or an
 * epic above it, so nobody can move it until those waits clear. Whether the
 * held quest has work left beyond its waits is not something the tree records.
 * It counts `alone` for the one section holding all of those waits, else
 * `jointly` for each. An epic blocker's own README is not counted as work
 * while it holds quests. Validates the tree first, as `unblocked` does.
 */
export function gating(docs: Doc[], today: string): ({ path: string } & Gate)[] {
	ranking(docs);
	return stalled(docs, today);
}

function stalled(docs: Doc[], today: string): ({ path: string } & Gate)[] {
	const shared = treeIndex(docs);
	const byPath = shared.byPath;
	const startable = new Set(ready(docs, today));
	const own = (doc: Doc) => waitItems(doc).length > 0;
	// The sections whose waits hold `path` back, or null when other work does.
	const holders = (path: string): string[] | null => {
		const doc = byPath.get(path)!;
		if (!startable.has(path)) return null;
		const found = [doc, ...shared.ancestors(path)].filter(own).map((d) => d.path);
		return found.length > 0 ? found : null;
	};
	const openDescendants = new Map<string, string[]>();
	const descendants = (doc: Doc): string[] => {
		const cached = openDescendants.get(doc.path);
		if (cached !== undefined) return cached;
		const found: string[] = [];
		for (const child of shared.children(doc)) {
			if (shared.isEpic(child)) found.push(...descendants(child));
			else found.push(child.path);
		}
		openDescendants.set(doc.path, found);
		return found;
	};
	const counts = new Map<string, Gate>();
	for (const doc of docs) {
		if (shared.isEpic(doc) || startable.has(doc.path)) continue;
		const above = [doc, ...shared.ancestors(doc.path)];
		if (above.some((d) => own(d) || entries(d, SCHEDULED).some((entry) => pending(entry, today)))) continue;
		const sections = new Set<string>();
		const blocked = shared.gates(doc).some((target) => {
			const epic = byPath.get(target)!;
			const open = shared.isEpic(epic) ? descendants(epic) : [target];
			return open.some((path) => {
				const found = holders(path);
				found?.forEach((section) => {
					sections.add(section);
				});
				return found === null;
			});
		});
		if (blocked || sections.size === 0) continue;
		for (const section of sections) {
			const gate = counts.get(section) ?? { alone: 0, jointly: 0 };
			if (sections.size === 1) gate.alone++;
			else gate.jointly++;
			counts.set(section, gate);
		}
	}
	return treeOrder(docs).flatMap((path) => {
		const gate = counts.get(path);
		return gate === undefined ? [] : [{ path, ...gate }];
	});
}

/** An open draft PR, as `quest waiting` reads its hand-back. */
export interface Draft {
	url: string;
	/** Its head branch, which names the quest it carries when it is a claim. */
	branch: string;
	body: string;
}

const checked = { evidence: s.optional(s.array(evidenceFound)) };

/** The schema of a {@link CheckedWait}. */
export const checkedWait = s.union(
	s.object({ ...prose.shape, ...checked }),
	s.object({ ...decision.shape, ...checked }),
	s.object({ ...action.shape, ...checked }),
);

/** What `quest waiting --json` prints of each entry, before its hosts. */
export const waitingQuest = s.object({
	/** The quest, or the one the draft carries; `null` for a draft that carries none. */
	path: s.nullable(s.string()),
	/** The draft's URL, or `null` for a quest's own section. */
	pr: s.nullable(s.string()),
	/** Distinct transitive dependents, as `quest unblocked` counts them. */
	dependents: s.number(),
	/** No `Required` entry or future `Scheduled` date remains on it or an epic above it, so clearing its waits lets the work go on. */
	ready: s.boolean,
	/** The blocked quests its own `## Waiting` section holds back, as `gating` counts them. */
	gates: gate,
	waits: s.array(checkedWait),
	/** A draft's malformed choice lists, which made their items prose; a quest's are `quest check`'s, so it has none. */
	problems: s.array(waitProblem),
});

/** A quest with a `## Waiting` section, or a draft PR handed back, as `quest waiting` lists it. */
export type WaitingQuest = Infer<typeof waitingQuest>;

/** A wait, with the evidence `WaitingOptions.check` found when it ran. */
export type CheckedWait = Wait & { evidence?: Evidence[] };

/** How `waiting` checks each kept wait's references. */
interface WaitingCheck {
	/** The repository a bare `#12` names; null leaves bare numbers unread. */
	repository: Repository | null;
	/** The evidence against one wait's references; a draft's include the quest paths it names. */
	evidence(refs: Ref[]): Evidence[];
}

/** What `waiting` reads beyond the tree, and which items it keeps. */
interface WaitingOptions {
	/** The open drafts to read hand-backs from. */
	drafts?: Draft[];
	/** Keep only the maintainer's items. */
	maintainer?: boolean;
	/** `false` drops `Maintainer (PC):` items, for a session away from the maintainer's computers. */
	pc?: boolean;
	/** Keep at most this many entries. */
	limit?: number;
	/** Check the kept waits' references, adding `evidence` to each. */
	check?: WaitingCheck;
}

/**
 * Every quest with a `## Waiting` section, and every draft in `drafts` handed
 * back with one, holding the items `options` keeps: those waiting on the
 * maintainer first, then milestone order, descending downstream impact, ready
 * before blocked, then tree order, with drafts after quests in the order given.
 * A draft ranks as the quest its branch carries, or last when it carries none.
 * Readiness is as of `today`, a `YYYY-MM-DD` date. Validates the tree first,
 * as `unblocked` does. With `options.check`, only the entries kept within
 * `options.limit` are checked.
 */
export function waiting(docs: Doc[], today: string, options: WaitingOptions = {}): WaitingQuest[] {
	const { drafts = [], maintainer: only = false, pc = true, limit, check: checking } = options;
	const kept = (item: WaitItem) =>
		(!only || onMaintainer(item.wait)) && (pc || item.wait.kind === "decision" || !item.wait.pc);
	const shared = treeIndex(docs);
	const rank = ranking(docs, shared);
	const startable = new Set(ready(docs, today));
	const maintainer = (quest: WaitingQuest) => (quest.waits.some(onMaintainer) ? 0 : 1);
	const priority = (quest: WaitingQuest) => (quest.path === null ? Infinity : rank.priority(quest.path));
	const byPath = shared.byPath;
	const gated = new Map(stalled(docs, today).map(({ path, ...gate }) => [path, gate]));
	type Listed = WaitingQuest & { items: WaitItem[] };
	const entry = (path: string | null, pr: string | null, found: WaitItem[]): Listed => {
		const items = found.filter(kept);
		return {
			path,
			pr,
			dependents: path === null ? 0 : rank.impact(path),
			ready: path === null || startable.has(path),
			// A draft's hand-back is in no `## Waiting` section, so it stalls nothing.
			gates: (pr === null && path !== null ? gated.get(path) : undefined) ?? { alone: 0, jointly: 0 },
			waits: items.map((item) => item.wait),
			problems: items.flatMap((item) => item.problems),
			items,
		};
	};
	const quests = treeOrder(docs)
		.map((path) => byPath.get(path)!)
		.map((doc) => entry(doc.path, null, waitItems(doc)));
	const pulls = drafts.map((draft) => {
		const quest = branchQuest(draft.branch);
		return entry(byPath.has(quest) ? quest : null, draft.url, handBackItems(draft.body));
	});
	// The sort is stable, so ties keep tree order, as they do in `unblocked`.
	const listed = [...quests, ...pulls]
		.filter((quest) => quest.waits.length > 0)
		.sort(
			(a, b) =>
				maintainer(a) - maintainer(b) ||
				priority(a) - priority(b) ||
				b.dependents - a.dependents ||
				Number(b.ready) - Number(a.ready),
		)
		.slice(0, limit);
	return listed.map(({ items, ...quest }) =>
		checking === undefined
			? quest
			: {
					...quest,
					waits: items.map((item) => ({
						...item.wait,
						evidence: checking.evidence(
							references(item.source, item.links, {
								repository: partyRepository(item.wait) ?? checking.repository,
								quests: quest.pr !== null,
							}),
						),
					})),
				},
	);
}

// The repository an outside party such as `moq-dev/moq:` names, where its bare `#12` lives.
function partyRepository(wait: Wait): Repository | null {
	const match = /^([A-Za-z0-9][\w-]*)\/([\w.-]+)$/.exec(wait.party);
	return match ? { owner: match[1], repo: match[2] } : null;
}
