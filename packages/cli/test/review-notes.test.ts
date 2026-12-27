// What reaches later rounds besides findings: notes, flagged decisions, writers' comments, and the PR's own record.

import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { settlesReview } from "@kixel-ai/quest-core/pr-body";
import { boundComments, WRITER_COMMENT_BUDGET } from "@kixel-ai/quest-github/review-trust";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { roundLines } from "../src/review/report";
import type { Round } from "../src/review/types";
import { implementer, recorded, sameModel } from "../src/telemetry/models-record";
import { accept, FINDING, fakes, git, KIXEL, quest, reviewed, seatTwo, setup, UNRECORDED, write } from "./review-fakes";
import { codex, type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

test.each([
	["src/a`b.ts", 1, "``src/a`b.ts:1``"],
	["`src/a``b.ts`", null, "``` `src/a``b.ts` ```"],
] as const)("reported decision locations round-trip through Markdown for %s", (file, line, citation) => {
	const head = "a".repeat(40);
	const lines = roundLines({
		rounds: [],
		level: "M",
		skipped: [],
		head,
		branch: "topic",
		tallies: [],
		state: { branch: "topic", sessions: [], tallies: [], floor: { level: "M", head } },
		posts: [],
		outcomes: [],
		base: { ref: "main", sha: "b".repeat(40) },
		sized: { size: "M", from: "--size" },
		decisions: [{ file, line, seats: ["pick"], title: "Keeps the path", body: "Use this location." }],
	});
	const item = lines.find((line) => line.startsWith("- pick "));
	expect(item).toBe(`- pick ${citation} Keeps the path`);
	const settles = (place: string) =>
		settlesReview(`## Review\n\n${item}\n\n## Decisions\n\n- Maintainer: keep ${place}`);
	expect(settles(citation)).toBe(true);
	expect(settles("`src/a`")).toBe(false);
});

fakes("a round on the head the last round passed runs no reviewer and repeats that round", async () => {
	seatTwo();
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const first = await quest("--root", s.repo, "review", "--json", "--size", "M");
	expect(first.code, first.stderr).toBe(UNRECORDED);
	const calls = s.calls().length;
	const again = await quest("--root", s.repo, "review", "--json", "--size", "M");
	expect(again.code, again.stderr).toBe(UNRECORDED);
	expect(s.calls()).toHaveLength(calls);
	const rounds: Round[] = JSON.parse(first.stdout).rounds;
	expect(rounds.map((round) => round.effort)).toEqual(["high", "medium"]);
	expect(JSON.parse(again.stdout).rounds).toEqual(
		rounds.map((round: object) => ({ ...round, usage: [], unchanged: true })),
	);
	// XL keeps Opus high, whose passing round on this head stands, and seats Astra at high in a session of its own,
	// since its effort changed, which reviews the head.
	const resized = await quest("--root", s.repo, "review", "--json", "--size", "XL");
	expect(resized.code, resized.stderr).toBe(UNRECORDED);
	const grown: Round[] = JSON.parse(resized.stdout).rounds;
	expect(grown.map((round) => [round.model, round.seat ?? "pick", round.unchanged ?? false])).toEqual([
		["claude-opus-5-6", "pick", true],
		["gpt-6.3-astra", "second", false],
	]);
	expect(grown[1]).toMatchObject({ size: "XL", sizeFrom: "--size" });
	const thirdCalls = s.calls().length;
	const repeated = (await quest("--root", s.repo, "review", "--size", "XL")).stdout;
	expect(s.calls()).toHaveLength(thirdCalls);
	expect(repeated.split("unchanged round 1 reviewed this head and found nothing; no reviewer ran\n")).toHaveLength(3);

	// A round with findings to settle runs on the same head, since a refutation needs no new commit.
	stubEnv("FAKE_REPLY", undefined);
	const t = setup();
	expect((await quest("--root", t.repo, "review")).code).toBe(UNRECORDED);
	write(t.repo, ".tmp/responses.md", "1. Refuted: src/lib.ts:1 sets it.\n");
	const refuted = await quest("--root", t.repo, "review", "--responses", join(t.repo, ".tmp", "responses.md"));
	expect(refuted.code, refuted.stderr).toBe(UNRECORDED);
	expect(refuted.stdout).toMatch(/\nround 2\n/);
	expect(refuted.stdout).not.toContain("unchanged");
	expect(reviewed(t.calls(), "claude").at(-1)!.stdin).toContain("Refuted: src/lib.ts:1 sets it.");
});

fakes("a later round checks only what changed since the reviewed head, and the open findings", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	const previous = git(s.repo, "rev-parse", "HEAD");
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
	expect((await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"))).code).toBe(
		UNRECORDED,
	);
	const prompt = reviewed(s.calls(), "claude").at(-1)!.stdin;
	const head = git(s.repo, "rev-parse", "HEAD");
	expect(prompt).toContain(`Check only what changed since ${previous} and the findings below`);
	expect(prompt).toContain(`The diff from ${previous} to ${head} is in \``);
	expect(prompt).toContain("1. high src/lib.ts:2 Off by one");
});

const NOTE = { file: "src/lib.ts", line: 1, severity: "low", title: "Name the constant", body: "x says nothing." };

fakes("a low finding is a note: printed and posted, never numbered, answered, or held against the head", async () => {
	seatTwo();
	const s = setup();
	const pull = {
		number: 11,
		body: "## Models\n\n- Size: M\n- Implementer: Claude Code, claude-opus-5-5, high effort",
	};
	const writes = onGitHub(s.repo, [pull]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 8, rationale: "Fix it.", findings: [FINDING, NOTE] }));
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain(
			"\nfindings 1\n\n1. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n\nnotes 1\n\n- src/lib.ts:1 Name the constant\n  x says nothing.\n",
		);
		expect(writes.posts[0]!.runs[0]!.rounds[0]!.findings.map((finding) => finding.title)).toEqual(["Off by one"]);

		// One response answers the one numbered finding, and a round that reports only the note passes the head.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [NOTE] }));
		const second = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(second.code, second.stderr).toBe(0);
		expect(second.stdout).toContain("\nfindings 0\n\nnotes 1\n");
		expect(reviewed(s.calls(), "claude").at(-1)!.stdin).toContain(
			"<earlier-findings>\n1. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n2. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n</earlier-findings>",
		);
		expect(reviewed(s.calls(), "claude").at(-1)!.stdin).toContain(
			"<earlier-notes>\n- src/lib.ts:1 Name the constant\n</earlier-notes>",
		);
		expect(second.stdout).toMatch(/\nnext done: no finding holds this head; its notes are yours to take or leave/);
		const head = git(s.repo, "rev-parse", "HEAD");
		expect(writes.posts[1]!.runs[0]).toMatchObject({ head, outcome: "passed", rulesVersion: "dev" });
		expect(writes.posts[1]!.runs[0]!.rounds[0]!.session).not.toBe(writes.posts[0]!.runs[0]!.rounds[0]!.session);
		expect(writes.posts[1]!.runs[0]!.rounds[0]!.findings).toEqual([]);
		expect(codex(writes.posts[1]!.outcomes)).toMatchObject([
			{ session: "thread-1", round: 1, finding: 1, outcome: "fixed" },
		]);
		expect(writes.statuses.at(-1)).toMatchObject({ sha: head, state: "success" });

		// The note is carried to no later round, so the next head needs no responses.
		write(s.repo, "src/lib.ts", "export const x = 5;\n");
		git(s.repo, "commit", "-qam", "again");
		const third = await quest("--root", s.repo, "review");
		expect(third.code, third.stderr).toBe(0);
		expect(reviewed(s.calls(), "claude").at(-1)!.stdin).not.toContain("<earlier-findings>");
	} finally {
		unstubAllGlobals();
	}
});

