import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { REFERENCE_LINE } from "../packages/core/src/core";
import { ReviewLimitError, UnansweredError, ask, classed, review } from "../packages/cli/src/review";
import { tempDir } from "./fixture";
import { writeTokens } from "./kixel-fakes";
import { type Call, at, fakes, git, grokRuns, narrowPath, quest, setup, write } from "./review-fakes";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";
import { codexReset, type FakePull, onGitHub, riskFile, classifying, reviewersOf, moveBase } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

test("a classifier reply below its change's floor is refused", () => {
	const reply = { tier: "low", reason: "Only a plan.", class: null };
	expect(() => classed(reply, [], "medium", "the reply")).toThrow("the reply names low, below the medium");
	expect(classed({ ...reply, tier: "high" }, [], "medium", "the reply").tier).toBe("high");
});

fakes(
	"the classifier sees every hunk, whatever the head's attributes and bytes say",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes the output." }));
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		// A head that marks its source binary.
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		write(s.repo, ".gitattributes", "src/lib.ts -diff\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "hide the hunks");
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		const [call] = classifying(s.calls());
		expect(call!.stdin).toContain("-export const x = 1;\n+export const x = 3;");
		expect(call!.stdin).not.toContain("Binary files");
		// Bytes that are not UTF-8, before any NUL byte is in the diff, would decode to far more characters, so they go down the file path too.
		writeFileSync(join(s.repo, "src/bin.ts"), Buffer.alloc(150_000, 0xff));
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "plant invalid UTF-8");
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		const bin = classifying(s.calls()).at(-1)!;
		expect(bin.stdin).not.toContain("\uFFFD");
		expect(bin.stdin).toContain("or holds binary data");
		// A NUL byte planted in another file, which Git calls binary itself, or a real binary keeps its bytes out of the
		// prompt, which names the file of the whole diff instead.
		write(s.repo, "src/nul.ts", "export const y = 1;\0\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "plant a NUL byte");
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		const nul = classifying(s.calls()).at(-1)!;
		expect(nul.stdin).not.toContain("\0");
		expect(nul.stdin).toContain("or holds binary data");
		expect(Object.values(nul.readable!)[0]).toContain("+export const y = 1;\0");
		// Past the budget, the prompt holds the stat and names a file of the attribute-free diff, which the turn may read.
		write(s.repo, "src/big.ts", `${"export const z = 1;\n".repeat(11_000)}`);
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "grow past the budget");
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		const big = classifying(s.calls()).at(-1)!;
		expect(big.stdin).not.toContain("<diff>\n\n+");
		const dir = big.argv[big.argv.indexOf("--add-dir") + 1]!;
		const [name, patch] = Object.entries(big.readable!)[0]!;
		expect(big.stdin).toContain(`\`${join(dir, name)}\`, which holds`);
		expect(patch).toContain("+export const x = 3;");
		expect(patch).toContain("+export const y = 1;\0");
		expect(patch).toContain("+export const z = 1;");
		// The scratch directory is gone once the classifier has answered.
		expect(existsSync(dir)).toBe(false);
	},
	20_000,
);

fakes("a submodule update the local git config hides still counts as a changed path", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `vendor/` - vendored code ships as is"])));
	git(s.repo, "config", "diff.ignoreSubmodules", "all");
	const commit = git(s.repo, "rev-parse", "HEAD");
	git(s.repo, "update-index", "--add", "--cacheinfo", `160000,${commit},vendor/lib`);
	git(s.repo, "commit", "-qm", "vendor a library");
	expect(git(s.repo, "diff", "--name-only", "origin/main", "HEAD", "--", "vendor")).toBe("");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toContain(
		"\nrisk high it changes vendor/lib, which is always high: vendored code ships as is\n",
	);
});

