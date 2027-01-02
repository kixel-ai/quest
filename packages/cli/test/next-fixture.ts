// What the `quest next` tests share: quest trees, PR states, and a decision's facts.

import { expect } from "bun:test";
import { type Doc, parse, type Size } from "@kixel-ai/quest-core/doc";
import type { PullFiles, Status } from "@kixel-ai/quest-core/forge";
import { handBackWaits } from "@kixel-ai/quest-core/pr-body";
import { type CheckedWait, type WaitingQuest, waiting } from "@kixel-ai/quest-core/unblocked";
import type { HostProbe } from "../src/ci/probe";
import type { ProbedHost } from "../src/pr/fleet";
import { nextAction } from "../src/pr/next/action";
import type { NextFacts, PullState } from "../src/pr/next/gather";
import { plan as planned } from "../src/pr/next/plan";
import type { Routine } from "../src/pr/routine";
import { REVIEWS } from "../src/review/models";
import type { PullState as RecordedPull } from "../src/telemetry/pr-state";
import { described, TODAY } from "./fixture";

export const HEAD = "a".repeat(40);
export const OLD = "b".repeat(40);
export const AT = "2026-12-20T00:00:00Z";
export const LATER = "2026-12-21T00:00:00Z";
export const QUEUE_WORKFLOW =
	"on:\n  push:\n    branches: [quest-queue/main/candidate]\njobs:\n  build:\n    name: Queue build\n    uses: ./.github/workflows/build.yml\n";
export const PULL_WORKFLOW = "on:\n  pull_request:\njobs:\n  lint:\n    runs-on: x\n";

/** `plan`, whose actions `quest schema next` describes. */
export const plan = (given: NextFacts) => planned(given).map((action) => described(nextAction, action));

/** Base quests by file name under `quest/m0/`, each a body after its Goal. */
export function tree(quests: Record<string, string> = {}, size: Size = "S"): Doc[] {
	return [
		parse("quest/README.md", "# Quests\n\n## Goal\n\nAll.\n"),
		parse("quest/m0/README.md", "# m0\n\n## Goal\n\nWork.\n"),
		...Object.entries(quests).map(([name, body]) =>
			parse(`quest/m0/${name}`, `# [${size}] ${name}\n\n## Goal\n\nWork.\n${body}`),
		),
	];
}

export const check = (name: string, required = true, result = "failure") => ({ name, required, result, url: null });

export type Given = Partial<Omit<Status, "checks">> & {
	checks?: Partial<Status["checks"]>;
	branch?: string;
	title?: string;
	/** The head repository, the upstream unless a fork. */
	from?: string;
	body?: string;
	files?: string[];
	unswept?: string[] | null;
	changes?: PullState["changes"];
	/** What the base and the changed files say, as the gather reads them. */
	policy?: Pick<PullState, "orchestratorDecisions" | "protectedPath" | "repoDecisions">;
	sweep?: Partial<PullFiles>;
	waits?: CheckedWait[];
	resolvesThreads?: boolean;
	queued?: boolean;
	gated?: boolean;
	workflows?: string[];
	optOut?: string;
	routine?: Routine | null;
	parkable?: boolean;
	recorded?: RecordedPull;
	stall?: string;
};

/** A writer's ready PR that passes every mechanical gate, changed by `given`. */
export function pull(given: Given = {}, number = 1): PullState {
	const {
		branch = "quest/m0/a",
		title = "fix: work",
		from = "o/r",
		body = "",
		files = ["src/a.ts"],
		unswept,
		changes,
		policy,
		sweep,
		checks,
		...rest
	} = given;
	const {
		waits = handBackWaits(body),
		resolvesThreads = false,
		queued = false,
		gated = false,
		workflows = [QUEUE_WORKFLOW],
		...others
	} = rest;
	const { optOut = null, routine = null, parkable = true, recorded = null, stall = null, ...status } = others;
	const url = `https://github.com/o/r/pull/${number}`;
	const workflowFiles = workflows.map((text, index) => ({ path: `.github/workflows/w${index}.yml`, text }));
	const passed = checks?.passed ?? 1;
	const reportedWorkflows = passed > 1 ? workflowFiles.map(({ path }) => path) : [];
	return {
		sweep: { number, url, files, changes: {}, headSha: HEAD, base: "main", idleSince: LATER, ...sweep },
		...(unswept !== undefined && { unswept }),
		...(changes !== undefined && { changes }),
		...policy,
		pull: { branch, head: from, sha: HEAD, title, body },
		waits,
		resolvesThreads,
		queued,
		gated,
		workflows,
		workflowFiles,
		reportedWorkflows,
		optOut,
		routine,
		parkable,
		recorded,
		stall,
		status: {
			url,
			author: { login: "writer", access: "write" },
			state: "open",
			draft: false,
			head: HEAD,
			mergeable: "mergeable",
			mergeState: "blocked",
			reviewDecision: null,
			autoMerge: null,
			mergeQueue: null,
			landingStopped: null,
			reviews: [],
			checkpoints: [],
			reviewRecord: { state: "current", head: HEAD, askFirst: [] },
			securityPass: null,
			securityPassExempt: false,
			decisions: "clear",
			reactions: [],
			threads: [],
			signals: [],
			afkUnsure: 0,
			holds: [],
			starterHold: null,
			idleSince: LATER,
			idleAge: "1 day ago",
			idleReason: "actionable",
			duplicates: [],
			...status,
			checks: { state: "success", passed: 1, failing: [], pending: [], expected: [], ...checks },
		},
	};
}