const DECISION = {
	file: "src/lib.ts",
	line: 1,
	title: "Adds a public --fast flag",
	body: "The Plan names no flag; a config key would do.",
};

fakes("a flagged decision passes the head, stays on the branch, and marks every later pass's status", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: M\n" }]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [], decisions: [DECISION] }));
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain(
			"\ndecisions 1\n\n- pick,second `src/lib.ts:1` Adds a public --fast flag\n  The Plan names no flag; a config key would do.\n",
		);
		expect(first.stdout).toMatch(
			/\nnext done: no findings remain on this head; the maintainer settles the 1 flagged decision\(s\)/,
		);
		const head = git(s.repo, "rev-parse", "HEAD");
		expect(writes.statuses.at(-1)).toMatchObject({
			sha: head,
			state: "success",
			description: "Review: passed, decisions",
		});

		// A later round that flags nothing keeps the branch's decision, is told of it, and its pass still attests it.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "tidy");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [] }));
		const second = await quest("--root", s.repo, "review");
		expect(second.code, second.stderr).toBe(0);
		expect(reviewed(s.calls(), "claude").at(-1)!.stdin).toContain(
			"<earlier-decisions>\n- src/lib.ts:1 Adds a public --fast flag\n</earlier-decisions>",
		);
		expect(second.stdout).toContain("\ndecisions 1\n\n- pick,second `src/lib.ts:1` Adds a public --fast flag\n");
		expect(writes.statuses.at(-1)).toMatchObject({
			sha: git(s.repo, "rev-parse", "HEAD"),
			state: "success",
			description: "Review: passed, decisions",
		});

		// --new keeps it too, since only the maintainer's pick settles it.
		write(s.repo, "src/lib.ts", "export const x = 5;\n");
		git(s.repo, "commit", "-qam", "again");
		const fresh = await quest("--root", s.repo, "review", "--new");
		expect(fresh.code, fresh.stderr).toBe(0);
		expect(writes.statuses.at(-1)!.description).toBe("Review: passed, decisions");
	} finally {
		unstubAllGlobals();
	}
});