fakes(
	"the diffs reviewers are told to run show every change, whatever the config and the head's attributes hide",
	async () => {
		const s = setup();
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		// The local config hides gitlinks and runs a helper that prints nothing, and the head marks its source binary.
		git(s.repo, "config", "diff.ignoreSubmodules", "all");
		git(s.repo, "config", "diff.external", "true");
		const hide = (value: string, message: string) => {
			write(s.repo, "src/lib.ts", `export const x = ${value};\n`);
			write(s.repo, ".gitattributes", "src/lib.ts -diff\n");
			git(s.repo, "add", ".");
			git(
				s.repo,
				"update-index",
				"--add",
				"--cacheinfo",
				`160000,${git(s.repo, "rev-parse", "HEAD")},vendor/lib`,
			);
			git(s.repo, "commit", "-qm", message);
		};
		// The patches the reviewer may read, which the fake Claude Code records from its `--add-dir`.
		const read = (call: Call, name: string) => {
			const dir = call.argv[call.argv.indexOf("--add-dir") + 1]!;
			expect(call.stdin).toContain(`\`${join(dir, name)}\``);
			return call.readable![name]!;
		};
		hide("3", "hide the change");
		expect(git(s.repo, "diff", "origin/main", "HEAD")).toBe("");
		expect((await quest("--root", s.repo, "review", "--harness", "claude")).code).toBe(0);
		const first = at(s.calls(), "high")[0]!;
		expect(first.stdin).toContain("never a plain `git diff`");
		const whole = read(first, "change.patch");
		expect(whole).toContain("-export const x = 1;\n+export const x = 3;");
		expect(whole).toContain("+Subproject commit");
		// Gone once the round is done.
		expect(existsSync(first.argv[first.argv.indexOf("--add-dir") + 1]!)).toBe(false);

		const previous = git(s.repo, "rev-parse", "HEAD");
		hide("4", "hide another change");
		write(s.repo, ".tmp/responses.md", "None.\n");
		const responses = join(s.repo, ".tmp/responses.md");
		const later = await quest("--root", s.repo, "review", "--harness", "claude", "--responses", responses);
		expect(later.code, later.stderr).toBe(0);
		const resumed = at(s.calls(), "high").at(-1)!;
		expect(resumed.stdin).toContain(`your last review covered ${previous}`);
		// The same directory as the first round's, so the resumed turn's flags match.
		expect(resumed.argv).toEqual(
			expect.arrayContaining(["--add-dir", first.argv[first.argv.indexOf("--add-dir") + 1]!]),
		);
		expect(read(resumed, "since.patch")).toContain("-export const x = 3;\n+export const x = 4;");
		expect(read(resumed, "change.patch")).toContain("+export const x = 4;");
	},
	20_000,
);

fakes("without a logged-in Claude Code, Codex classifies", async () => {
	const s = setup();
	// Only git and the fake Codex are on PATH, so no Claude Code install outside the fakes is found either.
	const only = join(s.bin, "..", "codex-only");
	mkdirSync(only);
	symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(only, "git"));
	symlinkSync(join(s.bin, "codex"), join(only, "codex"));
	stubEnv("PATH", only);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toContain("classifier codex gpt-6.2-sol low thread-classify\n");
	const call = s.calls().find((each) => each.argv[1] === "--json")!;
	expect(call.argv.slice(0, 2)).toEqual(["exec", "--json"]);
	expect(call.argv).toContain('model_reasoning_effort="low"');
	expect(call.argv).toContain('sandbox_mode="read-only"');
	// The classifier may read the diff in parts, so only the user's connected apps are off.
	expect(call.argv).toContain("features.apps=false");
	expect(call.argv).not.toContain("features.shell_tool=false");
	const file = call.argv[call.argv.indexOf("--output-schema") + 1]!;
	expect(JSON.parse(readFileSync(file, "utf8")).required).toEqual(["tier", "reason"]);
	// Each schema has a file named by its content, since every worktree of the clone, on any release, writes there.
	const report = s.calls().find((each) => each.argv[1] === "resume")!;
	const reportFile = report.argv[report.argv.indexOf("--output-schema") + 1]!;
	expect(dirname(reportFile)).toBe(dirname(file));
	expect([basename(file), basename(reportFile)]).toEqual([
		expect.stringMatching(/^schema-[0-9a-f]{16}\.json$/),
		expect.stringMatching(/^schema-[0-9a-f]{16}\.json$/),
	]);
	expect(reportFile).not.toBe(file);
	expect(JSON.parse(readFileSync(reportFile, "utf8")).required).toEqual([
		"score",
		"rationale",
		"recommendation",
		"findings",
	]);
});

