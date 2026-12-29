import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRouting } from "@kixel-ai/quest-core/record";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { runsFromCheckout, runsFromHead } from "../src/ci/own-build";
import { baseInstructions } from "../src/review/instructions";
import { tallied } from "../src/review/outcomes";
import { repairPrompt, reportPrompt, reviewPrompt } from "../src/review/prompt";
import { flushReviews } from "../src/review/queue";
import type { Recorded } from "../src/review/record";
import { conclusion } from "../src/review/report";
import { parseState, sessionFile } from "../src/review/state";
import type { Finding, ReviewResult, Round, Settled, Tally } from "../src/review/types";
import { flaggedUnion, schema, verdict } from "../src/review/verdict";
import { tempDir } from "./fixture";
import { accept, FINDING, fakes, git, quest, questFrom, reviewed, setup, UNRECORDED, write } from "./review-fakes";
import { type FakePull, moveBase, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

/** The next step of a recorded run. */
const next = (rounds: Round[], decisions: object[] = [], body?: string) =>
	conclusion(
		{ rounds, decisions, body } as unknown as ReviewResult,
		{ url: "https://github.com/acme/widget/pull/7" } as Recorded,
		null,
	).next;

fakes("an agent accepting findings for the user needs their explicit request", async () => {
	const s = setup("CODEX_THREAD_ID");
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		const before = writes.statuses.length;
		stubEnv("QUEST_USER_ASKED", "true");
		const denied = await accept(s.repo, "Fine.");
		expect(denied.code).toBe(2);
		expect(denied.stderr).toContain("QUEST_USER_ASKED=1");
		expect(writes.statuses).toHaveLength(before);
		stubEnv("QUEST_USER_ASKED", "1");
		expect((await accept(s.repo, "Fine.")).code).toBe(0);
		expect(writes.statuses.at(-1)?.state).toBe("success");
	} finally {
		unstubAllGlobals();
	}
});