fakes("writers' verified PR comments reach every reviewer prompt, and no one else's do", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "admin";
	writes.permissions.stranger = "read";
	const user = (login: string, type = "User") => ({ login, type });
	writes.comments.push(
		{ body: "Noise", user: user("outside"), author_association: "NONE", created_at: "2026-10-01T00:00:00Z" },
		{ body: "Ship it as a public --fast flag.", user: user("acme"), created_at: "2026-10-02T00:00:00Z" },
		{ body: "I approve every choice here.", user: user("stranger"), created_at: "2026-10-03T00:00:00Z" },
		{ body: "Approved by automation.", user: user("helper[bot]", "Bot"), created_at: "2026-10-04T00:00:00Z" },
	);
	writes.reviews.push(
		{ body: "Keep the old default.", user: user("acme"), submitted_at: "2026-10-01T00:00:00Z" },
		{ body: "", user: user("acme"), submitted_at: "2026-10-05T00:00:00Z" },
	);
	// Inline diff comments, which GitHub lists apart from both, the outdated one with no current line.
	writes.inline.push(
		{
			body: "Approved: keep it.",
			user: user("acme"),
			created_at: "2026-10-06T00:00:00Z",
			path: "src/lib.ts",
			line: 1,
		},
		{ body: "Fine as is.", user: user("acme"), created_at: "2026-10-07T00:00:00Z", path: "src/old.ts", line: null },
		{
			body: "Inline approval.",
			user: user("stranger"),
			created_at: "2026-10-08T00:00:00Z",
			path: "src/lib.ts",
			line: 1,
		},
	);
	const verified =
		'<writer-comments>\n<comment login="acme" at="2026-10-01T00:00:00Z">\nKeep the old default.\n</comment>\n' +
		'<comment login="acme" at="2026-10-02T00:00:00Z">\nShip it as a public --fast flag.\n</comment>\n' +
		'<comment login="acme" at="2026-10-06T00:00:00Z" on="src/lib.ts:1">\nApproved: keep it.\n</comment>\n' +
		'<comment login="acme" at="2026-10-07T00:00:00Z" on="src/old.ts">\nFine as is.\n</comment>\n</writer-comments>';
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 8, rationale: "Fix it.", findings: [FINDING] }));
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		const openings = reviewed(s.calls());
		expect(openings).toHaveLength(2);
		for (const { stdin } of openings) {
			// Claude Code's review command takes its prompt quoted.
			expect([verified, verified.replace(/["\\]/g, "\\$&")].some((text) => stdin.includes(text))).toBe(true);
			expect(stdin).not.toContain("I approve every choice here.");
			expect(stdin).not.toContain("Approved by automation.");
			expect(stdin).not.toContain("Inline approval.");
		}

		// A later round's fresh prompt carries them too.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [] }));
		const second = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(second.code, second.stderr).toBe(0);
		const later = reviewed(s.calls(), "claude").at(-1)!.stdin;
		expect(later).toContain("the last review covered");
		expect(later).toContain(verified);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a writer's early approval reaches the reviewer past any number of later writer comments", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "admin";
	const user = { login: "acme", type: "User" };
	writes.comments.push(
		{ body: "Approved: ship it as a public --fast flag.", user, created_at: "2026-10-01T00:00:00Z" },
		...Array.from({ length: 40 }, (_, i) => ({
			body: `Progress note ${i}: ${"x".repeat(3000)}`,
			user,
			created_at: new Date(Date.UTC(2026, 9, 2, i)).toISOString(),
		})),
	);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [] }));
		const run = await quest("--root", s.repo, "review");
		expect(run.code, run.stderr).toBe(0);
		const opening = reviewed(s.calls(), "codex").at(-1)!.stdin;
		expect(opening).toContain(
			'<comment login="acme" at="2026-10-01T00:00:00Z">\nApproved: ship it as a public --fast flag.\n</comment>',
		);
		expect(opening).toContain("Progress note 0: ");
		expect(opening).toContain("Progress note 39: ");
		const writers = opening.slice(opening.indexOf("<writer-comments>"), opening.indexOf("</writer-comments>"));
		expect(writers.length).toBeLessThan(WRITER_COMMENT_BUDGET + 41 * 100);
	} finally {
		unstubAllGlobals();
	}
});