fakes(
	"a classifier whose turn fails on its login or usage limit, or replies unusably, passes the turn to the next",
	async () => {
		const s = setup();
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const run = async (failing: string) => {
			stubEnv("FAKE_CLASSIFY", failing);
			return quest("--root", s.repo, "review", "--new");
		};
		// An unusable reply passes the turn on too.
		for (const failing of ["claude-rejected", "claude-limited", "claude-unusable"]) {
			const passed = await run(failing);
			expect(passed.code, passed.stderr).toBe(0);
			expect(passed.stdout).toContain("classifier codex gpt-6.2-sol low thread-classify\n");
		}
		// With every classifier out of usage, the run fails on the limit that resets first.
		expect(await run("claude-limited,codex-limited")).toMatchObject({
			code: 3,
			stdout: "",
			stderr: `error: codex hit its usage limit; resets ${codexReset}\n`,
		});
		// A classifier whose CLI is not installed stands aside.
		const path = process.env.PATH;
		const without = join(s.bin, "..", "no-claude");
		mkdirSync(without);
		symlinkSync(join(s.bin, "codex"), join(without, "codex"));
		symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(without, "git"));
		stubEnv("PATH", without);
		expect(await run("codex-limited")).toMatchObject({ code: 3, stdout: "" });
		stubEnv("PATH", path);
		// Every classifier unable to run, for any mix of reasons, is an outage naming why each failed.
		const failed = await run("claude-rejected,codex-limited");
		expect(failed.code).toBe(3);
		expect(failed.stderr).toMatch(
			/^error: no classifier could set the risk tier: claude is not logged in .*; codex hit its usage limit; resets .*\n$/,
		);
		// A classifier that replied unusably makes it a usage error.
		const unusable = await run("claude-unusable,codex-unusable");
		expect(unusable.code).toBe(2);
		expect(unusable.stderr).toBe(
			"error: no classifier could set the risk tier: claude claude-haiku-5-5: the classifier's reply has no risk tier with a reason; codex gpt-6.2-sol: the classifier's reply is not JSON\n",
		);
	},
	20_000,
);

fakes("a question no model answers usably throws with what each reply took", async () => {
	const s = setup();
	const entries = [
		{ harness: "claude" as const, model: "claude-haiku-5-5", effort: "low" },
		{ harness: "codex" as const, model: "gpt-6.2-sol", effort: "low" },
	];
	const error = await ask(entries, {
		cwd: s.repo,
		dir: tempDir(),
		env: process.env,
		instructions: "i",
		schema: {},
		prompt: "p",
		tools: "",
		who: "time splitter",
		task: "split the session's time",
		parse: () => {
			throw new Error("unusable");
		},
	}).catch((each: unknown) => each);
	expect(error).toBeInstanceOf(UnansweredError);
	expect((error as UnansweredError).spent).toEqual([
		{ entry: entries[0], usage: { input: 40, cached: 0, output: 3 }, session: expect.any(String) },
		{ entry: entries[1], usage: { input: 40, cached: 0, output: 3 }, session: expect.any(String) },
	]);
});

fakes("a classifier session that hit its usage limit is queued though no classifier answers", async () => {
	const s = setup();
	stubEnv("FAKE_CLASSIFY", "claude-limited,codex-limited");
	const queued: { harness: string; session: string }[] = [];
	const error = await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(
		(each: unknown) => each,
	);
	expect(error).toBeInstanceOf(ReviewLimitError);
	// Each opened a session before its limit ended the turn.
	expect(queued.map((each) => each.harness).sort()).toEqual(["claude", "codex"]);
});