fakes("accepting a round whose post failed defers its findings on the PR the acceptance posts it to", async () => {
	const s = setup();
	const pulls = [{ number: 11, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		new URL(input).pathname === "/ingest/reviews"
			? new Response('{"error":"Try later."}', { status: 503, headers: { "retry-after": "0" } })
			: github(input, init),
	);
	try {
		expect((await questFrom(undefined, "--root", s.repo, "review")).code).toBe(0);
		await expect(flushReviews({ env: process.env, fetch, now: Date.now })).rejects.toThrow("HTTP 503");
		stubGlobal("fetch", github);
		// The PR was replaced since, so the acceptance posts the round, and defers its finding, on the new one.
		pulls[0]!.number = 12;
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(writes.posts).toHaveLength(2);
		expect(writes.posts[0]!.runs[0]?.number).toBe(11);
		expect(writes.posts[1]!.runs[0]).toMatchObject({
			number: 12,
			outcome: "findings accepted",
			acceptedBy: "maintainer",
			status: "SC_2",
		});
		expect(writes.posts[1]!.runs[0]).not.toHaveProperty("order");
		expect(writes.posts[1]!.outcomes.map((o) => o.number).sort()).toEqual([11, 11, 12, 12]);
		expect(writes.posts[1]!.outcomes.every((o) => o.outcome === "deferred" && o.reason === "Fine.")).toBe(true);
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	'quest review accept --orchestrator requires [repo] decisions = "orchestrator" on the base and blocks guarded/rules/contributor PRs',
	async () => {
		// Default repo (no quest.toml) refuses --orchestrator even if the PR head itself adds it.
		const denied = setup();
		write(denied.repo, "quest.toml", '[repo]\ndecisions = "orchestrator"\n');
		git(denied.repo, "add", "quest.toml");
		git(denied.repo, "commit", "-qm", "try to self-grant orchestrator");
		onGitHub(denied.repo, [{ number: 11, body: "" }]);
		try {
			expect((await quest("--root", denied.repo, "review")).code).toBe(0);
			const res = await quest("--root", denied.repo, "review", "accept", "--reason", "Ship.", "--orchestrator");
			expect(res.code).toBe(3);
			expect(res.stderr).toContain('[repo] decisions = "orchestrator"');
		} finally {
			unstubAllGlobals();
		}

		// Repo whose base sets [repo] decisions = "orchestrator" allows --orchestrator on ordinary writer PRs.
		const ok = setup();
		moveBase(ok.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
		git(ok.repo, "merge", "-q", "--no-edit", "origin/main");
		const writes = onGitHub(ok.repo, [{ number: 12, body: "" }]);
		try {
			expect((await quest("--root", ok.repo, "review")).code).toBe(0);
			const res = await quest("--root", ok.repo, "review", "accept", "--reason", "Low risk.", "--orchestrator");
			expect(res.code, res.stderr).toBe(0);
			expect(res.stdout).toContain("for the orchestrator's reason");
			expect(res.stdout).toContain("next done: the orchestrator accepted the findings left open on this head");
			expect(writes.statuses.at(-1)?.state).toBe("success");
		} finally {
			unstubAllGlobals();
		}

		// Same base still refuses --orchestrator when the PR edits agent rules (AGENTS.md).
		const rules = setup();
		moveBase(rules.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
		git(rules.repo, "merge", "-q", "--no-edit", "origin/main");
		write(rules.repo, "AGENTS.md", "# rules\n");
		git(rules.repo, "add", "AGENTS.md");
		git(rules.repo, "commit", "-qm", "edit rules");
		onGitHub(rules.repo, [{ number: 13, body: "" }]);
		try {
			expect((await quest("--root", rules.repo, "review")).code).toBe(0);
			const res = await quest("--root", rules.repo, "review", "accept", "--reason", "Skip.", "--orchestrator");
			expect(res.code).toBe(3);
			expect(res.stderr).toContain("--orchestrator cannot accept findings on a PR that changes agent rules");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("orchestrator acceptances upload who accepted, on the reviewed head and carried past a base merge", async () => {
	for (const carried of [false, true]) {
		const s = setup();
		moveBase(s.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
		git(s.repo, "merge", "-q", "--no-edit", "origin/main");
		const writes = onGitHub(s.repo, [{ number: 12, body: "" }]);
		try {
			expect((await quest("--root", s.repo, "review")).code).toBe(0);
			const from = git(s.repo, "rev-parse", "HEAD");
			if (carried) {
				moveBase(s.repo, (dir) => write(dir, "notes.md", "new note\n"));
				git(s.repo, "merge", "-q", "--no-edit", "origin/main");
			}
			const res = await quest("--root", s.repo, "review", "accept", "--reason", "Low risk.", "--orchestrator");
			expect(res.code, res.stderr).toBe(0);
			const run = { outcome: "findings accepted", acceptedBy: "orchestrator" };
			const head = git(s.repo, "rev-parse", "HEAD");
			expect(writes.posts.at(-1)!.runs).toMatchObject(
				carried
					? [
							{ ...run, head, rounds: [], carried: { from, reason: "Low risk." } },
							{ ...run, head: from },
						]
					: [{ ...run, head: from }],
			);
		} finally {
			unstubAllGlobals();
		}
	}
});

fakes("orchestrator acceptance fails closed without writer access and on trust boundaries", async () => {
	const missing = setup();
	moveBase(missing.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
	git(missing.repo, "merge", "-q", "--no-edit", "origin/main");
	const missingPulls = [{ number: 14, body: "" }];
	onGitHub(missing.repo, missingPulls);
	try {
		expect((await quest("--root", missing.repo, "review")).code).toBe(0);
		missingPulls.pop();
		const result = await quest("--root", missing.repo, "review", "accept", "--reason", "Ship.", "--orchestrator");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain("without verified writer access");
	} finally {
		unstubAllGlobals();
	}

	const boundary = setup();
	moveBase(boundary.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
	git(boundary.repo, "merge", "-q", "--no-edit", "origin/main");
	onGitHub(boundary.repo, [{ number: 15, body: "" }]);
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 8,
			rationale: "Trust boundary needs a pick.",
			findings: [FINDING],
			askFirst: ["trust_boundary"],
		}),
	);
	try {
		expect((await quest("--root", boundary.repo, "review")).code).toBe(0);
		const result = await quest("--root", boundary.repo, "review", "accept", "--reason", "Ship.", "--orchestrator");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain("trust boundaries");
	} finally {
		unstubAllGlobals();
	}

	const irreversible = setup();
	moveBase(irreversible.repo, (dir) => write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n'));
	git(irreversible.repo, "merge", "-q", "--no-edit", "origin/main");
	onGitHub(irreversible.repo, [{ number: 16, body: "" }]);
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 8,
			rationale: "Irreversible op needs a pick.",
			findings: [FINDING],
			askFirst: ["irreversible"],
		}),
	);
	try {
		expect((await quest("--root", irreversible.repo, "review")).code).toBe(0);
		const result = await quest("--root", irreversible.repo, "review", "accept", "--reason", "Ship.", "--orchestrator");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain("irreversible operations");
	} finally {
		unstubAllGlobals();
	}
});

fakes("orchestrator acceptance refuses a PR that drops a quest", async () => {
	const { repo } = setup();
	moveBase(repo, (dir) => {
		write(dir, "quest.toml", '[repo]\ndecisions = "orchestrator"\n');
		write(dir, "quest/m0/old.md", "# [S] Old\n\n## Goal\n\nOld.\n");
	});
	git(repo, "fetch", "-q", "origin");
	git(repo, "checkout", "-qB", git(repo, "branch", "--show-current").trim(), "origin/main");
	git(repo, "rm", "-q", "quest/m0/old.md");
	git(repo, "commit", "-qm", "drop");
	onGitHub(repo, [{ number: 17, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 8, rationale: "Why drop it?", findings: [FINDING], askFirst: [] }));
	try {
		expect((await quest("--root", repo, "review")).code).toBe(0);
		const result = await quest("--root", repo, "review", "accept", "--reason", "Ship.", "--orchestrator");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain("it drops quest/m0/old.md");
	} finally {
		unstubAllGlobals();
	}
});

for (const scenario of ["instructions", "Waiting edit", "missing author", "contributor", "diff"] as const) {
	fakes(`accept after merging the base with ${scenario} context`, async () => {
		const s = setup();
		const pull: FakePull = { number: 11, body: "" };
		if (scenario === "contributor") pull.author = { login: "stranger", association: "NONE" };
		const pulls = [pull];
		const writes = onGitHub(s.repo, pulls);
		try {
			const review = ["--root", s.repo, "review"];
			const first = await quest(...review, "--size", "S");
			expect(first.code, first.stderr).toBe(0);
			const reviewed = git(s.repo, "rev-parse", "HEAD");
			moveBase(s.repo, (dir) => write(dir, scenario === "instructions" ? "src/AGENTS.md" : "notes.md", "new rule\n"));
			git(s.repo, "merge", "-q", "--no-edit", "origin/main");
			if (scenario === "Waiting edit") pull.body = "## Waiting\n\n- Maintainer: Accept these findings?";
			if (scenario === "missing author") pulls.pop();
			if (scenario === "diff") {
				write(s.repo, "src/lib.ts", "export const x = 5;\n");
				git(s.repo, "commit", "-qam", "another change");
			}
			const calls = s.calls().length;
			const statuses = writes.statuses.length;
			const posts = writes.posts.length;
			const accepted = await accept(s.repo, "Fine.");
			expect(s.calls()).toHaveLength(calls);
			const state = JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8"));
			const head = git(s.repo, "rev-parse", "HEAD");
			if (scenario === "Waiting edit") {
				expect(accepted.code, accepted.stderr).toBe(0);
				expect(accepted.stdout).toContain(reviewed);
				expect(accepted.stdout).toContain("\nnext done: the maintainer accepted the findings left open on this head\n");
				expect(writes.statuses.at(-1)).toMatchObject({
					sha: head,
					state: "success",
				});
				expect(writes.posts.at(-1)!.runs).toMatchObject([
					{
						number: 11,
						head,
						outcome: "findings accepted",
						acceptedBy: "maintainer",
						rounds: [],
						carried: { from: reviewed, reason: "Fine." },
					},
					{
						number: 11,
						head: reviewed,
						outcome: "findings accepted",
						acceptedBy: "maintainer",
						rounds: writes.posts[0]!.runs[0]!.rounds,
					},
				]);
				expect(state.history).toMatchObject([{ title: FINDING.title, disposition: "accepted", reason: "Fine." }]);
				// The rounds' own --size holds, so the PR stays at their level for the next acceptance.
				expect(accepted.stdout).toContain("\nlevel S\n");
				expect(state.floor.level).toBe("S");
			} else {
				expect(accepted.code, accepted.stdout).toBe(3);
				if (scenario === "missing author") expect(accepted.stderr).toContain("cannot verify writer access");
				expect(accepted.stderr).toContain("only if the user picks another round");
				expect(accepted.stderr).toContain("--responses <file>");
				expect(writes.statuses).toHaveLength(statuses);
				expect(writes.posts).toHaveLength(posts);
				expect(state.history ?? []).toEqual([]);
				if (scenario === "instructions") {
					write(s.repo, ".tmp/responses.md", "1. Recheck this.\n2. Recheck this.\n");
					const next = await quest(...review, "--size", "S", "--responses", join(s.repo, ".tmp/responses.md"));
					expect(next.code, next.stderr).toBe(0);
					expect(s.calls().length).toBeGreaterThan(calls);
				}
			}
		} finally {
			unstubAllGlobals();
		}
	});
}

fakes("a repository Kixel Quest does not serve can still run a review", async () => {
	const s = setup();
	const pulls: FakePull[] = [];
	onGitHub(s.repo, pulls);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		new URL(input).pathname === "/ingest/repositories"
			? new Response(JSON.stringify({ login: "agent", repositories: [] }))
			: github(input, init),
	);
	try {
		// A branch with no PR yet posts nothing, so it is reviewed all the same.
		const local = await quest("--root", s.repo, "review");
		expect(local.code, local.stderr).toBe(UNRECORDED);
		expect(local.stdout).toContain("record skipped: no open PR from feature into main");
		const calls = s.calls().length;
		pulls.push({ number: 11, body: "" });
		const result = await quest("--root", s.repo, "review", "--new");
		expect(result.code, result.stderr).toBe(0);
		expect(s.calls().length).toBeGreaterThan(calls);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a host not signed in to Kixel Quest can review locally", async () => {
	const s = setup();
	stubEnv("XDG_CONFIG_HOME", join(s.repo, "..", "nobody"));
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(0);
});

fakes("a reply that does not match the schema fails rather than reads as clean", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", "Looks good to me.");
	const prose = await quest("--root", s.repo, "review");
	expect(prose.code).toBe(1);
	expect(prose.stderr).toContain("not JSON");

	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({ score: 8, rationale: "Fix it.", findings: [{ ...FINDING, severity: "critical" }] }),
	);
	const wrong = await quest("--root", s.repo, "review");
	expect(wrong.code).toBe(1);
	expect(wrong.stderr).toContain("findings[0].severity is not one of");

	stubEnv("FAKE_REPLY", JSON.stringify({ findings: [] }));
	const unscored = await quest("--root", s.repo, "review");
	expect(unscored.code).toBe(1);
	expect(unscored.stderr).toContain("score is");
	expect(existsSync(sessionFile(join(s.repo, ".git"), "feature"))).toBe(false);
});

fakes("a malformed reply gets one schema-only repair turn in the same session", async () => {
	const s = setup();
	const repairs = () => s.calls().filter(({ stdin }) => stdin.includes("<validation-error>"));
	const state = join(s.repo, ".git");
	stubEnv("FAKE_REPLY", "Looks good to me.");
	stubEnv(
		"FAKE_REPAIR",
		JSON.stringify({
			score: 7,
			rationale: "Fix it.",
			recommendation: null,
			findings: [FINDING],
		}),
	);
	const first = await quest("--root", s.repo, "review", "--harness", "claude", "--json");
	expect(first.code, first.stderr).toBe(UNRECORDED);
	expect(repairs()).toHaveLength(1);
	for (const { stdin } of repairs()) {
		expect(stdin).toContain("is not JSON");
		expect(stdin).toContain("Set `reviewed` to true only if your prior review turn above actually read and reviewed");
		expect(stdin).toContain('"required"');
		expect(stdin).not.toContain("by its `finding` number");
	}
	const rounds = JSON.parse(first.stdout).rounds as Round[];
	expect(rounds).toMatchObject([{ reviewer: "claude", findings: [{ title: FINDING.title }] }]);
	// The report turn and its repair both count under the session's findings.
	expect(rounds[0]!.usage.filter(({ turn }) => turn === "findings")).toHaveLength(2);
	expect(repairs()[0]!.argv).toContain(rounds[0]!.session);

	// A later round's reply that names its fields its own way is repaired too.
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	const renamed = { number: 1, status: "fixed", reason: "Fixed." };
	const settled = (finding: number, disposition: string) => ({
		finding,
		disposition,
		reason: "Checked.",
	});
	const kept = { ...FINDING, carries: null };
	const reply = (earlier: unknown[], findings: unknown[] = [kept]) =>
		JSON.stringify({
			score: 8,
			rationale: "Fixed.",
			recommendation: null,
			findings,
			earlier,
		});
	stubEnv("FAKE_REPLY", reply([renamed]));
	stubEnv("FAKE_REPAIR", reply([settled(1, "fixed")]));
	const later = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses, "--json");
	expect(later.code, later.stderr).toBe(UNRECORDED);
	expect(repairs()).toHaveLength(2);
	expect(repairs()[1]!.stdin).toContain("earlier[0].finding is missing");
	expect(repairs()[1]!.stdin).toContain("findings 1 exactly once");
	expect((JSON.parse(later.stdout).rounds as Round[]).map(({ round }) => round)).toEqual([2]);

	// A repair that is JSON but still misnumbers the earlier findings, or keeps one open uncarried, fails without
	// saving the round.
	write(s.repo, "src/lib.ts", "export const x = 5;\n");
	git(s.repo, "commit", "-qam", "again");
	const saved = readFileSync(sessionFile(state, "feature"), "utf8");
	stubEnv("FAKE_REPLY", reply([renamed]));
	for (const [repair, error] of [
		[reply([settled(7, "fixed")]), "does not settle each of the last round's 1 finding(s) once"],
		[reply([settled(1, "open")]), "keeps earlier finding(s) 1 open but its findings above low carry none"],
	] as const) {
		stubEnv("FAKE_REPAIR", repair);
		const broken = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses);
		expect(broken.code).toBe(1);
		expect(broken.stderr).toContain(error);
		expect(readFileSync(sessionFile(state, "feature"), "utf8")).toBe(saved);
	}
	expect(repairs()).toHaveLength(4);

	// A reviewer that says it did not review the head fails closed, with no repair turn to invent a verdict.
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: false, score: 9, rationale: "Unread.", findings: [] }));
	const unread = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses);
	expect(unread.code).toBe(3);
	expect(unread.stderr).toContain("reviewed=false");
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: false, rationale: "Could not read the change." }));
	const bare = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses);
	expect(bare.code).toBe(3);
	expect(bare.stderr).toContain("reviewed=false");
	expect(repairs()).toHaveLength(4);
	// A repair that still fails names both replies' errors.
	stubEnv("FAKE_REPLY", reply([renamed]));
	stubEnv("FAKE_REPAIR", "Still prose.");
	const twice = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses);
	expect(twice.code).toBe(1);
	expect(twice.stderr).toContain("is not JSON after a repair turn (first reply: malformed reviewer reply: earlier[0]");
	expect(repairs()).toHaveLength(5);

	// Codex resumes its session for the repair too.
	const other = setup();
	stubEnv("FAKE_REPLY", "I could not open the diff.");
	stubEnv("FAKE_REPAIR", JSON.stringify({ reviewed: false, rationale: "Could not\n  open the diff." }));
	const unreadRepair = await quest("--root", other.repo, "review", "--harness", "codex");
	expect(unreadRepair.code).toBe(3);
	expect(unreadRepair.stderr).toContain(
		"codex gpt-6.3-astra repair turn: no completed verdict (reviewed=false): Could not open the diff.",
	);
	stubEnv("FAKE_REPLY", "Looks good to me.");
	stubEnv("FAKE_REPAIR", reply([], [FINDING]));
	const codex = await quest("--root", other.repo, "review", "--harness", "codex");
	expect(codex.code, codex.stderr).toBe(UNRECORDED);
	const repair = other.calls().at(-1)!;
	const [, thread] = codex.stdout.match(/^session (\S+)$/m)!;
	expect(repair.argv.slice(-2)).toEqual([thread!, "-"]);
	stubEnv("FAKE_REPAIR_SESSION", "different-thread");
	const lost = await quest("--root", other.repo, "review", "--harness", "codex", "--new");
	expect(lost.code).toBe(1);
	expect(lost.stderr).toContain("codex gpt-6.3-astra repair turn");
	expect(lost.stderr).toContain("session mismatch");
});