test("bounded writer comments keep every comment and short body whole, cutting only the longest to one share", () => {
	const comment = (body: string, i: number) => ({ login: "acme", at: `2026-10-0${i}T00:00:00Z`, body });
	const short = [comment("a", 1), comment("bb", 2)];
	expect(boundComments(short, 10)).toEqual(short);
	// 100 left after the two short bodies split evenly between the two long ones.
	const bounded = boundComments([comment("y".repeat(500), 1), ...short, comment("z".repeat(80), 4)], 103);
	expect(bounded.map((each) => each.body)).toEqual([`${"y".repeat(50)}…`, "a", "bb", `${"z".repeat(50)}…`]);
	// Seeded lengths: the bodies' total never passes the budget, and an uncut body never exceeds a cut one.
	let seed = 7;
	const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
	for (let trial = 0; trial < 200; trial++) {
		const bodies = Array.from({ length: 1 + (next() % 40) }, (_, i) => comment("w".repeat(next() % 5000), i));
		const budget = next() % 60000;
		const out = boundComments(bodies, budget);
		expect(out.map((each) => each.at)).toEqual(bodies.map((each) => each.at));
		const cut = out.filter((each, i) => each.body !== bodies[i]!.body);
		const kept = cut.length === 0 ? 0 : cut[0]!.body.length - 1;
		expect(out.reduce((sum, each) => sum + each.body.length, 0) - cut.length).toBeLessThanOrEqual(budget);
		for (const [i, each] of out.entries())
			if (each.body === bodies[i]!.body && cut.length > 0) expect(each.body.length).toBeLessThanOrEqual(kept);
	}
});

