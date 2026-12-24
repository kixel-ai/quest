import { afterEach, expect, test, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	createReadStream,
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SIZES } from "@kixel-ai/quest-core";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import {
	type Advice,
	AdviseBusyError,
	type AdviseDependencies,
	type Advising,
	adviceLines,
	advise,
	adviseFile,
	advisors,
	parseAdvice,
	untrackedSession,
} from "../src/review/advise";
import {
	ReviewInputError,
	ReviewLimitError,
	STATUS_TIMEOUT_MS,
	UnansweredError,
	UnrunError,
} from "../src/review/errors";
import { agyEnvironment } from "../src/review/harnesses/agy";
import { ADVICE as LADDER } from "../src/review/models";
import { ABORT_GRACE_MS } from "../src/review/process";
import { review } from "../src/review/review";
import { beside } from "../src/review/sandbox";
import { agyToken } from "../src/review/seatbelt";
import { lockFile } from "../src/sys/lock";
import { PROVIDER_QUOTA_PATH_ENV, readProviderQuota, recordObservedLimit } from "../src/telemetry/provider-quota";
import { type Pull, sessionRecords } from "../src/telemetry/sessions";
import { tempDir } from "./fixture";
import { agyFakes, caseInsensitive, fakes, git, quest, type Setup, setup, without, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

const ADVICE: Advice = {
	approaches: [
		{ name: "Patch", summary: "Fix the off-by-one.", tradeoffs: "Leaves the loop." },
		{ name: "Redesign", summary: "Reduce over the list.", tradeoffs: "A larger diff." },
	],
	recommendation: "Redesign",
	verdict: "revise",
	beyond: false,
	rationale: "The loop is what keeps breaking.",
	steps: ["Replace the loop with a reduce."],
};

/** Ask with the fakes as `s` set them up, recording what was queued. */
async function asked(
	s: Setup,
	options: Partial<Parameters<typeof advise>[0]> = {},
	{
		number = 7,
		body = "PR-BODY text",
		signal,
		pull = async () => ({
			url: `https://github.com/acme/proj/pull/${number}`,
			body,
			repository: "acme/proj",
			number,
		}),
	}: { number?: number; body?: string; signal?: AbortSignal; pull?: AdviseDependencies["pull"] } = {},
) {
	const queued: Advising[] = [];
	const advised = await advise(
		{ root: s.repo, question: "Three rounds keep finding off-by-ones.", ...options },
		{
			env: process.env,
			pull,
			...(signal !== undefined && { signal }),
			queue: (session) => queued.push(session),
			now: () => Date.parse("2026-11-28T10:00:00Z"),
		},
	);
	return { advised, queued };
}

test("the advice ladder asks Neon then Opus 5.6, raising effort at M", () => {
	const ask = (level: (typeof SIZES)[number]) => advisors({}, level).map((e) => `${e.model} ${e.effort}`);
	for (const level of ["XS", "S"] as const)
		expect(ask(level)).toEqual(["gemini-4-neon medium", "claude-opus-5-6 medium"]);
	for (const level of ["M", "L", "XL"] as const)
		expect(ask(level)).toEqual(["gemini-4-neon high", "claude-opus-5-6 high"]);
	// No advisor ever runs at low.
	for (const level of SIZES) expect(LADDER[level].models.every((e) => e.effort !== "low")).toBe(true);
});

test("--harness asks only that harness's entry at the level, over which --model and --effort never fall through", () => {
	expect(advisors({ harness: "claude", effort: "high" }, "S")).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
	]);
	expect(advisors({ harness: "agy" }, "XL")).toEqual([{ harness: "agy", model: "gemini-4-neon", effort: "high" }]);
	expect(() => advisors({ model: "claude-fable-5-2" }, "M")).toThrow(ReviewInputError);
});

test("advice must compare at least two approaches and recommend one of them", () => {
	expect(parseAdvice(ADVICE)).toEqual(ADVICE);
	expect(() => parseAdvice({ ...ADVICE, approaches: ADVICE.approaches.slice(1) })).toThrow("schema");
	expect(() => parseAdvice({ ...ADVICE, verdict: "maybe" })).toThrow("schema");
	expect(() => parseAdvice({ ...ADVICE, beyond: "no" })).toThrow("schema");
	expect(() => parseAdvice({ ...ADVICE, recommendation: "Rewrite" })).toThrow("did not compare");
});