test("the verdict is checked field by field, settling each earlier finding once", () => {
	const scored = { reviewed: true, score: 7, rationale: "Fix the finding.", recommendation: null, earlier: [] };
	expect(() => verdict({ structured: { ...scored, reviewed: undefined, findings: [] } }, 0)).toThrow(
		"missing reviewed",
	);
	expect(verdict({ structured: { ...scored, findings: [{ ...FINDING, line: null }] } }, 0)).toEqual({
		score: 7,
		rationale: scored.rationale,
		recommendation: null,
		earlier: [],
		findings: [{ ...FINDING, line: null }],
		decisions: [],
	});
	expect(() => verdict({ structured: { ...scored, findings: [{ ...FINDING, line: 0 }] } }, 0)).toThrow(
		"findings[0].line",
	);
	for (const severity of ["high", "low"]) {
		for (const blank of [{ file: "" }, { title: " " }, { body: " " }]) {
			const finding = { ...FINDING, severity, ...blank };
			expect(() => verdict({ structured: { ...scored, findings: [finding] } }, 0)).toThrow(/findings\[0\]\.\w+ is/);
		}
	}
	expect(() => verdict({ text: '{"verdict":"approve"}' }, 0)).toThrow("missing reviewed");
	// An unreviewed reply's rationale is quoted on one line, cut so model output cannot flood the error.
	expect(() => verdict({ structured: { reviewed: false, rationale: "No\n\tdiff." } }, 0)).toThrow(
		/^no completed verdict \(reviewed=false\): No diff\.$/,
	);
	expect(() => verdict({ structured: { reviewed: false, rationale: " " } }, 0)).toThrow(
		/^no completed verdict \(reviewed=false\)$/,
	);
	expect(() => verdict({ structured: { reviewed: false, rationale: "x".repeat(10_000) } }, 0)).toThrow(
		/^no completed verdict \(reviewed=false\): x{499}…$/,
	);
	expect(() => verdict({ text: '{"reviewed":true}' }, 0)).toThrow("is missing");
	for (const score of [-1, 11, 7.5, "7", undefined]) {
		expect(() => verdict({ structured: { ...scored, score, findings: [] } }, 0)).toThrow("score is");
	}
	expect(() => verdict({ structured: { ...scored, rationale: " ", findings: [] } }, 0)).toThrow("rationale is");
	// Only notes may accompany a score that lands the change.
	const scoring = (score: number, severity: string) =>
		verdict({ structured: { ...scored, score, findings: [{ ...FINDING, severity }] } }, 0).score;
	for (const score of [9, 10]) {
		expect(scoring(score, "low")).toBe(score);
		expect(() => scoring(score, "medium")).toThrow("cannot have a finding above low");
	}
	expect(scoring(8, "medium")).toBe(8);
	// A recommendation is the approach the reviewer would build instead, or null; never missing or blank.
	const instead = "Derive the average in the query, which drops the cache.";
	expect(verdict({ structured: { ...scored, recommendation: instead, findings: [] } }, 0).recommendation).toBe(instead);
	for (const recommendation of [undefined, " ", 3]) {
		expect(() => verdict({ structured: { ...scored, recommendation, findings: [] } }, 0)).toThrow("recommendation is");
	}

	const fixed = { finding: 1, disposition: "fixed", reason: "src/lib.ts:2 divides by the length." };
	const refuted = { finding: 2, disposition: "refuted", reason: "The maintainer decided it." };
	const answered = { ...scored, findings: [], earlier: [refuted, fixed] };
	expect(verdict({ structured: answered }, 2).earlier).toEqual([refuted, fixed]);
	// A first round's schema has no `earlier`; a later one's requires it.
	expect(verdict({ structured: { ...scored, findings: [], earlier: undefined } }, 0).earlier).toEqual([]);
	expect(() => verdict({ structured: { ...scored, findings: [], earlier: undefined } }, 1)).toThrow(
		"earlier is missing",
	);
	// A finding kept open is reported again above low, naming it in `carries`, so a reply cannot keep one open and read
	// as clean, nor credit another finding's copy.
	const open = { ...fixed, disposition: "open" };
	const carrying = { ...FINDING, carries: 1 };
	const keeps = "keeps earlier finding(s) 1 open but its findings above low carry";
	expect(() => verdict({ structured: { ...scored, findings: [], earlier: [open] } }, 1)).toThrow(`${keeps} none`);
	expect(() =>
		verdict({ structured: { ...scored, findings: [{ ...FINDING, carries: null }], earlier: [open] } }, 1),
	).toThrow(`${keeps} none`);
	// A note holds nothing, so it cannot stand for the open finding.
	expect(() =>
		verdict({ structured: { ...scored, findings: [{ ...carrying, severity: "low" }], earlier: [open] } }, 1),
	).toThrow(`${keeps} none`);
	expect(() => verdict({ structured: { ...scored, findings: [carrying, carrying], earlier: [open] } }, 1)).toThrow(
		`${keeps} 1, 1`,
	);
	expect(() =>
		verdict({ structured: { ...scored, findings: [{ ...FINDING, carries: 2 }], earlier: [fixed, open] } }, 1),
	).toThrow("settle each");
	// Once a reply settles earlier findings, every finding says whether it carries one; a first round's never does.
	expect(() => verdict({ structured: { ...scored, findings: [FINDING], earlier: [open] } }, 1)).toThrow(
		"findings[0].carries is missing",
	);
	expect(() => verdict({ structured: { ...scored, findings: [carrying] } }, 0)).toThrow(
		"findings[0].carries is not null",
	);
	const kept = verdict({ structured: { ...scored, findings: [carrying], earlier: [open] } }, 1);
	expect(kept.earlier).toEqual([open]);
	expect(kept.findings).toEqual([carrying]);
	// Each of the last round's findings is settled exactly once, by its number.
	for (const earlier of [[fixed], [fixed, fixed], [fixed, { ...refuted, finding: 3 }]]) {
		expect(() => verdict({ structured: { ...scored, findings: [], earlier } }, 2)).toThrow("settle each");
	}
	for (const bad of [
		{ ...fixed, disposition: "deferred" },
		{ ...fixed, reason: " " },
		{ ...fixed, finding: 1.5 },
	]) {
		expect(() => verdict({ structured: { ...scored, findings: [], earlier: [bad] } }, 1)).toThrow("earlier[0].");
	}
});