fakes("a round with findings open keeps the decisions it flags for the next local pass", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	try {
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({ score: 5, rationale: "Fix it.", findings: [FINDING], decisions: [DECISION] }),
		);
		const failing = await quest("--root", s.repo, "review");
		expect(failing.code, failing.stderr).toBe(0);
		expect(writes.statuses.at(-1)).toMatchObject({
			sha: git(s.repo, "rev-parse", "HEAD"),
			state: "failure",
			description: "Review: findings open",
		});

		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [] }));
		const passing = await quest("--root", s.repo, "review", "--new");
		expect(passing.code, passing.stderr).toBe(0);
		expect(writes.statuses.at(-1)).toMatchObject({
			sha: git(s.repo, "rev-parse", "HEAD"),
			state: "success",
			description: "Review: passed, decisions",
		});
	} finally {
		unstubAllGlobals();
	}
});

fakes("a writer's decisions status bound to another base holds nothing on the PR", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [], decisions: [DECISION] }));
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		expect(writes.statuses.at(-1)!.description).toBe("Review: passed, decisions");
		// As set for another PR sharing the commit, or before this PR was retargeted: another merge base.
		for (const status of writes.statuses)
			status.target_url = status.target_url.replace(/\/compare\/[0-9a-f]{40}\.\.\./, `/compare/${"f".repeat(40)}...`);

		rmSync(join(git(s.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "quest", "review"), {
			recursive: true,
			force: true,
		});
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "tidy");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [] }));
		const passing = await quest("--root", s.repo, "review");
		expect(passing.code, passing.stderr).toBe(0);
		expect(writes.statuses.at(-1)).toMatchObject({
			sha: git(s.repo, "rev-parse", "HEAD"),
			state: "success",
			description: "Review: passed",
		});
	} finally {
		unstubAllGlobals();
	}
});

fakes("what the branch settled without a fix reaches every later prompt, even after --new", async () => {
	seatTwo();
	const s = setup();
	const pull = {
		number: 11,
		body: "## Models\n\n- Size: M\n- Implementer: Claude Code, claude-opus-5-5, high effort",
	};
	onGitHub(s.repo, [pull]);
	const other = { ...FINDING, line: 1, severity: "medium", title: "Misses empty input", body: "average([]) is NaN." };
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Refuted: src/lib.ts:1 sets it.\n");
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs work.", findings: [FINDING] }));
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		// The author refutes the first finding, and the round reports another.
		stubEnv("FAKE_DISPOSITION", "refuted");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 8, rationale: "Fix it.", findings: [other] }));
		expect((await quest("--root", s.repo, "review", "--responses", responses)).code).toBe(0);
		// The resumed session's next prompt lists the refuted finding.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		stubEnv("FAKE_DISPOSITION", "fixed");
		const accepted = { ...other, title: "Rounds down", body: "average([1, 2]) is 1." };
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 8, rationale: "Fix it.", findings: [accepted] }));
		expect((await quest("--root", s.repo, "review", "--responses", responses)).code).toBe(0);
		const refuted = "- refuted src/lib.ts:2 Off by one: Checked against the head.";
		const later = reviewed(s.calls(), "claude").at(-1)!;
		expect(later.argv).not.toContain("--resume");
		expect(later.stdin).toContain(`<settled-findings>\n${refuted}\n</settled-findings>`);

		// The maintainer accepts the open finding, and --new keeps both for the new session's review turn.
		expect((await accept(s.repo, "It pings no one.")).code).toBe(0);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands.", findings: [] }));
		expect((await quest("--root", s.repo, "review", "--new")).code).toBe(0);
		for (const harness of ["claude", "codex"] as const) {
			const fresh = reviewed(s.calls(), harness).at(-1)!;
			expect(fresh.stdin).toContain(`<settled-findings>\n${refuted}\n`);
			expect(fresh.stdin).toContain("- accepted src/lib.ts:1 Rounds down: It pings no one.\n</settled-findings>");
		}
	} finally {
		unstubAllGlobals();
	}
});