fakes("quest advise reads the current PR with REST core exhausted", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "Current branch proposal" }]);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname !== "/graphql") return new Response("core quota exhausted", { status: 403 });
		return github(input, init);
	});
	try {
		stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
		const run = await quest("--root", s.repo, "advise", "--harness", "claude", "check proposal");
		expect(run.code, run.stderr).toBe(0);
		expect(s.calls().some((call) => call.stdin.includes("Current branch proposal"))).toBe(true);
	} finally {
		unstubAllGlobals();
	}
});

agyFakes("a packaging-only request hands back advice to change the CLI", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify({ ...ADVICE, recommendation: "Patch", beyond: true }));
	const run = await quest("--root", s.repo, "advise", "--limit", "fix the packaging only", "the build keeps failing");
	expect(run.code).toBe(0);
	expect(run.stdout).toContain("verdict revise, beyond the request's limit");
	expect(run.stdout).not.toMatch(/^next /m);
	const turn = s.calls().find((call) => call.argv[0] !== "models")!;
	expect(turn.stdin).toContain("## The request's limit\n\nfix the packaging only");
});

agyFakes("advice on a PR decision can recommend keeping the design without accepting findings", async () => {
	const s = setup();
	const advice: Advice = {
		approaches: [
			{ name: "Keep", summary: "Keep the current loop.", tradeoffs: "Preserves explicit ordering." },
			ADVICE.approaches[1]!,
		],
		recommendation: "Keep",
		verdict: "keep",
		beyond: false,
		rationale: "The explicit ordering makes the loop easier to read.",
		steps: [],
	};
	stubEnv("FAKE_ASK", JSON.stringify(advice));
	const run = await quest("--root", s.repo, "advise", "Should this PR keep the loop or use a reduction?");
	expect(run.code).toBe(0);
	expect(run.stdout).toContain("verdict keep\n");
	expect(run.stdout).toContain("recommendation Keep\n");
	expect(run.stdout).not.toMatch(/^next /m);
});

test("an untracked session is sent at token-max's captured price, or unpriced and incomplete without one", () => {
	const at = { harness: "agy", session: "conv", cwd: "/w", start: 1 };
	const reported = { model: "gemini-4-neon", effort: "high", input: 1000, cached: 400, output: 90, end: 9 };
	expect(untrackedSession({ ...at, untracked: reported })).toMatchObject({
		start: 1,
		end: 9,
		models: [{ model: "gemini-4-neon", input: 600, cacheRead: 400, output: 90, cost: 0, complete: false }],
		cost: 0,
		complete: false,
	});
	// A CLI that counts cached tokens apart from its input never makes a negative count.
	expect(untrackedSession({ ...at, untracked: { ...reported, input: 5, cached: 9 } }).models[0]!.input).toBe(0);
	const captured = {
		start: 3,
		end: 7,
		models: [
			{
				model: "gemini-4-neon",
				effort: "high",
				input: 1200,
				cacheWrite: 0,
				cacheRead: 500,
				output: 95,
				cost: 2,
				complete: true,
			},
		],
		cost: 2,
		complete: true,
		catalogRevision: "rev",
	};
	expect(untrackedSession({ ...at, untracked: { ...reported, captured } })).toMatchObject(captured);
});

test("an advising session is attributed to its pinned PR with the advising role", () => {
	const session = untrackedSession({
		harness: "agy",
		session: "conv",
		cwd: "/w",
		start: Date.parse("2026-11-06T10:00:00Z"),
		untracked: {
			model: "gemini-4-neon",
			effort: "high",
			input: 100,
			cached: 0,
			output: 10,
			end: Date.parse("2026-11-06T10:05:00Z"),
		},
	});
	const pull: Pull = {
		number: 7,
		url: "https://github.com/acme/proj/pull/7",
		branch: "quest/m0/a",
		repository: "acme/proj",
		state: "open",
		created: Date.parse("2026-11-06T09:00:00Z"),
		closed: null,
		body: "",
	};
	const records = sessionRecords({
		repository: "acme/proj",
		sessions: [session],
		evidence: [],
		pulls: [pull],
		waits: [],
		since: 0,
		pins: new Map([["agy\0conv", { pull: pull.url, branch: "quest/m0/a", role: "advising", origin: "acme/proj" }]]),
	});
	expect(records.get(session)).toMatchObject({
		harness: "agy",
		role: "advising",
		pulls: [7],
		quest: "quest/m0/a.md",
		models: [{ model: "gemini-4-neon", input: 100, cacheRead: 0, output: 10, complete: false }],
		split: null,
	});
});