test("a reply's decisions parse apart from findings, and a CLI that leaves out an empty list reads as none", () => {
	const scored = { reviewed: true, score: 9, rationale: "Lands.", recommendation: null, findings: [] };
	const decision = { file: "src/lib.ts", line: 3, title: "Adds a public flag", body: "A config key would do." };
	expect(verdict({ structured: { ...scored, decisions: [decision] } }, 0).decisions).toEqual([decision]);
	expect(verdict({ structured: scored }, 0).decisions).toEqual([]);
	expect(() => verdict({ structured: { ...scored, decisions: {} } }, 0)).toThrow("decisions is not a list");
	for (const bad of [{ title: " " }, { body: "" }, { line: 0 }, { severity: undefined, file: 3 }])
		expect(() => verdict({ structured: { ...scored, decisions: [{ ...decision, ...bad }] } }, 0)).toThrow(
			"decisions[0].",
		);
});

test("the branch's decisions are a union naming every seat that flagged each, which a repeated round adds nothing to", () => {
	const decision = { file: "src/lib.ts", line: 3, title: "Adds a public flag", body: "A config key would do." };
	const round = (decisions: object[], seat?: "second", unchanged = false) =>
		({ decisions, unchanged, ...(seat && { seat }) }) as unknown as Round;
	const first = flaggedUnion(
		[],
		[round([decision]), round([{ ...decision, line: 9, title: "adds a public flag" }], "second")],
	);
	expect(first).toEqual([{ ...decision, seats: ["pick", "second"] }]);
	const other = { ...decision, title: "Changes the default" };
	const later = flaggedUnion(first, [round([other], "second"), round([other], undefined, true)]);
	expect(later).toEqual([
		{ ...decision, seats: ["pick", "second"] },
		{ ...other, seats: ["second"] },
	]);
	// The earlier union is left as it was.
	expect(first).toEqual([{ ...decision, seats: ["pick", "second"] }]);
	const clean = [{ ...round([]), findings: [], notes: [] } as Round];
	expect(next(clean, [decision, decision])).toBe(
		"next done: no findings remain on this head; the maintainer settles the 2 flagged decision(s), so ask, record each answer as `Maintainer:` in the PR's `## Decisions`, and change nothing for them before that",
	);
	// Editing a contributor's body would void the security pass the round just gave.
	expect(next(clean, [decision], "PR body")).toContain("record each answer in a PR comment, never its body");
});

