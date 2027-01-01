// The quests the watcher files for red suites and failing landing checks.

import { describe, expect, test } from "bun:test";
import { configure, GIT_SETTINGS, readRemote, tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { parseQuestManifest } from "@kixel-ai/quest-core/manifest-parse";
import { GitHub } from "@kixel-ai/quest-github/client";
import { zip } from "@kixel-ai/quest-test-support/zip";
import { privateRepository } from "../src/land-daemon";
import type { Recovery } from "../src/land-recovery";
import { watchPass } from "../src/land-watch";
import { parseLandingReport, readLanding } from "../src/land-watch-landing";
import {
	failedUnits,
	parseRedQuest,
	platformFor,
	queueFailureUnits,
	readRed,
	redQuest,
	redSuites,
	scanRed,
	updateRedQuest,
	verifiedSuitePass,
} from "../src/land-watch-red";
import { at, deps, findings, git, REPOSITORY, type Run, recordAlerts, upstream, world } from "./land-watch-shared";

const RED_MANIFEST = `[tests.unit]
tier = "gate"
run = "true"

[tests.lint]
tier = "gate"
run = "true"

[tests.bench]
tier = "nightly"
release_gate = false
run = "true"

[tests.soak]
tier = "weekly"
run = "true"
`;

test("a red job's log names its release-gating suites by failed unit and test, and leaves out signal-only ones", () => {
	const parsed = parseQuestManifest(RED_MANIFEST);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	const log = [
		"quest: unit (packages/core, packages/cli) started",
		// A workspace task's batch prefixes its output with the task's name.
		"unit | (fail) queue > drops a stale head [3.00ms]",
		"bench | (fail) a signal-only benchmark [1ms]",
		'quest: unit:packages/core failed: junit.xml records failed testcases: "queue > keeps \\"order\\""',
		"quest: unit:packages/cli passed",
		"quest: bench failed",
		"quest: soak failed",
		"quest: gone failed",
		"quest: ran unit:packages/cache (miss, failed)",
		"quest: 1 failed",
	].join("\n");
	expect(failedUnits(log)).toEqual(["unit:packages/core", "bench", "soak", "gone", "unit:packages/cache"]);
	expect(redSuites(log, parsed.manifest)).toEqual({
		suites: new Map([
			["unit", ["queue > drops a stale head", "queue > keeps order", "unit:packages/cache", "unit:packages/core"]],
		]),
		units: 5,
		unknown: ["gone"],
	});
	// A quest lists them back as it wrote them, and an update changes nothing else a coordinator wrote.
	const seen = ["- [Nightly run 1 attempt 1](https://github.com/o/r/actions/runs/1) at `abc`"];
	const text = redQuest("unit", "main", ["a `b`", "c"], seen);
	expect(parseRedQuest(text)).toEqual({ failures: ["a b", "c"], seen });
	expect(text).toStartWith("# [S] Make the release-gating suite unit pass on main\n\n## Goal\n");
	const edited = text.replace("# [S]", "# [L]").replace("## Plan\n", "## Plan\n\nBisected to the queue rewrite.\n");
	const more = [...seen, "- [Nightly run 2 attempt 1](https://github.com/o/r/actions/runs/2) at `def`"];
	const updated = updateRedQuest(edited, ["a b", "c", "d"], more);
	expect(parseRedQuest(updated)).toEqual({ failures: ["a b", "c", "d"], seen: more });
	expect(updated).toBe(edited.replace("- `c`\n", "- `c`\n- `d`\n").replace(`${seen[0]}\n`, `${more.join("\n")}\n`));
	// A quest rewritten out of that form lists nothing to update.
	expect(parseRedQuest("# [S] Unit\n\n## Goal\n\nFix it.\n")).toBeNull();
	const range = {
		lastGreenSha: "g".repeat(40),
		redSha: "r".repeat(40),
		commits: [{ sha: "r".repeat(40), subject: "culprit" }],
	};
	const ranged = redQuest("unit", "main", ["broken"], seen, range);
	const withRelated = `${ranged}\n## Related\n\nKeep this note.`;
	const advanced = updateRedQuest(withRelated, ["broken", "new"], more, range);
	expect(advanced).toContain(`${range.lastGreenSha}..${range.redSha}`);
	expect(advanced).toContain("## Related\n\nKeep this note.");
	expect(advanced).toContain("- `new`");
});

test("failed units include generic CI error markers", () => {
	expect(failedUnits("##[error]ci: test packages/land failed\n##[error]ci: format cli failed\n")).toEqual([]);
	expect(queueFailureUnits("##[error]ci: test packages/land failed\n##[error]ci: format cli failed\n")).toEqual([
		"packages/land",
		"cli",
	]);
});

test("a previous suite pass is verified only by an explicit run or cache hit", () => {
	expect(
		verifiedSuitePass(
			'quest: suite-result v1 {"suite":"windows-test","status":"passed","os":"windows","arch":"x86_64"}\n',
			"windows-test",
		),
	).toBe(true);
	expect(
		verifiedSuitePass(
			'quest: suite-result v1 {"suite":"windows-test","status":"failed","os":"windows","arch":"x86_64"}\n',
			"windows-test",
		),
	).toBe(false);
	expect(verifiedSuitePass("quest: ran windows-test\nquest: all passed", "windows-test")).toBe(true);
	expect(verifiedSuitePass("quest: cached (hit) windows-test\n", "windows-test")).toBe(true);
	expect(verifiedSuitePass("quest: windows-test passed\n", "windows-test")).toBe(true);
	expect(verifiedSuitePass("quest: skipped windows-test as unchanged\n", "windows-test")).toBe(false);
	expect(verifiedSuitePass("quest: ran unit (3.0s, failed)\n", "unit")).toBe(false);
	expect(verifiedSuitePass("quest: ran test-scripts-cli (3.0s, passed)\n", "test-scripts")).toBe(false);
	expect(verifiedSuitePass("quest: ran other-suite\n", "windows-test")).toBe(false);
});

test("every structured unit must pass, in any order, without borrowing another suite's result", () => {
	const result = (suite: string, status: string) => `quest: suite-result v1 ${JSON.stringify({ suite, status })}`;
	const unrelated = result("units:a", "passed");
	expect(verifiedSuitePass(`quest: ran unit\n${unrelated}`, "unit")).toBeFalse();
	for (const status of ["passed", "failed", "skipped", "cancelled"]) {
		const lines = [result("unit:a", "passed"), result("unit:b", status), unrelated];
		for (const log of [lines.join("\n"), lines.reverse().join("\n")])
			expect(verifiedSuitePass(log, "unit")).toBe(status === "passed");
	}
});

test("platform routing honors job labels and single-platform manifest constraints", () => {
	const parsed = parseQuestManifest(
		`${RED_MANIFEST}\n[tests.windows-only]\ntier = "gate"\nnix = false\nos = ["windows"]\nrun = "true"\n`,
	);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	expect(platformFor("linux / x64", "unit", parsed.manifest)).toMatchObject({
		os: "linux",
		arch: "x64",
		runner: "ubuntu-latest",
	});
	expect(platformFor("nightly", "windows-only", parsed.manifest)).toMatchObject({
		os: "windows",
		arch: "x64",
		runner: "windows-2022",
	});
});

test("a verified multi-commit range dispatches one native bisect per green streak", async () => {
	const repo = upstream();
	const state = tempDir();
	const root = privateRepository(state);
	configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
	const context: Recovery = { root, token: async () => "token", read: readRemote };
	const manifest = `${RED_MANIFEST}\n[repo]\n`;
	const green = repo.pull(1, {
		"quest.toml": manifest,
		".github/workflows/bisect.yml": "name: bisect\nred_quest_branch:\n",
	});
	git(repo.origin, "update-ref", "refs/heads/main", green);
	const first = repo.pull(2, { "code.txt": "culprit one\n" });
	git(repo.origin, "update-ref", "refs/heads/main", first);
	const redSha = repo.pull(3, { "code.txt": "culprit two\n" });
	git(repo.origin, "update-ref", "refs/heads/main", redSha);
	const github = {
		...world([{ number: 1, head: redSha, branch: "main", removals: [], enqueues: [] }]),
		origin: repo.origin,
	};
	github.now = Date.parse(at(30));
	const scheduled = (id: number, sha: string, log: string, conclusion: string): Run => ({
		id,
		name: "Nightly",
		event: "schedule",
		head_branch: "main",
		head_sha: sha,
		html_url: `https://github.com/upstream/project/actions/runs/${id}`,
		workflow_id: 1,
		created_at: at(id),
		conclusion,
		jobs: [
			{
				id: id * 10,
				name: "linux / x64",
				status: "completed",
				conclusion: conclusion === "success" ? "success" : "failure",
				log,
			},
		],
	});
	github.runs.push(
		scheduled(9, green, "quest: ran unit\nquest: unit passed\n", "success"),
		scheduled(10, redSha, "unit | (fail) broken [1ms]\nquest: unit:packages/core failed\n", "failure"),
	);
	const baseDeps = deps(github);
	let dispatch: { inputs: Record<string, string> } | undefined;
	const api = new GitHub({
		...baseDeps,
		fetch: async (input, init) => {
			if (new URL(String(input)).pathname === "/repos/upstream/project/actions/workflows/bisect.yml/dispatches") {
				dispatch = JSON.parse(String(init?.body));
				return new Response(null, { status: 204 });
			}
			return baseDeps.fetch(input, init);
		},
	});
	const lines = await scanRed(
		api,
		"upstream/project",
		{ ref: "main", sha: redSha },
		state,
		context,
		github.now,
		async () => true,
	);
	expect(lines).toContain(`red bisect dispatched unit ${green}..${redSha}`);
	expect(dispatch).toEqual({
		ref: "main",
		inputs: expect.objectContaining({
			suite: "unit",
			good_sha: green,
			bad_sha: redSha,
			os: "linux",
			arch: "x64",
			runner: "ubuntu-latest",
			red_quest_branch: expect.stringMatching(/^quest-land\/red-unit-[0-9a-f]{12}$/),
		}),
	});
	expect(readRed(state).automations).toMatchObject([
		{ suite: "unit", lastGreenSha: green, redSha, kind: "bisect", status: "dispatched" },
	]);
	const quest = git(root, "show", `${readRed(state).filings[0]!.head}:quest/m0/red/unit.md`);
	expect(quest).toContain(`Suspect range:`);
	expect(quest).toContain(`${green}..${redSha}`);

	// Lose the acknowledgement after GitHub took the dispatch. A new watcher sees the intent.
	const interrupted = tempDir();
	const stop = new AbortController();
	let sends = 0;
	const scan = (signal?: AbortSignal, sha = redSha) =>
		scanRed(
			new GitHub({
				...baseDeps,
				signal,
				fetch: async (input, init) => {
					if (!String(input).endsWith("/bisect.yml/dispatches")) return baseDeps.fetch(input, init);
					sends++;
					stop.abort();
					return new Response(null, { status: 204 });
				},
			}),
			"upstream/project",
			{ ref: "main", sha },
			interrupted,
			context,
			github.now,
			async () => true,
		);
	await expect(scan(stop.signal)).rejects.toMatchObject({ name: "AbortError" });
	expect(readRed(interrupted).automations).toMatchObject([{ status: "dispatching" }]);
	await scan();
	expect(sends).toBe(1);

	// An unanswered request only covers its own range. A later failing revision can still get a bisect.
	const later = repo.pull(4, { "later.txt": "advance\n" });
	git(repo.origin, "update-ref", "refs/heads/main", later);
	github.runs.push(scheduled(11, later, "unit | (fail) broken [1ms]\nquest: unit:packages/core failed\n", "failure"));
	await scan(undefined, later);
	expect(sends).toBe(2);
	expect(readRed(interrupted).automations).toMatchObject([{ status: "dispatched", redSha: later }]);
});

test("a verified one-commit range opens a clean draft revert and deduplicates an advancing red streak", async () => {
	const repo = upstream();
	const state = tempDir();
	const root = privateRepository(state);
	configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
	const context: Recovery = { root, token: async () => "token", read: readRemote };
	const manifest = `${RED_MANIFEST}\n[repo]\n`;
	const green = repo.pull(1, {
		"quest.toml": manifest,
		".github/workflows/bisect.yml": "name: bisect\nred_quest_branch:\n",
		"code.txt": "good\n",
	});
	git(repo.origin, "update-ref", "refs/heads/main", green);
	const culprit = repo.pull(2, { "code.txt": "bad\n" });
	git(repo.origin, "update-ref", "refs/heads/main", culprit);
	const github = {
		...world([{ number: 1, head: culprit, branch: "main", removals: [], enqueues: [] }]),
		origin: repo.origin,
	};
	github.now = Date.parse(at(30));
	const scheduled = (id: number, sha: string, log: string, conclusion: string): Run => ({
		id,
		name: "Nightly",
		event: "schedule",
		head_branch: "main",
		head_sha: sha,
		html_url: `https://github.com/upstream/project/actions/runs/${id}`,
		workflow_id: 1,
		created_at: at(id),
		conclusion,
		jobs: [
			{
				id: id * 10,
				name: "linux / x64",
				status: "completed",
				conclusion: conclusion === "success" ? "success" : "failure",
				log,
			},
		],
	});
	github.runs.push(
		scheduled(9, green, "quest: ran unit\nquest: unit passed\n", "success"),
		scheduled(10, culprit, "unit | (fail) broken [1ms]\nquest: unit:packages/core failed\n", "failure"),
	);
	const api = new GitHub(deps(github));
	const first = await scanRed(
		api,
		"upstream/project",
		{ ref: "main", sha: culprit },
		state,
		context,
		github.now,
		async () => true,
	);
	const branch = `quest-land/revert-${culprit.slice(0, 12)}`;
	expect(first).toContain(`red auto-revert unit 2`);
	expect(github.pulls[1]!.title).toBe(`revert: ${culprit.slice(0, 12)} for unit`);
	expect(git(repo.origin, "show", `refs/heads/${branch}:code.txt`)).toBe("good");
	expect(readRed(state).automations).toMatchObject([
		{ suite: "unit", lastGreenSha: green, redSha: culprit, kind: "revert", status: "open", branch },
	]);

	const later = repo.pull(3, { "later.txt": "advance\n" });
	git(repo.origin, "update-ref", "refs/heads/main", later);
	github.runs.push(scheduled(11, later, "unit | (fail) broken [1ms]\nquest: unit:packages/core failed\n", "failure"));
	const second = await scanRed(
		api,
		"upstream/project",
		{ ref: "main", sha: later },
		state,
		context,
		github.now,
		async () => true,
	);
	expect(second.some((line) => line.startsWith("red auto-revert"))).toBe(false);
	expect(readRed(state).automations).toHaveLength(1);
});

describe("the watcher's red suites", () => {
	function setup(files: Record<string, string | null> = {}) {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: Recovery = {
			root,
			token: async () => "token",
			read: readRemote,
		};
		const land = (head: string) => git(repo.origin, "update-ref", "refs/heads/main", head);
		land(repo.pull(1, { "quest.toml": RED_MANIFEST, ...files }));
		// An open PR on main, so the first filing is numbered after it.
		const github = {
			...world([{ number: 1, head: repo.main(), branch: "main", removals: [], enqueues: [] }]),
			origin: repo.origin,
		};
		github.now = Date.parse(at(30));
		return { repo, state, context, github, land };
	}

	/** A scheduled run of workflow 1 on main's tip, each job failing with its log, or passing with none. */
	const scheduled = (id: number, sha: string, logs: Record<string, string | null>, attempt = 1): Run => ({
		id,
		name: "Nightly",
		event: "schedule",
		head_branch: "main",
		head_sha: sha,
		html_url: `https://github.com/upstream/project/actions/runs/${id}`,
		run_attempt: attempt,
		workflow_id: 1,
		created_at: at(id),
		conclusion: Object.values(logs).some((log) => log !== null) ? "failure" : "success",
		jobs: Object.entries(logs).map(([name, log], index) => ({
			id: id * 10 + index,
			name,
			status: "completed",
			conclusion: log === null ? "success" : "failure",
			log: log ?? "fine",
		})),
	});
	const red = (...tests: string[]) =>
		[...tests.map((test) => `unit | (fail) ${test} [1ms]`), "quest: unit:packages/core failed"].join("\n");

	test("later pages supply failed workflows and green jobs inside an otherwise red schedule", async () => {
		const { repo, state, context, github, land } = setup({ ".github/workflows/bisect.yml": "name: bisect\n" });
		const green = repo.main();
		land(repo.pull(2, { a: "linux regression" }));
		const mixed = repo.main();
		land(repo.pull(3, { b: "another change" }));
		land(repo.pull(4, { c: "windows regression" }));
		const good = scheduled(7, green, { linux: null, windows: null });
		for (const job of good.jobs) job.log = "quest: ran unit";
		const partiallyRed = scheduled(8, mixed, { "linux 24": null, "linux 22": red("linux"), windows: null });
		partiallyRed.jobs[0]!.log = "quest: ran unit";
		partiallyRed.jobs[2]!.log = "quest: ran unit";
		const failed = scheduled(9, repo.main(), { linux: red("linux"), windows: red("windows") });
		github.runs.push(good, partiallyRed, failed);
		const upstream = deps(github);
		const dispatched: string[] = [];
		let unavailable: "server" | "connection" | undefined = "server";
		const scan = () =>
			scanRed(
				new GitHub({
					...upstream,
					fetch: async (input, init) => {
						const url = new URL(String(input));
						if (url.pathname.endsWith("/actions/runs")) {
							const page = Number(url.searchParams.get("page") ?? 1);
							url.searchParams.set("page", String(page + 1));
							const headers = page < 3 ? { Link: `<${url}>; rel="next"` } : undefined;
							return Response.json(
								{
									workflow_runs:
										page === 1
											? [{ ...failed, workflow_id: 2, conclusion: "success" }]
											: page === 2
												? [failed]
												: [partiallyRed, good],
								},
								{ headers },
							);
						}
						if (url.pathname.endsWith("/dispatches")) {
							const { inputs } = JSON.parse(String(init?.body));
							if (inputs.os === "linux") {
								if (unavailable === "server") return new Response("down", { status: 503 });
								if (unavailable === "connection")
									throw Object.assign(new TypeError("connection refused"), { code: "ECONNREFUSED" });
							}
							dispatched.push(`${inputs.os}:${inputs.good_sha}`);
							return new Response(null, { status: 204 });
						}
						return upstream.fetch(input, init);
					},
				}),
				"upstream/project",
				{ ref: "main", sha: repo.main() },
				state,
				context,
				github.now,
				async () => true,
			);
		expect(await scan()).toContainEqual(expect.stringContaining("red automation failed unit linux/x64"));
		expect(dispatched).toEqual([`windows:${mixed}`]);
		const stored = readRed(state);
		expect(stored.handled).toEqual({ "9:1": at(9) });
		expect(stored.automations.map((item) => item.status)).toEqual(["pending", "dispatched"]);
		expect(stored.filings).toHaveLength(1);
		const text = git(context.root, "show", `${stored.filings[0]!.head}:quest/m0/red/unit.md`);
		expect(text).toContain(`linux/x64: Verified \`${green}\``);
		expect(text).toContain(`windows/x64: Verified \`${mixed}\``);
		unavailable = "connection";
		expect(await scan()).toContainEqual(expect.stringContaining("connection refused"));
		expect(readRed(state).automations.map((item) => item.status)).toEqual(["pending", "dispatched"]);
		unavailable = undefined;
		expect(await scan()).toEqual([`red bisect dispatched unit ${green}..${repo.main()}`]);
		expect(await scan()).toEqual([]);
		expect(dispatched).toEqual([`windows:${mixed}`, `linux:${green}`]);
	});

	test("a restart completes only the unsent platform while the other dispatch is still invisible", async () => {
		const { repo, state, context, github, land } = setup({
			".github/workflows/bisect.yml": "run-name: quest-bisect ...\n",
		});
		const green = repo.main();
		land(repo.pull(2, { a: "first" }));
		land(repo.pull(3, { b: "second" }));
		const bad = repo.main();
		const good = scheduled(7, green, { linux: null, windows: null });
		for (const job of good.jobs) job.log = "quest: ran unit";
		github.runs.push(good, scheduled(8, bad, { linux: red("linux"), windows: red("windows") }));
		const upstream = deps(github);
		const stop = new AbortController();
		const sent: string[] = [];
		const visible: string[] = [];
		const scan = (signal?: AbortSignal) =>
			scanRed(
				new GitHub({
					...upstream,
					signal,
					fetch: async (input, init) => {
						const url = new URL(String(input));
						if (url.pathname.endsWith("/bisect.yml/runs"))
							return Response.json({ workflow_runs: visible.map((display_title) => ({ display_title })) });
						if (!url.pathname.endsWith("/dispatches")) return upstream.fetch(input, init);
						const { inputs } = JSON.parse(String(init?.body));
						sent.push(inputs.os);
						stop.abort();
						return new Response(null, { status: 204 });
					},
				}),
				"upstream/project",
				{ ref: "main", sha: repo.main() },
				state,
				context,
				github.now,
				async () => true,
			);
		await expect(scan(stop.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(sent).toEqual(["linux"]);
		expect(readRed(state).automations).toMatchObject([
			{ platform: { os: "linux" }, status: "dispatching" },
			{ platform: { os: "windows" }, status: "pending" },
		]);
		await scan();
		expect(sent).toEqual(["linux", "windows"]);
		// GitHub finally lists the first dispatch just as a later revision fails.
		land(repo.pull(4, { c: "later" }));
		github.runs.push(scheduled(9, repo.main(), { linux: red("linux") }));
		visible.push(`quest-bisect unit linux/x64 ${green} ${bad}`);
		expect(await scan()).toEqual([`red bisect confirmed unit ${green}..${bad}`]);
		expect(await scan()).toEqual([]);
		expect(sent).toEqual(["linux", "windows"]);
		const stored = readRed(state);
		expect(stored.automations.map((item) => item.status)).toEqual(["dispatched", "dispatched"]);
		expect(stored.automations[0]!.redSha).toBe(bad);
		expect(stored.filings).toHaveLength(1);
	});

	test("separate schedules retain both platforms and reconcile a lost bisect response before replay", async () => {
		const { repo, state, context, github, land } = setup({
			".github/workflows/bisect.yml": "run-name: quest-bisect ...\n",
		});
		const green = repo.main();
		land(repo.pull(2, { a: "first" }));
		land(repo.pull(3, { b: "second" }));
		const bad = repo.main();
		const upstream = deps(github);
		const accepted: string[] = [];
		const scan = () =>
			scanRed(
				new GitHub({
					...upstream,
					fetch: async (input, init) => {
						const url = new URL(String(input));
						if (url.pathname.endsWith("/bisect.yml/runs")) {
							expect(url.searchParams.get("event")).toBe("workflow_dispatch");
							return Response.json({ workflow_runs: accepted.map((display_title) => ({ display_title })) });
						}
						if (url.pathname.endsWith("/dispatches")) {
							const { inputs } = JSON.parse(String(init?.body));
							accepted.push(
								`quest-bisect ${inputs.suite} ${inputs.os}/${inputs.arch} ${inputs.good_sha} ${inputs.bad_sha}`,
							);
							if (accepted.length === 1) throw new DOMException("lost response", "AbortError");
							return new Response(null, { status: 204 });
						}
						return upstream.fetch(input, init);
					},
				}),
				"upstream/project",
				{ ref: "main", sha: repo.main() },
				state,
				context,
				github.now,
				async () => true,
			);
		for (const [workflow_id, os] of [
			[1, "linux"],
			[2, "windows"],
		] as const) {
			const pass = scheduled(workflow_id, green, { [os]: null });
			pass.jobs[0]!.log = "quest: ran unit";
			github.runs.push(
				{ ...pass, workflow_id },
				{ ...scheduled(10 + workflow_id, bad, { [os]: red("regression") }), workflow_id },
			);
			await scan();
		}
		const stored = readRed(state);
		expect(stored.automations.map((item) => item.status)).toEqual(["dispatched", "dispatched"]);
		expect(accepted).toEqual([
			`quest-bisect unit linux/x64 ${green} ${bad}`,
			`quest-bisect unit windows/x64 ${green} ${bad}`,
		]);
		const text = git(context.root, "show", `${stored.filings[0]!.head}:quest/m0/red/unit.md`);
		for (const os of ["linux", "windows"]) expect(text).toContain(`${os}/x64: Verified \`${green}\``);
		github.runs.push(scheduled(14, bad, { linux: red("regression") }));
		expect(await scan()).toEqual([]);
		expect(readRed(state).filings[0]!.head).toBe(stored.filings[0]!.head);

		// The coordinator edits the landed Linux evidence while the pending filing adds Windows.
		const quest = "quest/m0/red/unit.md";
		const note = "- Coordinator narrowed the Linux regression to scheduling.";
		land(repo.pull(4, { [quest]: `${text.split("- windows/x64:")[0]}${note}\n` }));
		github.runs.push(scheduled(15, bad, { linux: red("another") }));
		await scan();
		const rebuilt = git(context.root, "show", `${readRed(state).filings[0]!.head}:${quest}`);
		expect(rebuilt).toContain(note);
		expect(rebuilt).toContain("windows/x64: Verified");
		expect(rebuilt.match(/linux\/x64: Verified/g)).toHaveLength(1);
		expect(rebuilt).toContain("- `another`");
	});

	test("a single first-parent merge containing multiple commits stays for manual attribution", async () => {
		const { repo, state, context, github, land } = setup({ ".github/workflows/bisect.yml": "name: bisect\n" });
		const green = repo.main();
		repo.pull(2, { one: "one" });
		const topic = repo.push(2, { two: "two" });
		const merge = git(repo.work, "commit-tree", `${topic}^{tree}`, "-p", green, "-p", topic, "-m", "merge");
		git(repo.work, "push", "--quiet", repo.origin, `${merge}:refs/heads/topic-merge`);
		land(merge);
		const good = scheduled(9, green, { linux: null });
		good.jobs[0]!.log = "quest: ran unit";
		github.runs.push(good, scheduled(10, merge, { linux: red("merged") }));
		await scanRed(
			new GitHub(deps(github)),
			"upstream/project",
			{ ref: "main", sha: merge },
			state,
			context,
			github.now,
			async () => true,
		);
		const stored = readRed(state);
		expect(stored.automations).toEqual([]);
		expect(github.pulls).toHaveLength(1);
		expect(git(context.root, "show", `${stored.filings[0]!.head}:quest/m0/red/unit.md`)).toContain(
			"auto-revert skipped",
		);
	});

	test("a shutdown after pushing the revert resumes once without another scheduled run", async () => {
		const { repo, state, context, github, land } = setup();
		const green = repo.main();
		const bad = repo.pull(2, { code: "bad" });
		land(bad);
		const good = scheduled(9, green, { linux: null });
		good.jobs[0]!.log = "quest: ran unit";
		github.runs.push(good, scheduled(10, bad, { linux: red("new") }));
		const upstream = deps(github);
		const base = { ref: "main", sha: bad };
		const scan = (api: GitHub) => scanRed(api, "upstream/project", base, state, context, github.now, async () => true);
		const aborted = await scan(
			new GitHub({
				...upstream,
				fetch: async (input, init) => {
					if (String(input).endsWith("/pulls") && init?.method === "POST")
						throw new DOMException("shutdown", "AbortError");
					return upstream.fetch(input, init);
				},
			}),
		);
		expect(aborted).toContainEqual(expect.stringContaining("red automation failed"));
		expect(readRed(state).automations[0]!.status).toBe("pending");
		// An independent remote tip forces the resumed push to fetch the object for its lease check.
		const branch = `quest-land/revert-${bad.slice(0, 12)}`;
		const other = repo.pull(3, { unrelated: "other" });
		git(repo.origin, "update-ref", `refs/heads/${branch}`, other);
		github.runs.length = 0;
		expect(await scan(new GitHub(upstream))).toEqual(["red auto-revert unit 2"]);
		expect(git(context.root, "cat-file", "-t", other)).toBe("commit");
		expect(await scan(new GitHub(upstream))).toEqual([]);
		expect(github.pulls).toHaveLength(2);
		github.now += 15 * 24 * 60 * 60_000;
		await scan(new GitHub(upstream));
		expect(readRed(state)).toMatchObject({ handled: {}, automations: [] });
	});

	test("a red release-gating suite is filed once in the first milestone, and updated only by a new failure", async () => {
		const { repo, state, context, github } = setup();
		const base = repo.main();
		// Both matrix legs fail the same test, alongside a signal-only and a weekly suite.
		github.runs.push(
			scheduled(10, base, {
				"windows / x64": `${red("render")}\nquest: bench failed`,
				"windows / arm64": `${red("render")}\nquest: soak failed`,
				lint: null,
			}),
			{ ...scheduled(11, base, {}), conclusion: "cancelled" },
		);
		// The own queue passes its alerts along, and a filing raises none.
		const { alerts, posted } = recordAlerts(state);
		Object.assign(context, { alerts });
		const first = await watchPass(REPOSITORY, { state }, deps(github), context);
		github.runs.pop();
		const pull = github.pulls.find((item) => item.number === 2)!;
		expect(pull.branch).toMatch(/^quest-land\/red-unit-[0-9a-f]{12}$/);
		const head = git(repo.origin, "rev-parse", `refs/heads/${pull.branch}`);
		expect(first).toEqual([`red file unit ${head}: render, unit:packages/core`, "red filed unit 2"]);
		expect(git(repo.origin, "rev-parse", `${head}^`)).toBe(base);
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/m0/red/README.md",
			"quest/m0/red/unit.md",
		]);
		const quest = git(repo.origin, "show", `${head}:quest/m0/red/unit.md`);
		expect(quest).toContain("- `render`\n- `unit:packages/core`");
		expect(quest).toContain(
			`- [Nightly run 10 attempt 1](https://github.com/upstream/project/actions/runs/10) at \`${base}\`: [windows / x64](https://github.com/upstream/project/actions/runs/10/job/100), [windows / arm64](https://github.com/upstream/project/actions/runs/10/job/101)`,
		);
		expect(pull.title).toBe("chore(land): file the red suite unit");
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`]);
		// The filing adds no `quest check` finding.
		expect(findings(repo.origin, head)).toEqual(findings(repo.origin, base));

		// A restart reads nothing again, and a later run, or a rerun, failing the same files nothing.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		github.runs.push(scheduled(11, base, { "windows / x64": red("render") }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		// GitHub lists a run once, as its latest attempt.
		github.runs[github.runs.length - 1] = scheduled(11, base, { "windows / arm64": red("render") }, 2);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.pulls).toHaveLength(2);

		// A new failing test updates the open filing's pull request in place, which a push takes out of the queue.
		pull.queued = undefined;
		github.runs.push(scheduled(12, base, { "windows / x64": red("render", "resize") }));
		const updated = await watchPass(REPOSITORY, { state }, deps(github), context);
		const next = git(repo.origin, "rev-parse", `refs/heads/${pull.branch}`);
		expect(updated).toEqual([`red update unit ${next}: resize`, "red filed unit 2"]);
		expect(git(repo.origin, "rev-parse", `${next}^`)).toBe(base);
		expect(git(repo.origin, "show", `${next}:quest/m0/red/unit.md`)).toContain(
			"- `render`\n- `resize`\n- `unit:packages/core`",
		);
		expect(github.pulls).toHaveLength(2);
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`, `enqueuePullRequest 2 ${next}`]);
		// It lands.
		git(repo.origin, "update-ref", "refs/heads/main", next);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);
		expect(posted).toEqual([]);
	});

	test("a landed red quest is updated by a new filing, a green run deletes nothing, and a deleted one is not refiled from a handled attempt", async () => {
		const { repo, state, context, github, land } = setup();
		const base = repo.main();
		github.runs.push(scheduled(10, base, { test: red("render") }));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const filing = github.pulls.find((item) => item.number === 2)!;
		const filed = git(repo.origin, "rev-parse", `refs/heads/${filing.branch}`);
		// It lands, and the filing ends with it.
		land(filed);
		filing.state = "MERGED";
		filing.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);

		// A green run deletes nothing.
		github.runs.push(scheduled(11, filed, { test: null }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(git(repo.origin, "cat-file", "-t", "refs/heads/main:quest/m0/red/unit.md")).toBe("blob");

		// A coordinator resizes the landed quest and notes what they found, which an update keeps.
		const resized = git(repo.origin, "show", `${filed}:quest/m0/red/unit.md`)
			.replace("# [S]", "# [L]")
			.replace("## Plan\n", "## Plan\n\nBisected to the queue rewrite.\n");
		land(repo.pull(15, { "quest/m0/red/unit.md": `${resized}\n` }));
		const edited = repo.main();
		// A new failing test on the landed quest opens one filing that updates it.
		github.runs.push(scheduled(12, edited, { test: red("resize") }));
		const update = await watchPass(REPOSITORY, { state }, deps(github), context);
		const second = github.pulls.find((item) => item.number === 3)!;
		const head = git(repo.origin, "rev-parse", `refs/heads/${second.branch}`);
		expect(update).toEqual([`red update unit ${head}: resize`, "red filed unit 3"]);
		expect(git(repo.origin, "diff", "--name-only", edited, head)).toBe("quest/m0/red/unit.md");
		const updated = git(repo.origin, "show", `${head}:quest/m0/red/unit.md`);
		expect(updated).toContain("- `render`\n- `resize`\n- `unit:packages/core`");
		expect(updated).toStartWith("# [L] ");
		expect(updated).toContain("## Plan\n\nBisected to the queue rewrite.\n");
		// While it is open, a coordinator edits the landed quest again, and a newer failure rebuilds the filing on
		// that text with both runs' failures.
		land(repo.pull(16, { "quest/m0/red/unit.md": `${resized.replace("# [L]", "# [XL]")}\n` }));
		second.queued = undefined;
		github.runs.push(scheduled(13, repo.main(), { test: red("scroll") }));
		const rebuilt = await watchPass(REPOSITORY, { state }, deps(github), context);
		const third = git(repo.origin, "rev-parse", `refs/heads/${second.branch}`);
		expect(rebuilt).toEqual([`red update unit ${third}: scroll`, "red filed unit 3"]);
		const merged = git(repo.origin, "show", `${third}:quest/m0/red/unit.md`);
		expect(merged).toStartWith("# [XL] ");
		expect(merged).toContain("- `render`\n- `resize`\n- `scroll`\n- `unit:packages/core`");
		expect(merged).toContain("runs/12)");
		// A maintainer closes it and deletes the quest; a rescan of the handled attempt files nothing.
		second.state = "CLOSED";
		second.queued = undefined;
		land(repo.pull(20, { "quest/m0/red/unit.md": null, "quest/m0/red/README.md": null }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readRed(state).filings).toEqual([]);
		// A rerun's failed attempt files it anew.
		github.runs[github.runs.length - 1] = scheduled(13, repo.main(), { test: red("resize") }, 2);
		const refiled = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(refiled).toEqual([
			expect.stringMatching(/^red file unit [0-9a-f]{40}: resize, unit:packages\/core$/),
			"red filed unit 4",
		]);
	});

	test("a red quest goes in the first milestone in path order, and a signal-only, weekly, or unattributable failure files nothing", async () => {
		const { repo, state, context, github } = setup({
			"quest/0.22.x/README.md": "# 0.22.x\n\n## Goal\n\nA release.\n",
		});
		const base = repo.main();
		github.runs.push(
			scheduled(10, base, {
				bench: "quest: bench failed",
				soak: "quest: soak failed",
				setup: "npm ERR! offline",
			}),
		);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"red unattributed https://github.com/upstream/project/actions/runs/10: the job setup",
		]);
		expect(github.pulls).toHaveLength(1);
		// Two suites failing in one run each cite only the job that failed them.
		github.runs.push(scheduled(11, base, { test: red("render"), lint: "quest: lint failed" }));
		const filed = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(filed).toEqual([
			expect.stringMatching(/^red file unit /),
			expect.stringMatching(/^red file lint /),
			"red filed unit 2",
			"red filed lint 3",
		]);
		const head = git(repo.origin, "rev-parse", `refs/heads/${github.pulls[1]!.branch}`);
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/0.22.x/red/README.md",
			"quest/0.22.x/red/unit.md",
		]);
		expect(git(repo.origin, "show", `${head}:quest/0.22.x/red/unit.md`)).toEndWith(
			`at \`${base}\`: [test](https://github.com/upstream/project/actions/runs/11/job/110)`,
		);
		const lint = git(repo.origin, "rev-parse", `refs/heads/${github.pulls[2]!.branch}`);
		expect(git(repo.origin, "show", `${lint}:quest/0.22.x/red/lint.md`)).toEndWith(
			`at \`${base}\`: [lint](https://github.com/upstream/project/actions/runs/11/job/111)`,
		);
	});

	test("names a red suite an included manifest declares, whose after crosses files", async () => {
		const { state, repo, context, github } = setup({
			"quest.toml": `[repo]\ninclude = ["ci/quest.toml"]\n${RED_MANIFEST}`,
			"ci/quest.toml": '[tests.included]\ntier = "gate"\nrun = "true"\nafter = ["unit"]\n',
		});
		const log = "included | (fail) breaks [1ms]\nquest: included failed\nquest: 1 failed";
		github.runs.push(scheduled(10, repo.main(), { test: log }));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(github.pulls).toHaveLength(2);
		expect(JSON.stringify(github.pulls)).toContain("included");
	});

	test("unreadable run history or membership fails loud and files nothing", async () => {
		const { repo, state, context, github, land } = setup();
		github.runsStatus = 403;
		const unread = await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(unread).toEqual([expect.stringMatching(/^red unread: /)]);
		github.runsStatus = undefined;
		// A revision whose quest.toml does not parse names no suite.
		const broken = repo.pull(5, { "quest.toml": "[tests.unit]\ntier = 7\n" });
		land(broken);
		github.runs.push(scheduled(10, broken, { test: red("render") }));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(
				/^red unfiled https:\/\/github\.com\/upstream\/project\/actions\/runs\/10: [0-9a-f]{40}'s quest\.toml does not parse/,
			),
		]);
		expect(github.pulls).toHaveLength(1);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});
});