agyFakes("agy answers first, read-only from a private export, and its tokens are kept and queued", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", "outer");
	const { advised, queued } = await asked(s);
	expect(advised.entry).toEqual(LADDER.M.models[0]);
	expect(advised.call.advice).toEqual(ADVICE);
	const turns = s.calls().filter((call) => call.argv[0] !== "models");
	expect(turns).toHaveLength(1);
	const [turn] = turns;
	expect(turn!.argv).toEqual(
		expect.arrayContaining(["--agent", "quest-advisor", "--dangerously-skip-permissions", "--disable-slash-commands"]),
	);
	// The coordinating session's Antigravity variables never reach it.
	expect(turn!.env.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
	expect(turn!.cwd.startsWith(s.repo)).toBe(false);
	const files = turn!.workspace!;
	expect(files["head/src/lib.ts"]).toBe("export const x = 2;\n");
	expect(files["diff-1.diff"]).toContain("+export const x = 2;");
	// The reply's schema lies in the turn's directory, the only one Seatbelt lets agy read on macOS.
	const schema = turn!.argv[turn!.argv.indexOf("--json-schema") + 1]!;
	expect(schema).toBe(join(dirname(turn!.cwd), "schema.json"));
	expect(JSON.parse(files["schema.json"]!).required).toContain("recommendation");
	const rules = JSON.parse(files["settings.json"]!).permissions.deny as string[];
	expect(rules).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "read_url(*)", "mcp(*)"]));
	// The base's instructions, not the head's, and the question, PR, and REVIEW.md reach the advisor.
	expect(files[".agents/agents/quest-advisor.md"] ?? files["workspace/.agents/agents/quest-advisor.md"]).toContain(
		"BASE-ROOT rule",
	);
	expect(turn!.stdin).toContain("Three rounds keep finding off-by-ones.");
	expect(turn!.stdin).toContain("PR-BODY text");
	expect(turn!.stdin).toContain("BASE-REVIEW rule");
	expect(queued).toEqual([
		expect.objectContaining({
			harness: "agy",
			session: "conversation-ask",
			branch: "feature",
			pull: "https://github.com/acme/proj/pull/7",
			role: "advising",
			untracked: expect.objectContaining({ model: "gemini-4-neon", input: 1000, cached: 400, output: 90 }),
		}),
	]);
});

// agy 1.6.1 resolves a rule's path, so a rule naming Fedora's `/run/host`, a link to `/`, denied every read.
test.skipIf(process.platform === "win32")(
	"agy's read rules leave out a link back to the turn's directory or its parents, and keep every other",
	() => {
		const base = realpathSync(tempDir());
		const root = join(base, "agent", "review");
		mkdirSync(join(root, "head"), { recursive: true });
		mkdirSync(join(base, "store"));
		// Resolved without opening it, since an open can block forever, as macOS's `/home` does under a LaunchAgent.
		writeFileSync(join(root, "sealed"), "", { mode: 0 });
		const links = {
			parent: "..",
			filesystem: "/",
			self: "agent/review",
			inside: "agent/review/head",
			sealed: "agent/review/sealed",
			chain: "parent",
			elsewhere: "store",
			dangling: "missing",
			loop: "loop",
		};
		for (const [name, target] of Object.entries(links)) symlinkSync(target, join(base, name));
		const rules = beside(root).filter((path) => dirname(path) === base);
		expect(rules).toEqual(["dangling", "elsewhere", "loop", "store"].map((name) => join(base, name)));
		// A path that may appear later is judged alike.
		const later = [join(base, "parent"), join(base, "login")];
		expect(beside(root, later)).toContain(join(base, "login"));
		expect(beside(root, later)).not.toContain(join(base, "parent"));
	},
);

agyFakes("the advisor reads the quest as the base assigned it, not as the branch rewrote it", async () => {
	const s = setup();
	git(s.repo, "checkout", "-q", "main");
	write(s.repo, "quest/m0/a.md", "# [L] BASE-QUEST goal\n");
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "quest");
	git(s.repo, "push", "-q", "origin", "main");
	git(s.repo, "checkout", "-qb", "quest/m0/a");
	write(s.repo, "quest/m0/a.md", "# [S] HEAD-QUEST remainder\n");
	git(s.repo, "commit", "-qam", "Rewrite the quest as its remainder");
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	// A blank limit is no limit.
	const { advised } = await asked(s, { limit: " " });
	expect(advised.call.limit).toBeNull();
	const [turn] = s.calls().filter((call) => call.argv[0] !== "models");
	expect(turn!.stdin).toContain("BASE-QUEST goal");
	expect(turn!.stdin).not.toContain("HEAD-QUEST");
	// The branch's commits tell what it tried along the way.
	expect(turn!.stdin).toMatch(
		/## The branch's commits, oldest first\n\n- [0-9a-f]+ Rewrite the quest as its remainder/,
	);
	expect(turn!.stdin).toContain("None: the request sets no limit");
});