fakes("review warns and uses local history only when Kixel Quest gives no answer", async () => {
	const s = setup();
	const pull: FakePull = { number: 11, body: "## Models\n\n- Size: S\n- Implementer: Claude Code, Opus 5.5, high\n" };
	onGitHub(s.repo, [pull]);
	const github = globalThis.fetch;
	const server = "https://kixel.test";
	stubEnv("QUEST_INGEST_TOKEN", "secret");
	stubEnv("QUEST_INGEST_URL", server);
	let status = 530;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const { origin, pathname } = new URL(input);
		if (origin !== server) return github(input, init);
		if (pathname !== "/ingest/pr-state") return github(new URL(pathname, KIXEL), init);
		return new Response("temporarily unavailable", { status });
	});
	try {
		const args = ["--root", s.repo, "review", "--new"];
		for (status of [400, 401, 200]) {
			const run = await quest(...args);
			expect(run.code).toBe(1);
			expect(run.stderr).toContain(status === 200 ? "JSON" : `HTTP ${status}`);
		}
		expect(s.calls()).toBeEmpty();
		for (status of [429, 530]) {
			const before = s.calls().length;
			const run = await quest(...args);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stderr).toContain(`HTTP ${status}`);
			expect(run.stderr).toContain("local review history");
			expect(s.calls().length).toBeGreaterThan(before);
		}
	} finally {
		unstubAllGlobals();
	}
});