const LANDING_MANIFEST = `${RED_MANIFEST}
[land.landing_checks.kuic]
workflow = "landing.yml"
artifact = "kuic-landing"
file = "report/landing.json"
`;

describe("the watcher's landing checks", () => {
	function setup() {
		const repo = upstream();
		const state = tempDir();
		const root = privateRepository(state);
		configure(root, { [`url.${repo.hub}/.insteadOf`]: "https://github.com/", ...GIT_SETTINGS });
		const context: Recovery = { root, token: async () => "token", read: readRemote };
		const land = (head: string) => git(repo.origin, "update-ref", "refs/heads/main", head);
		land(repo.pull(1, { "quest.toml": LANDING_MANIFEST }));
		const github = {
			...world([{ number: 1, head: repo.main(), branch: "main", removals: [], enqueues: [] }]),
			origin: repo.origin,
		};
		github.now = Date.parse(at(59));
		return { repo, state, context, github, land };
	}

	const sha = (char: string) => char.repeat(40);
	/** A report as the check's artifact holds it, for the landing `sha`. */
	const report = (landing: string, outcome: string, extra: Record<string, unknown> = {}) =>
		JSON.stringify({ version: 1, sha: landing, pull: 7, outcome, details: [], ...extra });
	/**
	 * Attempt `attempt` of the landing check's push run `id` on `landing`, which uploaded `body` as its report, or no
	 * artifact for null; `earlier` are the artifacts earlier attempts uploaded.
	 */
	const pushed = (
		id: number,
		landing: string,
		body: string | null,
		{ attempt = 1, earlier = [] as NonNullable<Run["artifacts"]>, conclusion = "failure" } = {},
	): Run => {
		const started = new Date(Date.parse(at(id)) + (attempt - 1) * 1000).toISOString().replace(".000", "");
		return {
			id,
			name: "Landing",
			event: "push",
			head_branch: "main",
			head_sha: landing,
			html_url: `https://github.com/upstream/project/actions/runs/${id}`,
			run_attempt: attempt,
			workflow_id: 2,
			path: ".github/workflows/landing.yml",
			created_at: at(id),
			run_started_at: started,
			conclusion,
			artifacts: [
				...earlier,
				...(body === null
					? []
					: [
							{
								id: id * 10 + attempt,
								name: "kuic-landing",
								created_at: started,
								zip: zip({ "report/landing.json": body }),
							},
						]),
			],
			jobs: [],
		};
	};

	test("each failing landing is filed once in the first milestone with its evidence, and a green, accepted, or rerun one files nothing", async () => {
		const { repo, state, context, github } = setup();
		const base = repo.main();
		github.runs.push(
			pushed(10, sha("a"), report(sha("a"), "pass"), { conclusion: "success" }),
			pushed(11, sha("b"), report(sha("b"), "regression", { details: ["control `x`\nmoved +3%", "fn y moved -2%"] })),
			// A consecutive failure is its own landing.
			pushed(12, sha("c"), report(sha("c"), "measurement_failure", { pull: null })),
			pushed(13, sha("d"), report(sha("d"), "accepted")),
			{ ...pushed(14, sha("e"), report(sha("e"), "regression")), conclusion: "cancelled" },
			// Another workflow's push run is not the check's.
			{ ...pushed(15, sha("f"), report(sha("f"), "regression")), path: ".github/workflows/other.yml" },
		);
		// The own queue passes its alerts along, and a filing raises none.
		const { alerts, posted } = recordAlerts(state);
		Object.assign(context, { alerts });
		const first = await watchPass(REPOSITORY, { state }, deps(github), context);
		// The base stays reachable, so fetching the next one downloads only what changed.
		expect(git(context.root, "rev-parse", "refs/quest/base/main")).toBe(base);
		expect(posted).toEqual([]);
		const regression = github.pulls.find((item) => item.number === 2)!;
		const failure = github.pulls.find((item) => item.number === 3)!;
		expect(regression.branch).toMatch(/^quest-land\/landing-kuic-[0-9a-f]{12}$/);
		const head = git(repo.origin, "rev-parse", `refs/heads/${regression.branch}`);
		const measured = git(repo.origin, "rev-parse", `refs/heads/${failure.branch}`);
		expect(first).toEqual([
			`landing file kuic ${"b".repeat(12)} regression ${head}`,
			`landing file kuic ${"c".repeat(12)} measurement_failure ${measured}`,
			`landing filed kuic ${"b".repeat(12)} 2`,
			`landing filed kuic ${"c".repeat(12)} 3`,
		]);
		expect(github.pulls).toHaveLength(3);
		expect(git(repo.origin, "rev-parse", `${head}^`)).toBe(base);
		const quest = `quest/m0/landing/kuic-${"b".repeat(12)}-regression.md`;
		expect(git(repo.origin, "diff", "--name-only", base, head).split("\n")).toEqual([
			"quest/m0/landing/README.md",
			quest,
		]);
		expect(
			git(repo.origin, "show", `${head}:${quest}`),
		).toBe(`# [S] Fix the kuic regression from ${"b".repeat(12)} on main

## Goal

The landing check \`kuic\` found that landing \`${sha("b")}\` ([#7](https://github.com/upstream/project/pull/7)) regressed \`main\`. Fix the regression, or delete this quest to accept it with the decision recorded in that pull request. quest-land filed it from the check's push run.

## Plan

- control \`x\` moved +3%
- fn y moved -2%

Landing evidence:

- Check: \`kuic\`
- Landing: \`${sha("b")}\`
- Pull request: [#7](https://github.com/upstream/project/pull/7)
- Run: [Landing run 11 attempt 1](https://github.com/upstream/project/actions/runs/11)
- Run ID: \`11\`
- Attempt: \`1\`
- Outcome: \`regression\``);
		// The filing quest carries the structured evidence used by batch jobs.
		const remeasure = git(
			repo.origin,
			"show",
			`${measured}:quest/m0/landing/kuic-${"c".repeat(12)}-measurement_failure.md`,
		);
		expect(remeasure).toStartWith(`# [S] Measure the kuic landing check on ${"c".repeat(12)} on main\n`);
		expect(remeasure).toContain("stays eligible for batch counting");
		expect(remeasure).toContain("- Pull request: none\n");
		expect(remeasure).toEndWith("- Outcome: `measurement_failure`");
		expect(regression.title).toBe(`chore(land): file the kuic regression landing ${"b".repeat(12)}`);
		expect(github.mutations).toEqual([`enqueuePullRequest 2 ${head}`, `enqueuePullRequest 3 ${measured}`]);
		// The filings add no `quest check` finding.
		expect(findings(repo.origin, head)).toEqual(findings(repo.origin, base));
		expect(findings(repo.origin, measured)).toEqual(findings(repo.origin, base));

		// A restart reads nothing again, and a rerun of a filed landing files nothing while its filing is open.
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		const earlier = github.runs[1]!.artifacts!;
		github.runs[1] = pushed(11, sha("b"), report(sha("b"), "regression"), { attempt: 2, earlier });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		// A cancelled run that later measures a regression files it.
		github.runs[4] = pushed(14, sha("e"), report(sha("e"), "regression"));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"e".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"e".repeat(12)} 4`,
		]);
	});

	test("a filed landing stays filed after its quest lands and is deleted, and a closed filing's landing is filed again by a later attempt", async () => {
		const { repo, state, context, github, land } = setup();
		github.runs.push(pushed(10, sha("b"), report(sha("b"), "measurement_failure")));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const filing = github.pulls.find((item) => item.number === 2)!;
		const filed = git(repo.origin, "rev-parse", `refs/heads/${filing.branch}`);
		land(filed);
		filing.state = "MERGED";
		filing.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readLanding(state).filings).toEqual([]);
		// A maintainer deletes the measurement-failure quest; a rerun that regresses files its distinct outcome quest.
		land(
			repo.pull(20, {
				[`quest/m0/landing/kuic-${"b".repeat(12)}-measurement_failure.md`]: null,
				"quest/m0/landing/README.md": null,
			}),
		);
		const earlier = github.runs[0]!.artifacts!;
		github.runs[0] = pushed(10, sha("b"), report(sha("b"), "regression"), { attempt: 2, earlier });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"b".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"b".repeat(12)} 3`,
		]);
		expect(github.pulls).toHaveLength(3);
		const measurement = github.pulls.find((item) => item.number === 3)!;
		measurement.state = "CLOSED";
		measurement.queued = undefined;

		// A filing whose pull request a maintainer closes unlanded is forgotten, and a later attempt files it anew.
		github.runs.push(pushed(11, sha("c"), report(sha("c"), "regression")));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		const closed = github.pulls.find((item) => item.number === 4)!;
		closed.state = "CLOSED";
		closed.queued = undefined;
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(readLanding(state).filings).toEqual([]);
		const before = github.runs[1]!.artifacts!;
		github.runs[1] = pushed(11, sha("c"), report(sha("c"), "regression"), { attempt: 2, earlier: before });
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"c".repeat(12)} regression [0-9a-f]{40}$`)),
			`landing filed kuic ${"c".repeat(12)} 5`,
		]);
	});

	test("a missing, expired, deleted, or malformed report is said once, and a failed download is read again", async () => {
		const { state, context, github } = setup();
		const url = (id: number) => `https://github.com/upstream/project/actions/runs/${id}`;
		const missing = pushed(10, sha("a"), null);
		// Only an artifact uploaded since the attempt started is its own.
		const stale = pushed(11, sha("b"), null, {
			attempt: 2,
			earlier: pushed(11, sha("b"), report(sha("b"), "regression")).artifacts,
		});
		const expired = pushed(12, sha("c"), report(sha("c"), "regression"));
		expired.artifacts![0]!.expired = true;
		const deleted = pushed(13, sha("d"), report(sha("d"), "regression"));
		deleted.artifacts![0]!.zip = null;
		const other = pushed(14, sha("e"), report(sha("f"), "regression"));
		const malformed = pushed(15, sha("e"), "{");
		const unknown = pushed(16, sha("e"), report(sha("e"), "regressed"));
		const wrong = pushed(17, sha("e"), null);
		wrong.artifacts!.push({
			id: 171,
			name: "kuic-landing",
			created_at: at(17),
			zip: zip({ "landing.json": "{}" }),
		});
		github.runs.push(missing, stale, expired, deleted, other, malformed, unknown, wrong);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			`landing unfiled kuic ${url(10)}: it uploaded no artifact named kuic-landing`,
			`landing unfiled kuic ${url(11)}: it uploaded no artifact named kuic-landing`,
			`landing unfiled kuic ${url(12)}: its artifact kuic-landing expired before it was read`,
			`landing unfiled kuic ${url(13)}: its artifact kuic-landing was deleted before it was read`,
			`landing unfiled kuic ${url(14)}: its report names ${sha("f")}, not the run's head ${sha("e")}`,
			expect.stringMatching(new RegExp(`^landing unfiled kuic ${url(15)}: its report is not JSON`)),
			`landing unfiled kuic ${url(16)}: malformed landing report: outcome is not one of pass, accepted, regression, measurement_failure`,
			`landing unfiled kuic ${url(17)}: its artifact kuic-landing holds no report/landing.json`,
		]);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
		expect(github.pulls).toHaveLength(1);

		// Storage failing leaves the run, and the check's later runs, for the next pass; a refused signed URL is
		// asked for again at once.
		github.runs.push(
			pushed(20, sha("b"), report(sha("b"), "regression")),
			pushed(21, sha("c"), report(sha("c"), "regression")),
		);
		github.storage = [503, 503, 503, 503, 503];
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"landing unread kuic: Error: storage HTTP 503 for /repos/upstream/project/actions/artifacts/201/zip",
		]);
		github.storage = [403];
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			expect.stringMatching(new RegExp(`^landing file kuic ${"b".repeat(12)} regression `)),
			expect.stringMatching(new RegExp(`^landing file kuic ${"c".repeat(12)} regression `)),
			`landing filed kuic ${"b".repeat(12)} 2`,
			`landing filed kuic ${"c".repeat(12)} 3`,
		]);
	});
});