fakes(
	"a later head of lower risk keeps the branch's level and its second reviewer, even at a named effort",
	async () => {
		const s = setup();
		const responses = join(s.repo, ".tmp", "responses.md");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
		const seconds = (out: string) => out.split("\n").filter((line) => /^reviewer .* second$/.test(line));
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		const high = await quest("--root", s.repo, "review");
		expect(high.code, high.stderr).toBe(0);
		expect(seconds(high.stdout)).toEqual(["reviewer claude claude-opus-5-5 high second"]);

		// The next head classifies low, whose level S seats one reviewer, yet the branch stays at level L, so Opus reviews
		// it and settles its finding.
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "low", reason: "It changes a constant." }));
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "another constant");
		const low = await quest("--root", s.repo, "review", "--responses", responses);
		expect(low.code, low.stderr).toBe(0);
		expect(low.stdout).toContain("\nrisk low It changes a constant.\n");
		expect(low.stdout).toContain("\nlevel L held\n");
		expect(seconds(low.stdout)).toEqual(["reviewer claude claude-opus-5-5 high second"]);

		// --effort narrows only the pick, so the second reviewer still runs.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "a third constant");
		const named = await quest("--root", s.repo, "review", "--effort", "high", "--responses", responses);
		expect(named.code, named.stderr).toBe(0);
		expect(named.stdout).toContain("\nreviewer codex gpt-6.2-sol high\n");
		expect(seconds(named.stdout)).toEqual(["reviewer claude claude-opus-5-5 high second"]);
	},
);

fakes("each session a round starts is queued with the PR its record went to, or none", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	const pulls: { number: number; body: string | null }[] = [];
	onGitHub(s.repo, pulls);
	const state = tempDir();
	const config = tempDir();
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("XDG_CONFIG_HOME", config);
	stubEnv("QUEST_KIXEL_URL", "https://kixel.example");
	stubEnv("QUEST_FORGE", "github");
	writeTokens({ XDG_CONFIG_HOME: config }, { "https://kixel.example": "secret" });
	mkdirSync(join(state, "quest", "records"), { recursive: true });
	writeFileSync(join(state, "quest", "records", "sender.pid"), String(process.pid));
	const pending = join(state, "quest", "records", "pending");
	const queued = () =>
		new Set(
			readdirSync(pending).map(
				(name) =>
					(JSON.parse(readFileSync(join(pending, name), "utf8")) as { reviewed: { pull: string | null } })
						.reviewed.pull,
			),
		);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		expect(queued()).toEqual(new Set([null]));
		rmSync(pending, { recursive: true });
		pulls.push({ number: 8, body: null });
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "another constant");
		expect((await quest("--root", s.repo, "review", "--new")).code).toBe(0);
		expect(queued()).toEqual(new Set(["https://github.com/acme/widget/pull/8"]));
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"every session a round starts is queued for the record sender, and a resumed one again once it runs",
	async () => {
		const s = setup();
		write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
		git(s.repo, "commit", "-qam", "use Quest");
		onGitHub(s.repo, []);
		const state = tempDir();
		const config = tempDir();
		stubEnv("XDG_STATE_HOME", state);
		stubEnv("XDG_CONFIG_HOME", config);
		stubEnv("QUEST_KIXEL_URL", "https://kixel.example");
		// The token is for the sender; the forge stays GitHub.
		stubEnv("QUEST_FORGE", "github");
		writeTokens({ XDG_CONFIG_HOME: config }, { "https://kixel.example": "secret" });
		// A sender that runs, so the person is told nothing.
		mkdirSync(join(state, "quest", "records"), { recursive: true });
		writeFileSync(join(state, "quest", "records", "sender.pid"), String(process.pid));
		const pending = join(state, "quest", "records", "pending");
		const queued = () =>
			(existsSync(pending) ? readdirSync(pending) : [])
				.map(
					(name) =>
						JSON.parse(readFileSync(join(pending, name), "utf8")) as { harness: string; session: string },
				)
				.map(({ harness, session }) => `${harness} ${session}`)
				.sort();
		// No findings, so a same-head rerun settles nothing and runs no turn.
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Nothing holds this head.", findings: [] }));

		// A high head: the classifier and both seats.
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		const sessions = queued();
		expect(sessions).toHaveLength(3);
		expect(sessions.map((each) => each.split(" ")[0])).toEqual(["claude", "claude", "codex"]);

		// The same head again reuses every session without a turn, so nothing new is queued.
		const again = await quest("--root", s.repo, "review");
		// The override reads GitHub where the paired token could have read Kixel Quest, which a run says once.
		expect(again.stderr).toBe(
			"quest: QUEST_FORGE=github spends your GitHub quota on reads Kixel Quest (https://kixel.example) may serve; set it only to rerun a command Kixel Quest failed\n",
		);
		expect(queued()).toEqual(sessions);

		// A new head resumes both seats, which spent tokens again, so each is queued once more under its same session.
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "another constant");
		const next = await quest("--root", s.repo, "review");
		expect(next.code, next.stderr).toBe(0);
		const after = queued();
		// The new head's classifier is a new session; each seat's resumed session is queued again under its own id.
		expect(after).toHaveLength(sessions.length + 3);
		for (const each of sessions) expect(after).toContain(each);
		expect(after.filter((each) => each === "codex thread-1")).toHaveLength(2);

		// A classifier that spent tokens on an unusable reply is queued too, beside the one that answered.
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "a third constant");
		stubEnv("FAKE_CLASSIFY", "claude-unusable");
		const passed = await quest("--root", s.repo, "review");
		expect(passed.code, passed.stderr).toBe(0);
		const last = queued();
		expect(last).toContain("codex thread-classify");
		const claudes = (list: string[]) => new Set(list.filter((each) => each.startsWith("claude "))).size;
		expect(claudes(last)).toBe(claudes(after) + 1);

		// So is one whose turn hit its usage limit after opening its session, beside the one that answered in its place.
		write(s.repo, "src/lib.ts", "export const x = 5;\n");
		git(s.repo, "commit", "-qam", "a fourth constant");
		stubEnv("FAKE_CLASSIFY", "claude-limited");
		const limited = await quest("--root", s.repo, "review");
		expect(limited.code, limited.stderr).toBe(0);
		expect(claudes(queued())).toBe(claudes(last) + 1);
	},
);