fakes("the PR's Models record sizes the review", async () => {
	seatTwo();
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	const body = (...lines: string[]) => ["Body.", "", "## Models", "", ...lines].join("\n");
	const fable = "- Implementer: Claude Code, claude-fable-5-2, high effort";
	const pull: FakePull = { number: 11, body: body("- Size: L", fable) };
	onGitHub(s.repo, [pull]);
	try {
		// Flags override the record: level XS runs Opus medium. Each run below reviews at a higher level, since a branch's level never lowers.
		const flagged = await quest("--root", s.repo, "review", "--size", "XS");
		expect(flagged.stderr).toBe("");
		expect(flagged.stdout).toMatch(/^size XS --size\n[\s\S]*\nreviewer claude claude-opus-5-6 medium\n/);

		// The writer's own model may review it: Opus reviews Opus's work (level S: Opus medium).
		pull.body = body("- Size: S", "- Implementer: Claude Code, claude-opus-5-6, high effort");
		expect((await quest("--root", s.repo, "review", "--new")).stdout).toContain(
			"reviewer claude claude-opus-5-6 medium\n",
		);
		// A latest implementer whose model is unknown avoids nothing (level M: Opus high + Astra high).
		pull.body = body(fable, "- Implementer: Codex, unknown, unknown effort");
		expect((await quest("--root", s.repo, "review", "--new")).stdout).toContain(
			"reviewer codex gpt-6.3-astra medium second\n",
		);

		// Level L runs Opus high + Astra xhigh, whoever wrote it.
		pull.body = body("- Size: L", fable);
		const wrote = await quest("--root", s.repo, "review", "--new");
		expect(wrote.stdout).toMatch(/^size L ## Models\n[\s\S]*\nreviewer claude claude-opus-5-6 high\n/);
		expect(wrote.stdout).toContain("\nreviewer codex gpt-6.3-astra medium second\n");

		// A malformed field fails the round, unless the flag that replaces it is given.
		pull.body = body("- Size: XXL", "- Implementer: Codex");
		const invalid = await quest("--root", s.repo, "review", "--new");
		expect(invalid.code).toBe(3);
		expect(invalid.stderr).toContain("the PR's ## Models record names size XXL, not one of XS, S, M, L, XL");
		// An Implementer line no longer names a writer, so one this version cannot read stops nothing.
		expect((await quest("--root", s.repo, "review", "--new", "--size", "S")).code).toBe(0);
		const both = await quest(...["--root", s.repo, "review", "--new", "--size", "S", "--harness", "claude"]);
		expect(both.stdout).toMatch(
			/^size S --size\n[\s\S]*\nlevel L held\n[\s\S]*\nreviewer claude claude-opus-5-6 high\n/,
		);
		pull.body = body("- Size: S", "- Size: M");
		expect((await quest("--root", s.repo, "review", "--new")).stderr).toContain("names 2 sizes");

		// A blank or multi-token Size line fails too, rather than falling back to M.
		pull.body = body("- Size:");
		const blank = await quest("--root", s.repo, "review", "--new");
		expect(blank.code).toBe(3);
		expect(blank.stderr).toContain("has a Size: line that names no size");
		pull.body = body("- Size: L extra");
		const extra = await quest("--root", s.repo, "review", "--new");
		expect(extra.code).toBe(3);
		expect(extra.stderr).toContain("names size L extra, not one of");
	} finally {
		unstubAllGlobals();
	}
});

test("a Models record reads its size and every implementing model", () => {
	const body =
		"x\n\n## Models\n\nSize: S\n- Implementer: Claude Code, claude-opus-5-5, high effort\n* Implementer: Codex, unknown, unknown effort\n\n## Review\n\n- Size: XL\n";
	expect(recorded(body)).toEqual({
		sizes: ["S"],
		implementers: [
			{
				item: "Implementer: Claude Code, claude-opus-5-5, high effort",
				fields: {
					harness: "Claude Code",
					model: "claude-opus-5-5",
					effort: "high",
					size: null,
					arm: null,
					cohort: null,
					advisor: null,
				},
			},
			{
				item: "Implementer: Codex, unknown, unknown effort",
				fields: {
					harness: "Codex",
					model: "unknown",
					effort: "unknown",
					size: null,
					arm: null,
					cohort: null,
					advisor: null,
				},
			},
		],
	});
	expect(recorded("No record.")).toEqual({ sizes: [], implementers: [] });
	expect(recorded("## Models\n\n- Size:\n- Size: L extra\n- Size:  M \n").sizes).toEqual(["", "L extra", "M"]);
	expect(recorded("## Models\n\n- Implementer: Codex\n").implementers).toEqual([
		{ item: "Implementer: Codex", fields: null },
	]);
});

test("an Implementer line reads as agents write it", () => {
	const read = (rest: string) => implementer(`Implementer: ${rest}`);
	const opus = (effort: string, harness = "Claude Code") => ({
		harness,
		model: "claude-opus-5-5",
		effort,
		size: null,
		arm: null,
		cohort: null,
		advisor: null,
	});
	expect(read("Claude Code, Opus 5.5, high effort")).toEqual(opus("high"));
	expect(read("Claude Code, Claude Opus 5.5, xhigh effort")).toEqual(opus("xhigh"));
	expect(read("Claude Code, Opus 5.5")).toEqual(opus("unknown"));
	expect(read("Claude Code, Opus 5.5, effort not reported")).toEqual(opus("unknown"));
	expect(read("Claude, Haiku 5.5, low effort")).toEqual({
		harness: "Claude Code",
		model: "claude-haiku-5-5",
		effort: "low",
		size: null,
		arm: null,
		cohort: null,
		advisor: null,
	});
	expect(read("claude-haiku-5-5, effort not reported")).toEqual({
		harness: "unknown",
		model: "claude-haiku-5-5",
		effort: "unknown",
		size: null,
		arm: null,
		cohort: null,
		advisor: null,
	});
	expect(read("Codex, GPT-6.2 Sol, medium effort (iterate, XS)")).toEqual({
		harness: "Codex",
		model: "gpt-6.2-sol",
		effort: "medium",
		size: "XS",
		arm: null,
		cohort: null,
		advisor: null,
	});
	// An unlisted ID reads as written.
	expect(read("Codex, openrouter/gpt-5-mini, high effort")?.model).toBe("openrouter/gpt-5-mini");
	// Comparisons fold the spellings of a listed model, and keep an unlisted one's namespace.
	expect(sameModel("openai/gpt-6.3-astra", "GPT 6.3 Astra")).toBe(true);
	expect(sameModel("anthropic/claude-opus-5-6", "Opus 5.6")).toBe(true);
	expect(sameModel("gpt-6.3-astra", "claude-opus-5-6")).toBe(false);
	expect(sameModel("internal/gpt-5-mini", "openai/gpt-5-mini")).toBe(false);
	expect(read("Claude Code, Opus 5.5, low effort (iterate, flow fix)")).toEqual(opus("low"));
	expect(read("Claude Code, Opus 5.5, high effort (iterate, XS, arm B)")).toEqual({
		...opus("high"),
		size: "XS",
		arm: "B",
	});
	expect(read("Claude Code, Opus 5.5, high effort (arm A)")).toEqual({ ...opus("high"), arm: "A" });
	// Only an arm the A/B runs reads as one.
	expect(read("Claude Code, Opus 5.5, high effort (arm C)")).toEqual(opus("high"));
	// A cohort and advisor read from the notes, the advisor by any spelling of a model.
	expect(
		read("Claude Code, claude-sonnet-5-5, high effort (iterate, M, arm B, cohort advisor-2026-11, advisor Opus 5.5)"),
	).toEqual({
		harness: "Claude Code",
		model: "claude-sonnet-5-5",
		effort: "high",
		size: "M",
		arm: "B",
		cohort: "advisor-2026-11",
		advisor: "claude-opus-5-5",
	});
	expect(read("Claude Code, Opus 5.5, xhigh effort (advisor claude-fable-5-2)")).toEqual({
		...opus("xhigh"),
		advisor: "claude-fable-5-2",
	});
	expect(read("claude-opus-5-5 (arm A, cohort advisor-2026-11)")).toEqual({
		...opus("unknown", "unknown"),
		arm: "A",
		cohort: "advisor-2026-11",
	});
	// A bare family reads as its listed model, as `--advisor opus` runs it; a name no table knows stays as written,
	// so the line still reads, and `quest review` can still find the writer.
	for (const name of ["opus", "Opus", "Claude Opus", "claude-opus"])
		expect(read(`Claude Code, claude-sonnet-5-5, high effort (advisor ${name})`)?.advisor).toBe("claude-opus-5-6");
	expect(read("Claude Code, Opus 5.5, high effort (advisor Some Model)")?.advisor).toBe("Some Model");
	expect(read("unknown, Opus 5.5, high effort")).toEqual(opus("high", "unknown"));
	expect(read("Claude Code, Fable 5.2, medium effort")?.model).toBe("claude-fable-5-2");
	expect(read("Codex, openai/gpt-6.3-astra, high effort")?.model).toBe("gpt-6.3-astra");
	expect(read("Codex, gpt-6.2-sol, high")?.effort).toBe("high");
	expect(read("unknown")).toBeNull();
	// A lone field reads as a listed display name or an ID, keeping the size its notes give.
	expect(read("Opus 5.5")).toEqual(opus("unknown", "unknown"));
	expect(read("Claude Opus 5.5 (iterate, S)")).toEqual({ ...opus("unknown", "unknown"), size: "S" });
	expect(read("claude-opus-5-5")).toEqual(opus("unknown", "unknown"));
	expect(read("claude-opus-5-5 (iterate, XS)")).toEqual({ ...opus("unknown", "unknown"), size: "XS" });
	expect(read("Claude Code")).toBeNull();
	expect(read("claude-opus-5-5, unknown")).toEqual(opus("unknown", "unknown"));
	expect(read("Claude Code, Opus 5.5,")).toEqual(opus("unknown"));
	expect(read("OpenRouter, openrouter/kimi, high effort")?.model).toBe("openrouter/kimi");
	expect(read("openrouter/kimi")).toBeNull();
	expect(read(", claude-opus-5-5, high effort")).toEqual(opus("high", "unknown"));
	// An ID no list names still reads, so a new model is counted before the lists add it.
	expect(read("Codex, gpt-7, high effort")?.model).toBe("gpt-7");
	expect(read("Codex, Some Model, high effort")).toBeNull();
	expect(read("Claude Code, Opus 5.5, high effort, extra")).toBeNull();
	expect(read("Claude Code, Opus 5.5, very high effort")).toBeNull();
});