test("each changed directory keeps its own instructions, and a directory's symlink is given once", () => {
	const repo = tempDir();
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	write(repo, "AGENTS.md", "root\n");
	write(repo, "a/AGENTS.md", "same\n");
	write(repo, "b/AGENTS.md", "same\n");
	write(repo, "c/AGENTS.md", "c rules\n");
	symlinkSync("AGENTS.md", join(repo, "c", "CLAUDE.md"));
	write(repo, "d/AGENTS.md", "untouched\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const files = baseInstructions(repo, "HEAD", ["a/x.ts", "b/y.ts", "c/z.ts"]);
	expect(files).toEqual([
		{ path: "AGENTS.md", text: "root" },
		{ path: "a/AGENTS.md", text: "same" },
		{ path: "b/AGENTS.md", text: "same" },
		{ path: "c/AGENTS.md", text: "c rules" },
	]);
});

test("the next step answers findings at any round, never notes", () => {
	const open = {
		round: 1,
		findings: [{ severity: "medium" }],
		notes: [],
	} as unknown as Round;
	for (const round of [1, 3, 8]) expect(next([{ ...open, round }])).toStartWith("next respond");
	expect(next([{ ...open, findings: [], notes: open.findings }])).toStartWith("next done: no finding holds");
});

fakes("a lone run is refused while another reviewer's findings are open, which the level's run settles", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Checked.", findings: [] }));
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	stubEnv("FAKE_REPLY", undefined);
	const codex = ["--harness", "codex", "--effort", "low"];
	expect((await quest("--root", s.repo, "review", ...codex)).code).toBe(UNRECORDED);
	const held = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(held.code).toBe(2);
	expect(held.stderr).toContain(
		"codex still has findings to settle on this branch; settle them in a run of the level's reviewers, without --harness, or of that reviewer with --harness, with --responses, or pass --new to drop them",
	);
	// The level's first seat settles whatever any run left open.
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Checked.", findings: [] }));
	const settled = await quest(
		...["--root", s.repo, "review", "--json", "--responses", join(s.repo, ".tmp", "responses.md")],
	);
	expect(settled.code, settled.stderr).toBe(UNRECORDED);
	expect(JSON.parse(settled.stdout).rounds[0]).toMatchObject({
		reviewer: "claude",
		earlier: { findings: [{ number: 1, disposition: "fixed", raised: { reviewer: "codex" } }] },
	});
});