fakes(
	"a low head runs a local reviewer, and the maintainer's override sets the tier until the change grows",
	async () => {
		const s = setup();
		moveBase(s.repo, (dir) =>
			write(dir, "RISK.md", `${riskFile([])}\n## Automatic\n\n- \`constants\` - only constants change\n`),
		);
		const pull = {
			number: 7,
			body: "Fixes averaging.\n\n## Models\n\n- Size: S\n- Implementer: Claude Code, claude-opus-5-5, high effort\n",
		};
		const writes = onGitHub(s.repo, [pull]);
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "low", reason: "Only a constant changes.", class: "constants" }));
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		try {
			const low = await quest("--root", s.repo, "review");
			expect(low.code, low.stderr).toBe(0);
			expect(low.stdout).toContain("\nrisk low Only a constant changes.\n");
			expect(low.stdout).toContain("\nclass constants\n");
			// S low is level XS: Grok high runs locally and passes the head, or Sol high where grok cannot be confined.
			const xs = grokRuns
				? { harness: "grok", model: "grok-4.7", effort: "high" }
				: { harness: "codex", model: "gpt-6.2-sol", effort: "high" };
			expect(reviewersOf(low.stdout)).toEqual([`reviewer ${xs.harness} ${xs.model} ${xs.effort}`]);
			expect(low.stdout).toContain("\nnext done: no findings remain on this head\n");
			const [call] = classifying(s.calls());
			const schema = JSON.parse(call!.argv[call!.argv.indexOf("--json-schema") + 1]!);
			expect(schema.properties.class.enum).toEqual(["constants", null]);
			const head = git(s.repo, "rev-parse", "HEAD");
			// The run posts its local reviewer's round and passes the head.
			expect(writes.posts).toHaveLength(1);
			const [run] = writes.posts[0]!.runs;
			expect(run).toMatchObject({
				head,
				outcome: "passed",
				risk: {
					tier: "low",
					reason: "Only a constant changes.",
					classified: "low",
					class: "constants",
					classifier: { harness: "claude", effort: "low" },
				},
				rounds: [{ ...xs, seat: "pick", round: 1 }],
			});
			expect(writes.posts[0]!.outcomes).toEqual([]);
			// Named by its blob's first 12 characters, so the land gate can tell when the base's file changes.
			const file = git(s.repo, "rev-parse", "origin/main:RISK.md").slice(0, 12);
			expect(run!.risk.riskFile).toBe(file);
			// Its status attests the tier and class, which the land gate reads, and passes only once the post is stored.
			const attested = {
				sha: head,
				context: "quest review",
				description: `Risk low, class constants, risk file ${file}: passed`,
				target_url: `https://github.com/acme/widget/compare/${git(s.repo, "merge-base", "origin/main", head)}...${head}`,
			};
			expect(writes.statuses).toEqual([
				{ ...attested, state: "failure" },
				{ ...attested, state: "success" },
			]);

			// The maintainer holds it high: S high is level M (Sol xhigh + Opus medium).
			const held = await quest("--root", s.repo, "review", "--override", "high", "--reason", "It ships tonight.");
			expect(held.code, held.stderr).toBe(0);
			expect(held.stdout).toContain("\nrisk high It ships tonight.\noverridden low by the maintainer\n");
			expect(held.stdout).toContain("\nreviewer codex gpt-6.2-sol xhigh\n");
			expect(held.stdout).toContain("\nreviewer claude claude-opus-5-5 medium second\n");
			// The maintainer's tier is posted, beside the classifier's own, with both seats' rounds.
			const [overridden] = writes.posts.at(-1)!.runs;
			expect(overridden!.risk).toMatchObject({ tier: "high", reason: "It ships tonight.", classified: "low" });
			expect(overridden!.rounds.map((round) => round.seat)).toEqual(["pick", "second"]);
			// The override outlasts a new head whose change is no riskier.
			write(s.repo, "src/lib.ts", "export const x = 3;\n");
			git(s.repo, "commit", "-qam", "another constant");
			const kept = await quest("--root", s.repo, "review");
			expect(kept.stdout).toContain("\nrisk high It ships tonight.\n");
			// --effort changes only the pick, so a two-seat level still gets its second reviewer.
			write(s.repo, "src/lib.ts", "export const x = 7;\n");
			git(s.repo, "commit", "-qam", "a constant at a named effort");
			const effort = await quest("--root", s.repo, "review", "--effort", "high");
			expect(effort.code, effort.stderr).toBe(0);
			expect(effort.stdout).toContain("\nreviewer codex gpt-6.2-sol high\n");
			expect(effort.stdout).toContain("\nreviewer claude claude-opus-5-5 medium second\n");
			// A riskier change than the one overridden ends it.
			stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes the output.", class: null }));
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "a riskier constant");
			const grown = await quest("--root", s.repo, "review");
			expect(grown.code, grown.stderr).toBe(0);
			expect(grown.stdout).toContain("\nrisk medium It changes the output.\n");
			expect(grown.stdout).not.toContain("\noverridden ");

			// An override to the tier the reviews settled on changes nothing, so nothing records one.
			const same = await quest("--root", s.repo, "review", "--override", "medium", "--reason", "As it is.");
			expect(same.code, same.stderr).toBe(0);
			expect(same.stdout).toContain("\nrisk medium It changes the output.\n");
			expect(same.stdout).not.toContain("\noverridden ");
			expect(writes.posts.at(-1)!.runs[0]!.risk).toMatchObject({
				tier: "medium",
				reason: "It changes the output.",
			});

			expect((await quest("--root", s.repo, "review", "--override", "low")).stderr).toContain(
				"--override and --reason go together",
			);

			// A second reviewer that cannot run is the one the outage names, never the pick it ran beside, once no
			// Neon is installed to stand in. On a new head Codex runs until the failure stops it, so its seats fail with
			// that same error.
			rmSync(join(s.bin, "agy"));
			narrowPath(s.bin);
			write(s.repo, "src/lib.ts", "export const x = 5;\n");
			git(s.repo, "commit", "-qam", "a constant for the outage");
			stubEnv("FAKE_HANG", join(s.bin, "..", "codex.pid"));
			stubEnv("FAKE_LIMITED", "reset");
			stubEnv("FAKE_FAILS", "claude-opus-5-5");
			const out = await quest("--root", s.repo, "review", "--override", "high", "--reason", "It ships tonight.");
			expect(out.code).toBe(3);
			expect(out.stderr).toContain("too few level M reviewers could run: claude-opus-5-5 medium (");
			expect(out.stderr).not.toContain("gpt-6.2-sol");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a malformed risk file on the base fails before any model runs", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `/etc/` - absolute", "- src/ without a reason"])));
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain(
		"the base's RISK.md cannot be read: RISK.md:7: `/etc/` is no pattern: it starts with /",
	);
	expect(result.stderr).toContain("RISK.md:8: a `## High` item is a backticked pattern");
	expect(s.calls()).toEqual([]);
});