agyFakes("a branch is advised as often as asked, one call at a time, and the advice only informs", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify({ ...ADVICE, verdict: "accept" }));
	await asked(s);
	const { advised } = await asked(s);
	const state = JSON.parse(readFileSync(adviseFile(join(s.repo, ".git"), "feature"), "utf8"));
	expect(state.calls).toHaveLength(2);
	expect(state.calls[1]).toMatchObject({ level: "M", skipped: [] });
	// Whatever the verdict, the output hands the PR to the asker with no `next` step and no authority to accept.
	const lines = adviceLines(advised);
	expect(lines.some((line) => /^next /.test(line) || line.includes("--accept"))).toBe(false);
	expect(lines).toContain("verdict accept");
	// A call still running on the branch holds its lock, so another refuses before any advisor runs.
	const release = await lockFile(`${adviseFile(join(s.repo, ".git"), "feature")}.lock`);
	const calls = s.calls().length;
	await expect(asked(s)).rejects.toThrow(AdviseBusyError);
	expect(s.calls()).toHaveLength(calls);
	await release!();
	await asked(s);
});

agyFakes("the PR's size, or its held review level, picks the advisor's effort", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	const effort = async (body: string, number = 7) => (await asked(s, {}, { number, body })).advised.entry.effort;
	// A PR's size in its record, read as a review reads it, gives the level at medium risk.
	expect(await effort("## Models\n\n- Size: S\n")).toBe("medium");
	expect(await effort("## Models\n\n- Size: M\n")).toBe("high");
	expect(await effort("no record")).toBe("high");
	// A PR with a review holds the level it reached, whatever its size says; a later PR from the branch starts over.
	stubEnv("FAKE_ASK", undefined);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	await review(
		{ root: s.repo, size: "L", fresh: true },
		{
			env: process.env,
			queue: () => {},
			identify: async () => ({ repository: "acme/proj", repositoryId: 1, number: 7 }),
		},
	);
	stubEnv("FAKE_REPLY", undefined);
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	expect(await effort("## Models\n\n- Size: S\n")).toBe("high");
	// The held level needs no size, so a record that names two breaks nothing.
	expect(await effort("## Models\n\n- Size: S\n- Size: M\n")).toBe("high");
	// The first PR merged; its remainder starts the same branch over from the base.
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	git(s.repo, "commit", "-qam", "remainder");
	expect(await effort("## Models\n\n- Size: S\n", 8)).toBe("medium");
	// A branch with no PR takes its size at medium risk, defaulting to M, even after a review of the branch at L.
	const none = await asked(s, {}, { pull: async () => null });
	expect(none.advised.call).toMatchObject({ level: "M" });
});

agyFakes("every PR asks Neon first, with no exploration draw", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	for (const number of [1, 2, 3, 4, 7]) {
		const { advised } = await asked(s, {}, { number });
		expect(advised.entry).toEqual(LADDER.M.models[0]);
	}
});

agyFakes("each model passed over is recorded and printed, and the ladder falls on to the next that runs", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_OFFLINE", "1");
	const { advised } = await asked(s);
	expect(advised.entry).toEqual(LADDER.M.models[1]);
	expect(advised.call.skipped).toHaveLength(1);
	expect(advised.call.skipped[0]).toMatchObject({ harness: "agy", model: "gemini-4-neon", effort: "high" });
	expect(adviceLines(advised)).toContain(`skipped agy gemini-4-neon high ${advised.call.skipped[0]!.reason}`);
	// --harness never falls through: its one model failing is the outage.
	await expect(asked(s, { harness: "agy" })).rejects.toThrow();
});

agyFakes("an interrupt during a stalled PR lookup ends the call at once and frees the branch", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	const interrupted = new AbortController();
	// A lookup backing off from a rate limit, which the interrupt arrives during.
	const stalled = () => {
		interrupted.abort(new Error("quest advise was interrupted"));
		return new Promise<never>(() => {});
	};
	await expect(asked(s, {}, { signal: interrupted.signal, pull: stalled })).rejects.toThrow("interrupted");
	expect(s.calls()).toHaveLength(0);
	await asked(s);
});