export function facts(given: Partial<NextFacts> = {}): NextFacts {
	return {
		repository: "o/r",
		viewer: "writer",
		push: true,
		docs: tree({ "a.md": "" }),
		prefix: "",
		pulls: [],
		waiting: [],
		claims: [{ branch: "quest/m0/a", url: "https://github.com/o/r/pull/1" }],
		today: TODAY,
		now: Date.parse(LATER),
		host: { os: "linux", arch: "x86_64", nix: true },
		afk: false,
		only: null,
		...given,
	};
}

/** The one action for a PR, as `action: codes [judge]`. */
export function decide(given: Given, context: Partial<NextFacts> = {}): string {
	const [item, ...rest] = plan(facts({ pulls: [pull(given)], ...context })).filter(({ pr }) => pr !== null);
	expect(rest).toEqual([]);
	const judge = item!.judge.map(({ gate }) => gate);
	const afk = item!.action === "ask_human" && item!.afk !== null ? ` ${item!.afk}` : "";
	return `${item!.action}: ${item!.reasons.map(({ code }) => code).join(" ")}${afk}${judge.length ? ` [${judge.join(" ")}]` : ""}`;
}

export const thread = {
	id: "T",
	path: "a.ts",
	line: 1,
	outdated: false,
	lastAuthor: "bot",
	url: "https://github.com/o/r/pull/1#t",
};
export const signal = {
	kind: "decision" as const,
	url: "https://github.com/o/r/pull/1#c",
	author: "writer",
	text: "Maintainer decision",
};
export const hold = { label: "quest:active", token: "L", takenAt: AT, age: "3 hours ago", eventUrl: null };
export const stopped = (reason: string, head: string | null = HEAD, rerun = false) => ({
	landingStopped: { reason, actor: "queue", at: AT, head, rerun },
});
export const waits = (items: string) => ({ draft: true, body: `## Waiting\n\n${items}\n` });
export const DECISION = "- Maintainer: which?\n  - One (Recommended) - why\n  - Two - why not";
export const stale: CheckedWait = {
	line: 1,
	party: "moq-dev/moq",
	kind: "prose",
	text: "lands #1",
	evidence: [{ kind: "pr-merged", ref: "moq-dev/moq#1", detail: "merged" }],
};

export const quest = (body = "", title = "[S] New") => `# ${title}\n\n## Goal\n\nWork.\n${body}`;

export const starts = (docs: Doc[]) =>
	plan(facts({ docs, claims: [] })).flatMap((item) => (item.action === "dispatch_start" ? [item] : []));

/** `waiting`'s base entries, with `evidence` on the waits of `cleared` quests. */
export const listed = (docs: Doc[], cleared: string[] = []): WaitingQuest[] =>
	waiting(docs, TODAY).map((quest) => ({
		...quest,
		waits: quest.waits.map((wait) => ({ ...wait, evidence: cleared.includes(quest.path!) ? stale.evidence : [] })),
	}));

/** Kixel Quest's record of a PR whose last run left findings of `severities` open. */
export function recorded(severities: ("low" | "medium" | "high")[], arm: "A" | "B" | null = null): RecordedPull {
	const finding = (severity: "low" | "medium" | "high", index: number, open = true) => ({
		turn: "claude:s:1",
		finding: index + 1,
		severity,
		file: "a.ts",
		line: 1,
		title: "t",
		body: "b",
		open,
		outcome: null,
		reason: null,
		carriedTo: null,
	});
	const attempt = (findings: ReturnType<typeof finding>[]) => ({
		level: "M" as const,
		seats: [{ id: "claude:s:1", seat: "pick" as const, score: 5, open: true, findings }],
		handBack: false,
	});
	const fixed = finding("high", severities.length, false);
	return {
		writers: { models: [], arm, cohort: arm && "m-try" },
		// Only the last run's open findings are work left.
		progress: {
			attempts: [attempt([finding("high", 0)]), attempt([...severities.map((each, i) => finding(each, i)), fixed])],
			skipped: false,
		},
	};
}
export const reader = { author: { login: "stranger", access: "read" as const } };
export const armed = (head: string | null) => ({ method: "squash", enabledBy: "writer", enabledAt: AT, head });
export const all = { claude: { state: "ready" }, codex: { state: "ready" }, agy: { state: "ready" } } as const;

const GiB = 2 ** 30;

/** An idle Linux host whose every CLI runs, changed by `given`. */
export function probed(
	host: string,
	given: Partial<HostProbe> & { load?: number; headroom?: number } = {},
): ProbedHost {
	const { load = 0, headroom = 32, ...rest } = given;
	const probe: HostProbe = {
		os: "linux",
		arch: "x86_64",
		nix: true,
		memory: { total: 64 * GiB, available: 64 * GiB, need: 4 * GiB, headroom: headroom * GiB },
		pending: 0,
		cpu: { budget: 40, running: 0, runningCpu: load, queued: 0, queuedCpu: 0, backlog: false, pressure: null },
		ready: true,
		reason: null,
		reviewers: all,
		reviews: REVIEWS,
		...rest,
	};
	return { host, probe, error: null };
}