fakes("a branch with no open PR posts nothing, and a later run settles none of what it left unposted", async () => {
	const s = setup();
	const pulls: { number: number; body: string | null }[] = [];
	const writes = onGitHub(s.repo, pulls);
	try {
		const none = await quest("--root", s.repo, "review");
		expect(none.code).toBe(0);
		expect(none.stdout).toContain("record skipped: no open PR from feature into main\n");

		pulls.push({ number: 8, body: null });
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		write(s.repo, ".tmp/responses.md", "Fixed.\n");
		const recorded = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(recorded.code, recorded.stderr).toBe(0);
		expect(recorded.stdout).toContain("record https://github.com/acme/widget/pull/8\n");
		expect(writes.posts).toHaveLength(1);
		const [run] = writes.posts[0]!.runs;
		expect(run).toMatchObject({ number: 8, head: git(s.repo, "rev-parse", "HEAD"), outcome: "passed" });
		expect(run!.rounds.map((round) => round.round)).toEqual([2]);
		// The first round reached no PR, so Kixel Quest never stored its finding, and an outcome for it would be refused.
		expect(writes.posts[0]!.outcomes).toEqual([]);
		expect(pulls[0]!.body).toBeNull();
	} finally {
		unstubAllGlobals();
	}
});

fakes("a maintainer's checkout records on a contributor's fork PR and reads its size", async () => {
	const s = setup();
	const pushed = git(s.repo, "rev-parse", "HEAD~1");
	const pull = { number: 12, body: "Body.\n\n## Models\n\n- Size: S\n", head: "contributor/widget", sha: pushed };
	// A stranger's PR from a branch of the same name, whose head this checkout lacks.
	const stranger = {
		number: 13,
		body: "Stranger.\n\n## Models\n\n- Size: XS\n",
		head: "stranger/widget",
		sha: "f".repeat(40),
	};
	const pulls: FakePull[] = [stranger];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		const alone = await quest("--root", s.repo, "review");
		expect(alone.code, alone.stderr).toBe(0);
		expect(alone.stdout).toContain(
			"record skipped: no open PR from feature into main from acme or with a head this checkout holds: https://github.com/acme/widget/pull/13\n",
		);
		// Its size went unread: no size picks the default, M (M low = level S: Sol xhigh rather than XS low's medium).
		expect(alone.stdout).toContain("\nreviewer codex gpt-6.2-sol xhigh\n");
		expect(stranger.body).toBe("Stranger.\n\n## Models\n\n- Size: XS\n");

		pulls.push(pull);
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("record https://github.com/acme/widget/pull/12\n");
		// Size S on low is level XS, held at the branch's earlier level S.
		expect(result.stdout).toMatch(/^size S ## Models\n/);
		expect(result.stdout).toContain("\nlevel S held\n");
		expect(writes.posts.at(-1)!.runs[0]).toMatchObject({ repository: "acme/widget", number: 12 });
		expect(pull.body).toBe("Body.\n\n## Models\n\n- Size: S\n");
		expect(stranger.body).toBe("Stranger.\n\n## Models\n\n- Size: XS\n");

		// A second contributor's PR whose head this checkout also holds leaves no way to tell them apart.
		pulls.push({ number: 15, body: "Other.", head: "someone/widget", sha: pushed });
		const ambiguous = await quest("--root", s.repo, "review", "--size", "S");
		expect(ambiguous.code, ambiguous.stderr).toBe(0);
		expect(ambiguous.stdout).toContain(
			"record skipped: several open PRs from feature into main with heads this checkout holds, none from acme: https://github.com/acme/widget/pull/12, https://github.com/acme/widget/pull/15\n",
		);
		expect(pulls[2]!.body).toBe("Other.");

		// The push repository's own PR wins over any fork's.
		pulls.push({ number: 14, body: "Own." });
		const own = await quest("--root", s.repo, "review", "--size", "S");
		expect(own.stdout).toContain("record https://github.com/acme/widget/pull/14\n");
		expect(pulls[2]!.body).toBe("Other.");
	} finally {
		unstubAllGlobals();
	}
});