agyFakes("agy offline, too old, or on a host that cannot confine it, passes the question on", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_OFFLINE", "1");
	const offline = await asked(s);
	expect(offline.advised.entry.harness).toBe("claude");
	// Claude reads the change from a diff written as a review's is, not a plain `git diff`.
	const claude =
		(await asked(s, { harness: "claude" })).advised && s.calls().find((call) => call.argv.includes("--model"));
	expect(claude!.stdin).toMatch(/diff-1\.diff` holds `git diff [0-9a-f]+\.\.[0-9a-f]+`/);
	stubEnv("FAKE_OFFLINE", undefined);
	// An agy older than 1.5.18 reads a `file://` URI past its read rules.
	stubEnv("FAKE_AGY_VERSION", "1.5.17");
	expect((await asked(s)).advised.entry.harness).toBe("claude");
	stubEnv("FAKE_AGY_VERSION", undefined);
	// A workspace inside a repository would load that repository's agent configuration.
	const inside = join(s.repo, ".tmp", "run");
	mkdirSync(inside, { recursive: true, mode: 0o700 });
	stubEnv("XDG_RUNTIME_DIR", inside);
	const confined = await asked(s);
	expect(confined.advised.entry.harness).toBe("claude");
	// agy never ran a turn in either case.
	expect(s.calls().filter((call) => call.argv.includes("quest-advisor"))).toHaveLength(0);
});

test.if(!["win32", "darwin"].includes(process.platform) && caseInsensitive)(
	"agy passes the question on where it cannot be confined, as on a case-insensitive volume",
	async () => {
		const s = setup();
		stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
		const { advised } = await asked(s);
		expect(advised.entry.harness).toBe("claude");
		expect(advised.call.skipped[0]).toMatchObject({ harness: "agy", reason: "not supported" });
	},
);

test.if(process.platform === "darwin")(
	"on macOS agy runs under Seatbelt, which refuses a login kept in a file and starts no other program",
	async () => {
		const s = setup();
		stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
		// Seatbelt confines the status check too, which starts the fake script's interpreter, so the check fails
		// rather than the volume's case refusing agy.
		const confined = await asked(s);
		expect(confined.advised.entry.harness).toBe("claude");
		expect(confined.advised.call.skipped[0]).toMatchObject({ harness: "agy", reason: "unavailable" });
		expect(s.calls().filter((call) => call.argv[0] === "models")).toHaveLength(0);
		// agy must read a login kept in a file, which its file tool could then read under another spelling.
		const token = agyToken(process.env.HOME!);
		mkdirSync(dirname(token), { recursive: true });
		writeFileSync(token, "token\n");
		const filed = await asked(s);
		expect(filed.advised.entry.harness).toBe("claude");
		expect(filed.advised.call.skipped[0]).toMatchObject({ harness: "agy", reason: "not supported" });
		expect(s.calls().filter((call) => call.argv.includes("quest-advisor"))).toHaveLength(0);
	},
);

agyFakes("an agy turn cut off mid-stream passes the question on and keeps what it spent", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_CUT", "1");
	const { advised, queued } = await asked(s);
	expect(advised.entry.harness).toBe("claude");
	expect(queued).toHaveLength(2);
	expect(queued[0]).toMatchObject({
		harness: "agy",
		session: "conversation-ask",
		untracked: { input: 300, cached: 0, output: 20 },
	});
	expect(queued[0]!.untracked!.end).toBeLessThanOrEqual(queued[1]!.start);
});

agyFakes("a 0-token agy 429 limit passes the question on without queueing an incomplete agy session", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_FAILS", "agy");
	stubEnv("FAKE_LIMITED", "1");
	const { advised, queued } = await asked(s);
	expect(advised.entry).toEqual(LADDER.M.models[1]);
	expect(advised.call.skipped).toMatchObject([{ harness: "agy", reason: expect.stringContaining("usage limit") }]);
	expect(advised.call.sessions.map((each) => each.harness)).toEqual(["claude"]);
	expect(queued.map((each) => each.harness)).toEqual(["claude"]);
});

agyFakes("a non-limit failed agy turn with no reported tokens is still queued as incomplete", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_FAILS", "agy");
	stubEnv("FAKE_NO_RESULT", "1");
	const { advised, queued } = await asked(s);
	expect(advised.entry).toEqual(LADDER.M.models[1]);
	expect(advised.call.sessions.map((each) => each.harness)).toEqual(["agy", "claude"]);
	expect(queued.map((each) => each.harness)).toEqual(["agy", "claude"]);
	expect(queued[0]).toMatchObject({ harness: "agy", untracked: { input: 0, cached: 0, output: 0 } });
});