test("saved sessions are read only in the current format, or refused naming --new", async () => {
	const finding = { severity: "low", file: "a.ts", line: 1, title: "t", body: "b" };
	const session = {
		reviewer: "codex",
		session: "thread-1",
		started: 1_000,
		rounds: [{ head: "a", mergeBase: "m", findings: [finding] }],
		last: { notes: [] },
		given: { instructions: "i", rules: null, body: null },
	};
	const tally = {
		reviewer: "codex",
		model: "m",
		effort: "e",
		rounds: 1,
		findings: { high: 0, medium: 0, low: 1 },
		fixed: 0,
		refuted: 0,
	};
	const floor = { level: "S", head: "a" };
	const current = { branch: "feature", sessions: [session], tallies: [tally], floor };
	const history = [{ ...finding, disposition: "refuted", reason: "r" }];
	expect(parseState({ ...current, history })).toEqual({ ...current, history });
	// Another version of quest sharing the clone may have added fields. An outcome drops one, since it is posted.
	const outcome = {
		repository: "o/r",
		number: 1,
		harness: "codex",
		session: "thread-1",
		round: 1,
		finding: 1,
		outcome: "fixed",
		reason: "r",
	};
	const newer = { ...current, floor: { ...floor, pull: { repository: "o/r", number: 1, later: 1 } }, later: 1 };
	expect(parseState({ ...newer, pending: [{ ...outcome, later: 1 }] })).toEqual({ ...newer, pending: [outcome] });
	// State saved at the retired XXS and XXL levels reads them as XS and XL, keeping its floor and rounds.
	const retiredRound = { ...session, rounds: session.rounds.map((round) => ({ ...round, level: "XXS" })) };
	expect(parseState({ ...current, sessions: [retiredRound], floor: { ...floor, level: "XXL" } })).toEqual({
		...current,
		sessions: [{ ...session, rounds: session.rounds.map((round) => ({ ...round, level: "XS" })) }],
		floor: { ...floor, level: "XL" },
	});
	const routing = { picked: { harness: "codex", model: "m", effort: "e" }, arm: null, cohort: null, passed: [] };
	expect(parseRouting({ ...routing, size: "XXS" }).size).toBe("XS");
	expect(() => parseRouting({ ...routing, size: "XXXL" })).toThrow("size is not one of");
	const { floor: __, ...floorless } = current;
	const { started: _, ...unstarted } = session;
	const retired = { ...session, reviewer: "opencode", session: "ses_1" };
	for (const older of [
		null,
		floorless,
		{ ...current, sessions: [unstarted] },
		{ ...current, sessions: [session, retired], tallies: [tally, { ...tally, reviewer: "opencode" }] },
		// One reviewer's session alone, outside a sessions list.
		{ branch: "feature", ...session },
		{ sessions: [{ ...session, rounds: [{ head: "a", findings: 1 }] }] },
		{ sessions: [{ ...session, rounds: [] }] },
		{ sessions: [{ ...session, last: undefined }] },
		{ branch: "feature", floor, sessions: [{ ...session, last: {} }], tallies: [tally] },
		{ branch: "feature", floor, sessions: [session], tallies: [tally], history: [{ ...finding, reason: 1 }] },
		{ sessions: [{ ...session, given: undefined }] },
		{ sessions: [{ ...session, session: undefined }] },
		// Saved before tallies, or with a session no tally counts.
		{ branch: "feature", floor, sessions: [session] },
		{ branch: "feature", floor, sessions: [session], tallies: [] },
		{ branch: "feature", floor, sessions: [session], tallies: [{ ...tally, findings: { high: 0, low: 1 } }] },
	])
		expect(() => parseState(older)).toThrow(/--new/);
});