test("a landing check's report validates its version and fields", () => {
	const good = { sha: "a".repeat(40), pull: null, outcome: "pass", details: [" a\n b "] };
	expect(parseLandingReport(JSON.stringify({ ...good, version: 1 }))).toEqual({
		...good,
		version: 1,
		details: ["a b"],
	});
	const refused = (value: unknown) => () => parseLandingReport(JSON.stringify(value));
	const valid = { ...good, version: 1 };
	expect(refused([])).toThrow("it is not an object");
	expect(parseLandingReport(JSON.stringify({ ...valid, extra: 1 }))).toEqual({
		...good,
		version: 1,
		details: ["a b"],
	});
	expect(refused({ ...valid, version: 2 })).toThrow("version");
	expect(refused(good)).toThrow("version");
	expect(refused({ ...valid, sha: "abc" })).toThrow("sha is");
	expect(refused({ ...valid, pull: 0 })).toThrow("pull is");
	expect(refused({ ...valid, pull: "7" })).toThrow("pull is");
	expect(refused({ ...valid, details: "x" })).toThrow("details is not a list");
	expect(refused({ ...valid, details: Array(101).fill("x") })).toThrow("details holds more than 100");
	expect(refused({ ...valid, details: [" "] })).toThrow("details[0] is");
	expect(refused({ ...valid, details: ["x".repeat(1001)] })).toThrow("details[0] is longer than 1000");
	expect(refused({ ...valid, pull: undefined })).toThrow("pull is");
});