agyFakes.each([
	["0", "exit status 0"],
	["3", "exit status 3"],
	["SIGKILL", "terminated by signal SIGKILL"],
])("an agy turn that exits %s without a result reports its advisor phase and how it ended", async (how, ended) => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_NO_RESULT", how);
	await expect(asked(s, { harness: "agy" })).rejects.toThrow(`agy printed no result in the advisor phase (${ended})`);
});

fakes("a call on a fork's own PR queues its sessions for that fork", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	const pull = async () => ({
		url: "https://github.com/ann/proj/pull/3",
		body: "",
		repository: "ann/proj",
		number: 3,
		fork: { repository: "ann/proj", id: 7 },
	});
	const { queued } = await asked(s, {}, { pull });
	expect(queued.length).toBeGreaterThan(0);
	expect(queued.every((each) => each.base?.repository === "ann/proj" && each.base.id === 7)).toBe(true);
	// Upstream's PR names no fork, so its sessions keep the base the sender resolves.
	expect((await asked(s)).queued.every((each) => each.base === undefined)).toBe(true);
});

fakes("when Neon is missing, Opus 5.6 advises read-only or reports an outage", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	without(s, "agy");
	// With agy missing, Opus 5.6 answers.
	const opus = await asked(s);
	expect(opus.advised.entry).toEqual(LADDER.M.models[1]);
	expect(opus.advised.call.skipped.map((skip) => skip.harness)).toEqual(["agy"]);
	const claude = s.calls().find((call) => call.argv.includes("--model"))!;
	expect(claude.argv).toEqual(
		expect.arrayContaining(["--model", "claude-opus-5-6", "--effort", "high", "--permission-mode", "dontAsk"]),
	);
	// The answer's session is queued; Claude's transcript is token-max's to read.
	expect(opus.queued.map((each) => [each.harness, each.role, each.untracked])).toContainEqual([
		"claude",
		"advising",
		undefined,
	]);
	// No advisor remains when Claude is also logged out.
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("FAKE_FAILS", "claude");
	await expect(asked(s)).rejects.toBeInstanceOf(UnrunError);
});

/** Hang Claude's status check, resolving `started` once its descendant holds the FIFO and `gone` once every holder exits. */
function hangStatus(s: Setup) {
	const fifo = join(s.bin, "..", "hang");
	execFileSync("mkfifo", [fifo]);
	stubEnv("FAKE_HANG_STATUS", fifo);
	stubEnv("FAKE_FAILS", "claude");
	const reader = createReadStream(fifo);
	const started = new Promise<void>((done) => reader.once("open", () => done()));
	const gone = new Promise<void>((done) => reader.once("close", () => done()));
	reader.resume();
	return { started, gone };
}

fakes("a status check that never answers counts its model unavailable, stopping what it started", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	without(s, "agy");
	const { started, gone } = hangStatus(s);
	// The probe's deadline runs on a mocked clock, set before the check starts it.
	vi.useFakeTimers();
	let asking: Promise<unknown>;
	try {
		asking = asked(s).catch((caught: unknown) => caught);
		await started;
		vi.advanceTimersByTime(STATUS_TIMEOUT_MS);
	} finally {
		vi.useRealTimers();
	}
	// Claude is the last advisor, so with agy missing too, no advisor remains.
	const error = await asking;
	expect(error).toBeInstanceOf(UnrunError);
	expect((error as Error).message).toContain(
		`\`claude auth status\` did not finish within ${STATUS_TIMEOUT_MS / 1000}s`,
	);
	// The descendant holding the check's pipes went with it.
	await gone;
});

fakes("an interrupt during a hung status check stops the question rather than passing it on", async () => {
	const s = setup();
	without(s, "agy");
	const { started, gone } = hangStatus(s);
	const interrupted = new AbortController();
	const asking = asked(s, {}, { signal: interrupted.signal }).catch((caught: unknown) => caught);
	await started;
	interrupted.abort(new Error("interrupted"));
	const error = await asking;
	expect(error).not.toBeInstanceOf(UnrunError);
	expect((error as Error).message).toBe("interrupted");
	await gone;
});

fakes(
	"an interrupted status check returns once its grace period ends, even with a pipe held outside its group",
	async () => {
		const s = setup();
		without(s, "agy");
		const { started } = hangStatus(s);
		stubEnv("FAKE_ESCAPE", "1");
		const interrupted = new AbortController();
		const asking = asked(s, {}, { signal: interrupted.signal }).catch((caught: unknown) => caught);
		await started;
		const escaped = Number(readFileSync(`${process.env.FAKE_HANG_STATUS}.pid`, "utf8"));
		// PID 0 would signal the test runner's own process group.
		expect(escaped).toBeGreaterThan(0);
		try {
			// The grace period runs on a mocked clock, and the escaped process still holds the pipes when it ends.
			vi.useFakeTimers();
			try {
				interrupted.abort(new Error("interrupted"));
				vi.advanceTimersByTime(ABORT_GRACE_MS);
			} finally {
				vi.useRealTimers();
			}
			expect(((await asking) as Error).message).toBe("interrupted");
		} finally {
			process.kill(escaped, "SIGKILL");
		}
	},
);