fakes("a session saved by an older quest is refused before the reviewer runs", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	const path = sessionFile(join(s.repo, ".git"), "feature");
	const saved = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ branch: saved.branch, ...saved.sessions[0] }));
	const calls = s.calls().length;
	const refused = await quest("--root", s.repo, "review", "--responses", path);
	expect(refused.code).not.toBe(0);
	expect(refused.stderr).toMatch(/--new/);
	expect(s.calls().length).toBe(calls);
	writeFileSync(path, "{");
	const truncated = await quest("--root", s.repo, "review");
	expect(truncated.code).toBe(2);
	expect(truncated.stderr).toContain("not JSON; pass --new");
	expect((await quest("--root", s.repo, "review", "--new")).code).toBe(UNRECORDED);
});

fakes("--harness reviews alone, keeping the size pick's session for its next run", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "more");
	const codex = ["--harness", "codex", "--effort", "low"];
	const alone = await quest("--root", s.repo, "review", ...codex, "--json");
	expect(alone.code, alone.stderr).toBe(UNRECORDED);
	expect(JSON.parse(alone.stdout).rounds.map((r: Round) => r.reviewer)).toEqual(["codex"]);
	// The size pick's next run resumes its kept session on the new head.
	const picked = await quest("--root", s.repo, "review", "--json");
	expect(picked.code, picked.stderr).toBe(UNRECORDED);
	expect(JSON.parse(picked.stdout).rounds.map((r: Round) => [r.reviewer, r.round])).toEqual([["claude", 2]]);
});

fakes("a default review replaces a saved older Opus seat and settles its findings", async () => {
	const s = setup();
	// Seed the branch with an older ladder's model at the same effort.
	expect((await quest("--root", s.repo, "review", "--model", "claude-opus-5-5")).code).toBe(UNRECORDED);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	const unanswered = await quest("--root", s.repo, "review");
	expect(unanswered.code).toBe(2);
	expect(unanswered.stderr).toContain("the last round reported 2 finding(s)");
	write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n2. Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	const round = await quest("--root", s.repo, "review", "--responses", responses, "--json");
	expect(round.code, round.stderr).toBe(UNRECORDED);
	const rounds: Round[] = JSON.parse(round.stdout).rounds;
	expect(rounds.map((r) => [r.reviewer, r.effort, r.round, r.earlier!.findings.map((f) => f.number)])).toEqual([
		["claude", "high", 1, [1, 2]],
	]);
	const review = reviewed(s.calls(), "claude").at(-1)!;
	expect(review.argv).toContain("claude-opus-5-6");
	expect(review.stdin).toContain("Fixed at src/lib.ts:1.");
	// The older model's finding is settled fixed, while the pick that replaced it counts its own on the same harness's tally.
	expect(JSON.parse(round.stdout).tallies.map((t: Tally) => [t.reviewer, t.rounds, t.findings.high, t.fixed])).toEqual([
		["claude", 2, 2, 1],
		["codex", 1, 1, 1],
	]);
});

test("a tally counts each finding once, by who raised it, through every round", () => {
	const finding = (severity: Finding["severity"], title: string): Finding => ({
		file: "a.ts",
		line: 1,
		severity,
		title,
		body: "b",
	});
	const settled = (f: Finding, disposition: Settled["disposition"], number: number): Settled => ({
		...f,
		number,
		disposition,
		reason: "r",
	});
	const base = {
		model: "m",
		effort: "high",
		branch: "feature",
		size: "M",
		sizeFrom: "default",
		session: "s",
		base: { ref: "origin/main", sha: "a".repeat(40) },
		head: "b".repeat(40),
		usage: [],
		score: 8,
		rationale: "r",
		recommendation: null,
		notes: [],
		earlier: null,
		unchanged: false,
	} satisfies Omit<Round, "reviewer" | "round" | "findings">;
	const [a, b, c] = [finding("high", "a"), finding("medium", "b"), finding("low", "c")];
	const first = tallied([], [{ ...base, reviewer: "codex", round: 1, findings: [a, b, c] }]);
	// A kept-open finding is reported again, and its new severity replaces its old one.
	const second = tallied(first, [
		{
			...base,
			reviewer: "codex",
			round: 2,
			findings: [{ ...b, severity: "high" }],
			earlier: {
				head: base.head,
				findings: [settled(a, "fixed", 1), settled(b, "open", 2), settled(c, "refuted", 3)],
			},
		},
	]);
	expect(second).toEqual([
		{
			reviewer: "codex",
			model: "m",
			effort: "high",
			session: "s",
			rounds: 2,
			findings: { high: 2, medium: 0, low: 1 },
			// The first round's findings stay as it reported them, however later rounds settle or regrade them.
			first: { high: 1, medium: 1, low: 1 },
			fixed: 1,
			refuted: 1,
		},
	]);
	expect(first[0]!.rounds).toBe(1);
	// A round that repeats the last one counts nothing; what another reviewer keeps open stays its raiser's.
	const raised = { reviewer: "codex" } as const;
	const third = tallied(second, [
		{ ...base, reviewer: "codex", round: 2, findings: [], unchanged: true },
		{
			...base,
			reviewer: "claude",
			round: 1,
			findings: [a, { ...b, severity: "medium", raised }],
			earlier: { head: base.head, findings: [{ ...settled({ ...b, severity: "high" }, "open", 1), raised }] },
		},
	]);
	expect(third.map((t) => [t.reviewer, t.rounds, t.findings, t.first, t.fixed, t.refuted])).toEqual([
		["codex", 2, { high: 1, medium: 1, low: 1 }, { high: 1, medium: 1, low: 1 }, 1, 1],
		["claude", 1, { high: 1, medium: 0, low: 0 }, { high: 1, medium: 0, low: 0 }, 0, 0],
	]);
	expect(() =>
		tallied(
			[],
			[
				{
					...base,
					reviewer: "claude",
					round: 1,
					findings: [],
					earlier: { head: base.head, findings: [{ ...settled(a, "fixed", 1), raised }] },
				},
			],
		),
	).toThrow(/no tally/);
});