agyFakes("when no advisor can run, the question fails as unavailable and saves no call", async () => {
	const s = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	const error = await asked(s).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(UnrunError);
	expect(() => readFileSync(adviseFile(join(s.repo, ".git"), "feature"))).toThrow();
	const run = await quest("--root", s.repo, "advise", "stuck");
	expect(run.code).toBe(3);
});

agyFakes("an unusable reply passes the question on, and a call that got no advice is still kept", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify({ nope: true }));
	const error = await asked(s).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(UnansweredError);
	// Every advisor replied and spent tokens, so the call is kept, but it holds no advice.
	const path = adviseFile(join(s.repo, ".git"), "feature");
	const state = JSON.parse(readFileSync(path, "utf8"));
	expect(state.calls.map((call: { advice: unknown }) => call.advice)).toEqual([null]);
	// Each model that replied unusably is recorded as passed over, though none answered.
	expect(state.calls[0].skipped.map((skip: { reason: string }) => skip.reason)).toEqual([
		"unusable reply",
		"unusable reply",
	]);
	// Every advisor ran, so it is a failure, not the usage error a corrupt state file is below.
	expect((await quest("--root", s.repo, "advise", "stuck")).code).toBe(1);
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	const run = await quest("--root", s.repo, "advise", "stuck", "again");
	expect(run.code).toBe(0);
	expect(run.stdout).toContain("verdict revise");
	expect(run.stdout).toContain("level M");
	expect(run.stdout).toContain("recommendation Redesign");
	writeFileSync(path, "{");
	expect((await quest("--root", s.repo, "advise", "again")).code).toBe(2);
});

fakes("quest advise skips exhausted local agy from snapshot or observed 429 without spawning agy", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	const now = Date.parse("2026-11-28T10:00:00Z");
	const resets = "2026-11-29T00:00:00Z";
	const snapshot = join(s.bin, "..", "provider-quota.json");
	writeFileSync(
		snapshot,
		JSON.stringify({
			updatedAt: new Date(now - 60_000).toISOString(),
			providers: {
				agy: {
					remainingPercent: 0,
					resetsAt: resets,
					models: { "gemini-4-neon": { remainingPercent: 0, resetsAt: resets } },
				},
			},
		}),
	);
	stubEnv(PROVIDER_QUOTA_PATH_ENV, snapshot);

	const fromSnapshot = await asked(s);
	expect(fromSnapshot.advised.entry).toEqual(LADDER.M.models[1]);
	expect(fromSnapshot.advised.call.skipped).toEqual([
		expect.objectContaining({
			harness: "agy",
			model: "gemini-4-neon",
			reason: `usage limit, resets ${resets}`,
		}),
	]);
	expect(s.calls().some((call) => call.argv[0] === "models" || call.argv.includes("--agent"))).toBe(false);

	// Observed 429 cache without snapshot also short-circuits and preserves resetsAt on --harness agy.
	stubEnv(PROVIDER_QUOTA_PATH_ENV, undefined);
	expect(recordObservedLimit("agy", "gemini-4-neon", Date.parse(resets), process.env, now)).toBe(true);
	const fromObserved = await asked(s);
	expect(fromObserved.advised.entry).toEqual(LADDER.M.models[1]);
	expect(fromObserved.advised.call.skipped[0]).toMatchObject({
		harness: "agy",
		reason: `usage limit, resets ${resets}`,
	});
	const direct = await asked(s, { harness: "agy" }).catch((error: unknown) => error);
	expect(direct).toBeInstanceOf(ReviewLimitError);
	expect((direct as ReviewLimitError).until).toBe(Date.parse(resets));
	expect(s.calls().some((call) => call.argv[0] === "models" || call.argv.includes("--agent"))).toBe(false);
});

agyFakes("a live agy advise 429 caches the observed reset so the next advise skips agy instantly", async () => {
	const s = setup();
	stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
	stubEnv("FAKE_FAILS", "agy");
	stubEnv("FAKE_LIMITED", "1");

	const first = await asked(s);
	expect(first.advised.entry).toEqual(LADDER.M.models[1]);
	expect(first.advised.call.skipped[0]).toMatchObject({
		harness: "agy",
		reason: "usage limit, resets 2030-03-17T17:46:40Z",
	});
	const agyCallsAfterFirst = s
		.calls()
		.filter((call) => call.argv[0] === "models" || call.argv.includes("--agent")).length;
	expect(agyCallsAfterFirst).toBeGreaterThan(0);
	expect(readProviderQuota(process.env, Date.parse("2026-11-28T10:00:00Z"))).toMatchObject({
		agy: { remainingPercent: 0, resetsAt: "2030-03-17T17:46:40.000Z" },
	});

	// Next call fails over immediately with zero new agy subprocesses.
	const second = await asked(s);
	expect(second.advised.entry).toEqual(LADDER.M.models[1]);
	const agyCallsAfterSecond = s
		.calls()
		.filter((call) => call.argv[0] === "models" || call.argv.includes("--agent")).length;
	expect(agyCallsAfterSecond).toBe(agyCallsAfterFirst);
});

test("agyEnvironment strips SSH markers on Linux only when keyring is unlocked and no token file exists", () => {
	const home = tempDir();
	const sshEnv: NodeJS.ProcessEnv = {
		HOME: home,
		DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
		SSH_CONNECTION: "100.64.0.1 12345 100.64.0.2 22",
		SSH_CLIENT: "100.64.0.1 12345 22",
		SSH_TTY: "/dev/pts/0",
		SSH_AUTH_SOCK: "/tmp/agent.sock",
	};

	const stripped = agyEnvironment(sshEnv, "linux", () => true);
	expect(stripped.SSH_CONNECTION).toBeUndefined();
	expect(stripped.SSH_CLIENT).toBeUndefined();
	expect(stripped.SSH_TTY).toBeUndefined();
	expect(stripped.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
	expect(stripped.DBUS_SESSION_BUS_ADDRESS).toBe(sshEnv.DBUS_SESSION_BUS_ADDRESS);

	// Locked or absent keyring keeps SSH markers untouched (prevents headless hangs/prompts).
	expect(agyEnvironment(sshEnv, "linux", () => false)).toBe(sshEnv);

	// Non-SSH sessions skip probing the keyring altogether.
	const probe = vi.fn(() => true);
	const localEnv = { HOME: home, DBUS_SESSION_BUS_ADDRESS: sshEnv.DBUS_SESSION_BUS_ADDRESS };
	expect(agyEnvironment(localEnv, "linux", probe)).toBe(localEnv);
	expect(probe).not.toHaveBeenCalled();

	// Non-Linux platforms keep SSH markers untouched.
	expect(agyEnvironment(sshEnv, "darwin", () => true)).toBe(sshEnv);
	expect(agyEnvironment(sshEnv, "win32", () => true)).toBe(sshEnv);

	// Linux without a D-Bus session keeps SSH markers untouched.
	const noDbus = { ...sshEnv, DBUS_SESSION_BUS_ADDRESS: "" };
	expect(agyEnvironment(noDbus, "linux", () => true)).toBe(noDbus);

	// Linux with a file-based token keeps SSH markers without probing the keyring.
	const token = agyToken(home);
	mkdirSync(dirname(token), { recursive: true });
	writeFileSync(token, "token\n");
	expect(agyEnvironment(sshEnv, "linux", probe)).toBe(sshEnv);
	expect(probe).not.toHaveBeenCalled();
});

agyFakes(
	"on Linux over SSH with an unlocked keyring and no token file, agy receives no SSH_* session markers",
	async () => {
		const s = setup();
		const busctl = join(s.bin, "busctl");
		writeFileSync(busctl, "#!/bin/sh\necho 'b false'\n");
		chmodSync(busctl, 0o755);
		stubEnv("FAKE_ASK", JSON.stringify(ADVICE));
		stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
		stubEnv("SSH_CONNECTION", "100.64.0.1 12345 100.64.0.2 22");
		stubEnv("SSH_CLIENT", "100.64.0.1 12345 22");
		stubEnv("SSH_TTY", "/dev/pts/0");

		await asked(s);
		const agyCalls = s.calls().filter((call) => call.argv[0] === "models" || call.argv.includes("--agent"));
		expect(agyCalls.length).toBeGreaterThan(0);
		for (const call of agyCalls) {
			expect(call.env.SSH_CONNECTION).toBeUndefined();
			expect(call.env.SSH_CLIENT).toBeUndefined();
			expect(call.env.SSH_TTY).toBeUndefined();
		}
	},
);