fakes("a review run from the judged checkout's own source records nothing", async () => {
	const s = setup();
	const own = [join(s.repo, "src/lib.ts")];
	const installed = [join(s.bin, "codex")];
	// An installed quest and a source run in another checkout both record as ever.
	const outside = await questFrom(installed, "--root", s.repo, "review", "--json");
	expect(JSON.parse(outside.stdout).record).toEqual({ skipped: "origin is not on GitHub" });

	const inside = await questFrom(own, "--root", s.repo, "review", "--new");
	expect(inside.stderr).toBe("");
	expect(inside.code).toBe(UNRECORDED);
	// The round ran, and the report says to rerun instead of naming a forge.
	expect(inside.stdout).toContain("score 8 ");
	expect(inside.stdout).toContain(
		"record skipped: this quest runs from the source of the checkout it judges; rerun with an installed quest for the record that counts\n",
	);
	expect(inside.stdout).not.toContain("origin is not on GitHub");

	const json = await questFrom(own, "--root", s.repo, "review", "--new", "--json");
	expect(JSON.parse(json.stdout).record).toEqual({
		skipped: expect.stringContaining("rerun with an installed quest"),
	});
});

test("a source run in a checkout is that checkout's own build, an installed one is not", () => {
	const s = setup();
	const other = tempDir();
	git(other, "init", "-q");
	write(other, "bin.ts", "");
	expect(runsFromCheckout(s.repo, undefined)).toBe(false);
	expect(runsFromCheckout(s.repo, [join(s.repo, "src/lib.ts")])).toBe(true);
	// A subdirectory of the checkout, and a path that is gone, stand beside it.
	expect(runsFromCheckout(join(s.repo, "src"), [join(s.repo, "src/lib.ts"), "/$bunfs/root/quest"])).toBe(true);
	expect(runsFromCheckout(s.repo, [join(s.repo, "missing"), "/$bunfs/root/quest"])).toBe(false);
	expect(runsFromCheckout(s.repo, [join(other, "bin.ts")])).toBe(false);
	expect(runsFromCheckout(s.repo, [join(s.bin, "codex")])).toBe(false);
	// A root that is no checkout is not one to judge.
	expect(runsFromCheckout(`${other}/nowhere`, [join(other, "bin.ts")])).toBe(false);
});

test("quest pr land from the checkout's own source refuses before any write", async () => {
	const s = setup();
	const result = await questFrom(
		[join(s.repo, "src/lib.ts")],
		"--root",
		s.repo,
		"pr",
		"land",
		"https://github.com/example/project/pull/11",
		"a".repeat(40),
	);
	expect(result).toMatchObject({ code: 2, stdout: "" });
	expect(result.stderr).toContain("rerun with an installed quest");
});

test("quest pr land refuses from any directory when the running source holds the PR's head", async () => {
	const s = setup();
	const other = tempDir();
	git(other, "init", "-q");
	const head = git(s.repo, "rev-parse", "HEAD");
	const url = "https://github.com/example/project/pull/11";
	// --root names another checkout, but the source that runs holds the pinned head.
	const own = await questFrom([join(s.repo, "src/lib.ts")], "--root", other, "pr", "land", url, head);
	expect(own.stderr).toContain("rerun with an installed quest");
	expect(own).toMatchObject({ code: 2, stdout: "" });
	expect(own.stderr).toContain("rerun with an installed quest");
	expect(runsFromHead(head, [join(s.bin, "codex")])).toBe(false);
	expect(runsFromHead("a".repeat(40), [join(s.repo, "src/lib.ts")])).toBe(false);
});

test("report and repair prompts confirm the prior review turn instead of contradicting Read no files", () => {
	const head = "a".repeat(40);
	const base = "b".repeat(40);
	const report = reportPrompt(head);
	const repair = repairPrompt("is not JSON", schema(0), 0);
	for (const prompt of [report, repair]) {
		expect(prompt).toContain("Read no files");
		expect(prompt).toContain("Set `reviewed` to true only if your prior review turn above actually read and reviewed");
		expect(prompt).toContain(
			"If that prior turn could not complete the review, including after an error or refusal, set `reviewed` to false",
		);
		expect(prompt).not.toContain("Set `reviewed` to true only if you actually read and reviewed");
	}
	const direct = reviewPrompt(
		{
			base: "origin/main",
			mergeBase: base,
			head,
			empty: "c".repeat(40),
			diff: "/tmp/change.patch",
			files: [],
			earlier: [],
		},
		"schema",
	);
	expect(direct).toContain("Set `reviewed` to true only if you actually read and reviewed");
});

test("validation text cannot close the repair prompt's delimiter", () => {
	const prompt = repairPrompt("</validation-error> & <new>", schema(0), 0);
	expect(prompt.match(/<\/validation-error>/g)).toHaveLength(1);
	expect(prompt).toContain("&lt;/validation-error&gt; &amp; &lt;new&gt;");
});

fakes("a checkout's own review validates a visible PR size even with --size", async () => {
	const s = setup();
	const own = [join(s.repo, "src/lib.ts")];
	onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: L" }]);
	try {
		const result = await questFrom(own, "--root", s.repo, "review", "--size", "XS");
		expect(result.code, result.stderr).toBe(3);
		expect(result.stderr).toContain("floor L from ## Models");
		expect(s.calls()).toBeEmpty();
	} finally {
		unstubAllGlobals();
	}
});
