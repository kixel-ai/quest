// A round must account for every action, including work completed before another operation failed.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refusal } from "@kixel-ai/quest-core/errors";
import type { Infer } from "@kixel-ai/quest-protocol/schema";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import * as fc from "fast-check";
import { admission } from "../src/ci/admission";
import * as claims from "../src/pr/claims";
import * as fleet from "../src/pr/fleet";
import { NotOpen } from "../src/pr/hold";
import { type LoopState, saveLoop, spillWaits, takeLoop } from "../src/pr/loop";
import { JUDGE, type JudgeGate, type NextAction, reason } from "../src/pr/next/action";
import { applyActions, applyNext, applyOutput } from "../src/pr/next/apply";
import { parseExclude } from "../src/pr/next/exclude";
import * as gathering from "../src/pr/next/gather";
import { GitHubWrites } from "../src/pr/writes";
import { git } from "../src/sys/git";
import { described, initRepository, run, Tree } from "./fixture";
import { facts, HEAD, OLD, plan, probed, pull, starts, tree } from "./next-fixture";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

const local = probed("local", { printLease: true });
const pr = (number: number) => `https://github.com/o/r/pull/${number}`;
const owner = { harness: "codex", session: "coordinator", pid: null };
const state: LoopState = { command: "/quest-run", delegates: [], decisions: [], picks: [], retries: {}, afk: null };

function round(base: string, given = facts()) {
	const at = {
		base,
		branches: new Map(),
		tree: { docs: given.docs, exists: () => true },
		up: {
			git: "origin",
			push: "origin",
			github: { defaultBranch: "main", repository: { owner: "o", repo: "r" } } as claims.Upstream["github"],
		},
		remote: "origin",
		onto: null,
	};
	const target = spyOn(claims, "target").mockResolvedValue(at);
	const gather = spyOn(gathering, "gather").mockResolvedValue(given);
	const probe = spyOn(fleet, "probeFleet").mockResolvedValue([local]);
	return { at, target, gather, probe };
}

test("apply has a JSON schema of its own and takes the whole round", async () => {
	const schema = JSON.parse((await run("schema", "next", "--apply")).stdout);
	expect(schema.required).toEqual(["applied", "dispatches", "deferred", "remaining", "errors"]);
	expect(schema.properties.deferred.items.properties.reason.enum).toContain("excluded");
	for (const flags of [["--apply", "--back"], ["--apply", "3"], ["--no-ff"], ["--exclude", "3"]])
		expect(await run("next", ...flags)).toMatchObject({ code: 2, stdout: "" });
});

test("the loop owner is checked before the dirty checkout, fetching, probing or writing, even with --no-ff", async () => {
	const root = initRepository();
	const { target, gather, probe } = round(HEAD);
	writeFileSync(join(root, "new"), "dirty");
	await saveLoop(root, { ...owner, session: "someone-else" }, state);
	for (const flags of [[], ["--no-ff"]])
		expect(await run("--root", root, "next", "--apply", ...flags)).toMatchObject({
			code: 3,
			stdout: "",
			stderr: expect.stringContaining("someone-else"),
		});
	expect(target).not.toHaveBeenCalled();
	expect(gather).not.toHaveBeenCalled();
	expect(probe).not.toHaveBeenCalled();
});

test("only a clean default branch fast-forwards, to exactly the planned SHA, unless --no-ff skips it", async () => {
	const repo = Tree.committed();
	const root = repo.path;
	const from = git(root, ["rev-parse", "HEAD"]);
	git(root, ["commit", "--allow-empty", "-m", "new base"]);
	const to = git(root, ["rev-parse", "HEAD"]);
	git(root, ["reset", "--hard", from]);
	const { gather, probe } = round(to);
	const apply = (...flags: string[]) => repo.run("next", "--apply", "--json", ...flags);
	writeFileSync(join(root, "new"), "local");
	const dirty = await apply();
	expect(dirty.code).toBe(1);
	expect(JSON.parse(dirty.stdout).errors).toMatchObject([{ stage: "ff_pull", code: "dirty" }]);
	git(root, ["add", "new"]);
	expect((await apply()).code).toBe(1);
	git(root, ["restore", "--staged", "--worktree", "new"]);
	git(root, ["switch", "-c", "work"]);
	expect((await apply()).code).toBe(1);
	expect(gather).not.toHaveBeenCalled();
	expect(probe).not.toHaveBeenCalled();
	expect((await apply("--no-ff")).code).toBe(0);
	expect(git(root, ["rev-parse", "HEAD"])).toBe(from);
	git(root, ["switch", "main"]);
	const advanced = await apply();
	expect(advanced.code).toBe(0);
	expect(JSON.parse(advanced.stdout).applied).toEqual([{ stage: "ff_pull", from, to }]);
	expect(git(root, ["rev-parse", "HEAD"])).toBe(to);
	expect(probe.mock.lastCall![0]).toEqual(["local"]);
});

test("in-flight targets include PRs named by URL and quests named by path, even after a PR opens", async () => {
	const root = initRepository();
	stubEnv("CODEX_THREAD_ID", owner.session);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	const targets = [pr(1), "quest/m0/a.md", "quest/m0/b.md"];
	await saveLoop(root, owner, {
		...state,
		delegates: targets.map((target) => ({ target, environment: null, thread: "t" })),
	});
	const docs = tree({ "a.md": "", "b.md": "" });
	round(
		HEAD,
		facts({ docs, pulls: [pull({ branch: "typo", files: ["docs/help.md"] }, 1), pull({ reviewRecord: null }, 2)] }),
	);
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const land = spyOn(GitHubWrites.prototype, "pick").mockResolvedValue({ head: HEAD, outcome: "queued" });
	const out = await run("--root", root, "next", "--apply", "--no-ff");
	expect(out.code).toBe(0);
	expect(JSON.parse(out.stdout)).toMatchObject({
		applied: [],
		dispatches: [],
		remaining: [],
		deferred: [pr(1), pr(2), targets[2]].map((target) => ({ target, reason: "already_in_flight_in_loop" })),
	});
	expect(admit).not.toHaveBeenCalled();
	expect(land).not.toHaveBeenCalled();
});

test("partial failures keep successful automatic lands and local lease handoffs, and fail the CLI", async () => {
	stubEnv("GH_TOKEN", "token");
	const root = initRepository();
	const pulls = [pull({}, 1), pull({}, 2), pull({ reviewRecord: null }, 3), pull({ reviewRecord: null }, 4)];
	round(HEAD, facts({ pulls }));
	const pick = spyOn(GitHubWrites.prototype, "pick")
		.mockRejectedValueOnce(new Refusal("moved"))
		.mockResolvedValue({ head: HEAD, outcome: "armed" });
	const admit = spyOn(admission, "admit").mockRejectedValueOnce(new Error("ledger")).mockResolvedValue("agent-42");
	const out = await run("--root", root, "next", "--apply", "--json", "--no-ff");
	expect(out.code).toBe(1);
	const report = JSON.parse(out.stdout);
	expect(report.applied).toEqual([
		{ stage: "land", pr: pr(2), head: HEAD, outcome: "armed" },
		{ stage: "admit", target: pr(4), host: "local" },
	]);
	expect(report.errors).toMatchObject([
		{ stage: "land", target: pr(1), message: "moved" },
		{ stage: "admit", target: pr(3), message: "ledger" },
	]);
	expect(report.remaining.map((item: NextAction) => item.pr)).toEqual([pr(1), pr(3)]);
	expect(report.dispatches).toMatchObject([
		{ host: "local", env: { QUEST_GATE_ADMIT_LEASE: "agent-42" }, item: { pr: pr(4) } },
	]);
	expect(pick.mock.calls.map(([, request, options]) => [request, options?.auto])).toEqual(
		[1, 2].map(() => [{ head: HEAD, method: null, direct: false }, true]),
	);
	expect(admit.mock.calls.map(([, , options]) => options)).toEqual([{ tryOnly: true }, { tryOnly: true }]);
});

test("ownership transferred mid-round stops the next mutation and preserves the first receipt", async () => {
	const root = initRepository();
	round(HEAD, facts({ docs: tree({ "a.md": "", "b.md": "" }), claims: [] }));
	await saveLoop(root, owner, state);
	stubEnv("CODEX_THREAD_ID", owner.session);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	const admit = spyOn(fleet, "admitHost").mockImplementation(async () => {
		await takeLoop(root, { ...owner, session: "next" });
		return "agent-1";
	});
	const result = await run("--root", root, "next", "--apply", "--no-ff");
	expect(result.code).toBe(3);
	expect(JSON.parse(result.stdout)).toMatchObject({
		applied: [{ target: "quest/m0/a.md" }],
		remaining: [{ quest: "quest/m0/b.md" }],
		errors: [{ stage: "loop" }],
	});
	expect(admit).toHaveBeenCalledTimes(1);
});

const candidate = plan(facts({ pulls: [pull()] }))[0]!;
const iterate = plan(facts({ pulls: [pull({ mergeable: "conflicting" })] }))[0]!;
const review = plan(facts({ pulls: [pull({ reviewRecord: null })] }))[0]!;
const park = { ...iterate, reasons: [reason("stale_blocked_draft")] };
const start = starts(tree({ "b.md": "" }))[0]!;
const operations = () => ({
	land: mock(async (_pr: string, head: string) => ({ head, outcome: "queued" as const })),
	park: mock(async (_pr: string) => ["queued"]),
	admit: mock(async (_at: fleet.ProbedHost): Promise<string | null | false> => "agent-42"),
});

async function apply(
	actions: NextAction[],
	ops = operations(),
	probes = [local],
	{ afk = false, targets = new Set<string>() } = {},
) {
	const report: Infer<typeof applyOutput> = { applied: [], dispatches: [], deferred: [], remaining: [], errors: [] };
	await applyActions(report, actions, probes, () => targets, ops, { afk });
	return described(applyOutput, report);
}

test("every nonempty subset of judge gates preserves every actionable item verbatim and does no work", async () => {
	const gates = Object.keys(JUDGE) as JudgeGate[];
	const ops = operations();
	const actions = [candidate, iterate, park, start, review].map((item) => fleet.rankFleet([item], [local])[0]!);
	for (let bits = 1; bits < 2 ** gates.length; bits++) {
		const judge = gates.filter((_, i) => bits & (1 << i)).map((gate) => ({ gate, question: JUDGE[gate] }));
		const items = actions.map((item) => ({ ...item, judge }));
		expect(await apply(items, ops)).toEqual({
			applied: [],
			dispatches: [],
			deferred: [],
			errors: [],
			remaining: items,
		});
	}
	for (const method of Object.values(ops)) expect(method).not.toHaveBeenCalled();
});

test("reasons settled without a worker anywhere in an iterate block both parking and ordinary dispatch", async () => {
	const items = (["caused_by", "conventional_title", "landing_stopped"] as const).flatMap((code) =>
		[iterate, park].map((item) => ({ ...item, reasons: [...item.reasons, reason(code)] })),
	);
	const ops = operations();
	expect((await apply(items, ops)).remaining).toEqual(items.map((item) => fleet.rankFleet([item], [local])[0]!));
	for (const method of Object.values(ops)) expect(method).not.toHaveBeenCalled();
});

test("only a not_open refusal for this PR's merged head counts as a successful replay", async () => {
	const ops = operations();
	ops.land
		.mockRejectedValueOnce(new NotOpen(pr(1), "MERGED", HEAD))
		.mockRejectedValueOnce(new NotOpen(pr(2), "CLOSED", HEAD))
		.mockRejectedValueOnce(new NotOpen(pr(3), "MERGED", OLD))
		.mockRejectedValueOnce(new NotOpen(pr(5), "MERGED", HEAD));
	const items = [1, 2, 3, 4].map((number) => ({ ...candidate, pr: pr(number) }));
	const report = await apply(items, ops);
	expect(report.applied).toEqual([{ stage: "land", pr: pr(1), head: HEAD, outcome: "already_merged" }]);
	expect(report.remaining).toEqual(items.slice(1));
	expect(report.errors.map((each) => each.target)).toEqual([pr(2), pr(3), pr(4)]);
});

test("a PR whose files only a person may pick is never landed, whoever decides on its base", async () => {
	const policy = { orchestratorDecisions: true };
	const pulls = [
		pull({ files: [".github/workflows/ci.yml"], policy }, 1),
		pull({ files: ["CODEOWNERS"], policy }, 2),
		pull({ files: ["quest.toml"], policy: { ...policy, repoDecisions: "it changes [repo] review" } }, 3),
		pull({ files: ["quest.toml"], policy }, 4),
	];
	const ops = operations();
	const report = await apply(plan(facts({ pulls })), ops, [local]);
	expect(ops.land.mock.calls.map(([url]) => url)).toEqual([pr(4)]);
	const asked = report.remaining.filter(({ action }) => action === "ask_human");
	expect(asked.map(({ pr, reasons }) => [pr, reasons[0]!.code])).toEqual([
		[pr(1), "protected_path"],
		[pr(2), "protected_path"],
		[pr(3), "repo_decisions"],
	]);
});

test.each([false, true])(
	"refused and skipped parks surface why, and only completed parks count (afk: %s)",
	async (afk) => {
		const ops = operations();
		ops.park
			.mockRejectedValueOnce(new Refusal("held"))
			.mockResolvedValueOnce(["kept x", pr(8), "not landed: needs pick"])
			.mockRejectedValueOnce(new Error("offline"));
		const items = [1, 2, 3, 4].map((number) => ({ ...park, pr: pr(number) }));
		const report = await apply(items, ops, [local], { afk });
		expect(report.applied).toEqual([{ stage: "park", pr: pr(4), lines: ["queued"] }]);
		expect(report.remaining).toMatchObject([
			{ action: "ask_human", afk: afk ? "hold" : null, reasons: [{ detail: "held" }] },
			{
				action: "ask_human",
				afk: afk ? "hold" : null,
				reasons: [{ detail: expect.stringContaining("not landed: needs pick") }],
			},
			items[2],
		]);
		expect(report.errors).toMatchObject([{ stage: "park", target: pr(3), message: "offline" }]);
		expect(ops.admit).not.toHaveBeenCalled();
	},
);

test("only actual admissions consume capacity, on the accepting host", async () => {
	const probes = [probed("first", { headroom: 4 }), probed("second", { headroom: 4 }), local];
	const skipped = [
		{ ...start, judge: [{ gate: "wait_cleared" as const, question: JUDGE.wait_cleared }] },
		{ ...iterate, reasons: [reason("caused_by")] },
		{ ...iterate, reasons: [reason("conventional_title")] },
		{ ...iterate, reasons: [reason("landing_stopped")] },
		park,
		{ ...review, pr: pr(9) },
	];
	const work = starts(tree({ "x.md": "", "y.md": "", "z.md": "" }));
	const ops = operations();
	// The first host is busy once. The second takes that worker and is full for the next two.
	ops.admit.mockResolvedValueOnce(false);
	const report = await apply([...skipped, ...work], ops, probes, { targets: new Set([pr(9)]) });
	expect(ops.admit.mock.calls.map(([at]) => at.host)).toEqual(["first", "second", "first", "local"]);
	expect(report.dispatches.map(({ host }) => host)).toEqual(["second", "first", "local"]);
	expect(report.deferred).toEqual([{ target: pr(9), reason: "already_in_flight_in_loop" }]);
	expect(report.errors).toEqual([]);
});

test("admission follows placement order and advances only past busy, even on a host whose probe said busy", async () => {
	const probes = [probed("busy", { ready: false }), probed("room"), probed("next")];
	const [item] = fleet.rankFleet([start], probes);
	const order = ["room", "next", "busy"];
	for (const a of [0, 3, 255])
		for (const b of [0, 3, 1])
			for (const c of [0, 3, 2]) {
				const results = [a, b, c];
				const first = results.findIndex((code) => code !== 3);
				const ops = operations();
				let count = 0;
				ops.admit.mockImplementation((at) =>
					fleet.admitHost(at, {}, async () => ({ code: results[count++]!, stdout: "", stderr: "failed" })),
				);
				const report = await apply([start], ops, probes);
				expect(ops.admit.mock.calls.map(([at]) => at.host)).toEqual(order.slice(0, first < 0 ? 3 : first + 1));
				if (first < 0) expect(report.deferred).toEqual([{ target: start.quest!, reason: "busy" }]);
				else if (results[first] === 0) {
					expect(report.dispatches).toEqual([
						{ item, host: order[first], entry: 0, routeCommand: start.models[0]!.routeCommand },
					]);
					expect(report.errors).toEqual([]);
				} else {
					expect(report.remaining).toEqual([item!]);
					expect(report.errors).toMatchObject([
						{ stage: "admit", host: order[first], message: expect.stringContaining(`exited ${results[first]}`) },
					]);
					expect(report.dispatches).toEqual([]);
				}
			}
});

test("probe failures fail the CLI and never attempt admission on an unknown host", async () => {
	const root = initRepository();
	const { probe } = round(HEAD, facts({ claims: [] }));
	probe.mockResolvedValue([{ host: "lost", probe: null, error: "unreachable" }]);
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const result = await run("--root", root, "next", "--apply", "--no-ff", "--hosts", "lost");
	expect(result.code).toBe(1);
	const report = JSON.parse(result.stdout);
	expect(report.remaining).toMatchObject([{ quest: "quest/m0/a.md" }]);
	expect(report.errors).toContainEqual({ stage: "probe", host: "lost", code: "failed", message: "unreachable" });
	expect(admit).not.toHaveBeenCalled();
});

test("admission reuses the probe's shell, requesting and forwarding a lease only with explicit support", async () => {
	const calls: string[] = [];
	const probes = await fleet.probeFleet(
		["old", "new"],
		{},
		{
			local: async () => local.probe!,
			remote: async (host, command) => {
				if (host === "old" && command.startsWith("exec")) return { code: 1, stdout: "", stderr: "no login shell" };
				return {
					code: 0,
					stdout: JSON.stringify(probed(host, host === "new" ? { printLease: true } : {}).probe),
					stderr: "",
				};
			},
		},
	);
	const ops = operations();
	ops.admit.mockImplementation((at) =>
		fleet.admitHost(at, {}, async (host, command) => {
			calls.push(command);
			return { code: 0, stdout: host === "new" ? "Welcome\r\nagent-123\r\n" : "", stderr: "" };
		}),
	);
	for (const at of probes) {
		const report = await apply([review], ops, [at]);
		expect(report.dispatches[0]!.env).toEqual(at.host === "new" ? { QUEST_GATE_ADMIT_LEASE: "agent-123" } : undefined);
	}
	expect(calls).toEqual(["quest admit --try", `exec "$SHELL" -lc 'quest admit --try --print-lease'`]);
	await expect(
		fleet.admitHost(probes[1]!, {}, async () => ({ code: 0, stdout: "Welcome", stderr: "" })),
	).rejects.toThrow("lease ID");
});

test("an applied round admits no one-family host for a quest into a base that guards every review", async () => {
	const repo = Tree.committed();
	const base = git(repo.path, ["rev-parse", "HEAD"]);
	const docs = tree({ "a.md": "" }, "XS");
	const missing = { state: "missing" as const, error: "not installed" };
	const given = (reviewGuard: string | null) => facts({ docs, claims: [], reviewGuard });
	const { gather, probe } = round(base, given("the base guards it"));
	const one = { ...local.probe!, reviewers: { ...local.probe!.reviewers, codex: missing, agy: missing } };
	probe.mockResolvedValue([{ host: "local", probe: one, error: null }]);
	const admit = spyOn(fleet, "admitHost").mockResolvedValue("agent-1");
	const apply = async () => JSON.parse((await run("--root", repo.path, "next", "--apply", "--no-ff")).stdout);
	expect((await apply()).deferred).toEqual([{ target: "quest/m0/a.md", reason: "no_eligible_host" }]);
	expect(admit).not.toHaveBeenCalled();
	gather.mockResolvedValue(given(null));
	expect((await apply()).dispatches).toHaveLength(1);
});

test("a failed probe is reported once and leaves a busy round deferred", async () => {
	const ops = operations();
	ops.admit.mockResolvedValue(false);
	const report = await apply([start], ops, [local, { host: "lost", probe: null, error: "offline" }]);
	expect(report.errors).toEqual([{ stage: "probe", host: "lost", code: "failed", message: "offline" }]);
	expect(report.deferred).toEqual([{ target: start.quest!, reason: "busy" }]);
	expect(report.remaining).toEqual([]);
	expect(ops.admit).toHaveBeenCalledTimes(1);
});

test("a loop transfer between hosts is never attributed to the busy host", async () => {
	const ops = operations();
	ops.admit.mockResolvedValue(false);
	const report: Infer<typeof applyOutput> = { applied: [], dispatches: [], deferred: [], remaining: [], errors: [] };
	await applyActions(
		report,
		[start],
		[local, probed("next")],
		() => {
			if (ops.admit.mock.calls.length) throw new Refusal("lost loop");
			return new Set();
		},
		ops,
	);
	expect(report.errors).toEqual([{ stage: "loop", target: start.quest!, code: "refused", message: "lost loop" }]);
	expect(report.remaining).toEqual([start]);
});

test.each([
	["an ordinary base", null],
	["a base that guards every review", "the base guards it"],
])("an in-base bot on %s still needs two review seats despite its security pass exemption", async (_, reviewGuard) => {
	const bot = pull({ author: { login: "dependabot", access: "read" }, securityPassExempt: true, reviewRecord: null });
	const { probe } = round(HEAD, facts({ pulls: [{ ...bot, reviewGuard }] }));
	probe.mockResolvedValue([
		probed("single", { reviews: { M: { seats: 1, models: [local.probe!.reviews!.M!.models[0]!] } } }),
		probed("local"),
	]);
	spyOn(admission, "admit").mockResolvedValue("agent-local");
	const result = await run("--root", initRepository(), "next", "--apply", "--no-ff");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.stdout).dispatches).toMatchObject([
		{
			item: {
				pr: pr(1),
				// The bot's own reason wins on a guarded base, which keeps its review read-only.
				twoSeats: { why: "for a contributor's PR", contributor: true },
				fleet: { excluded: [{ host: "single", why: expect.stringContaining("too few reviewers") }] },
			},
			host: "local",
			env: { QUEST_GATE_ADMIT_LEASE: "agent-local" },
		},
	]);
});

const blip = (busyForMs = 0) => probed("arm", { arch: "aarch64", ready: false, reason: "queue", busyForMs });
const hot = probed("x86", { load: 36 });

test("a spill waits only for a hot fallback, preserving the selected route and lease", async () => {
	const ops = operations();
	ops.admit.mockImplementation(async ({ host }) => (host === "arm" ? false : "agent-42"));
	const held = await apply([start], ops, [blip(), hot]);
	expect(held.deferred).toMatchObject([
		{
			target: start.quest,
			reason: "spillover_wait",
			fleet: {
				ranked: [{ host: "arm", ready: false }],
				excluded: [{ host: "x86", why: expect.stringContaining("watermark") }],
			},
		},
	]);
	expect(held.dispatches).toEqual([]);
	for (const probes of [
		[blip(), probed("x86")],
		[blip(fleet.SPILL_WAIT_MS), hot],
	]) {
		const report = await apply([start], ops, probes);
		expect(report.deferred).toEqual([]);
		expect(report.dispatches).toMatchObject([
			{
				host: "x86",
				entry: 0,
				routeCommand: start.models[0]!.routeCommand,
				env: { QUEST_GATE_ADMIT_LEASE: "agent-42" },
			},
		]);
	}
	expect(ops.admit.mock.calls.map(([at]) => at.host)).toEqual(["arm", "x86", "x86"]);
});

test("a full earlier host cannot mask a hold, and the CLI gives the coordinator one wakeup", async () => {
	const repo = Tree.committed();
	const docs = tree({ "a.md": "", "b.md": "", "c.md": "" });
	const { probe } = round(git(repo.path, ["rev-parse", "HEAD"]), facts({ docs, claims: [] }));
	const first = probed("first");
	first.probe!.cpu.budget = 4;
	const hosts = [first, blip(10_000), hot];
	probe.mockResolvedValue(hosts);
	const out = await repo.run("next", "--hosts", "first,arm,x86", "--json");
	expect(out.code).toBe(0);
	const actions: NextAction[] = JSON.parse(out.stdout);
	expect(actions.map(({ fleet }) => fleet!.ranked[0]!.host)).toEqual(["first", "arm", "arm"]);
	expect(out.stderr.match(/one wakeup within 50000ms/g)).toHaveLength(1);
	expect(out.stderr).toContain("outstanding admission");

	const file = join(repo.path, "rank.json");
	writeFileSync(file, JSON.stringify({ hosts: hosts.slice(1), work: start, waitedMs: 59_999 }));
	const rank = await repo.run("admit", "--rank", file);
	expect(rank.code).toBe(0);
	expect(rank.stderr).toContain("one wakeup within 1ms");
	expect(rank.stderr).toContain("waitedMs");
	expect(JSON.parse(rank.stdout).retryAfterMs).toBe(1);
});

test("eight decaying reservations fit live admission but cannot bypass the hold, even beside a failed probe", async () => {
	// At 37.5s the eight agents reserve 28 of 32 CPUs. The planner charges all 32.
	const pending = probed("x86", { pending: 8 });
	pending.probe!.cpu.budget = 32;
	const ops = operations();
	ops.admit.mockImplementation(async ({ host }) => (host === "arm" ? false : "agent-42"));
	const probes = [blip(), pending];
	const held = await apply([start], ops, [...probes, { host: "down", probe: null, error: "lost" }]);
	expect(held.errors).toEqual([{ stage: "probe", host: "down", code: "failed", message: "lost" }]);
	expect(held.deferred).toMatchObject([{ reason: "spillover_wait", fleet: { retryAfterMs: fleet.SPILL_WAIT_MS } }]);
	expect(ops.admit.mock.calls.map(([at]) => at.host)).toEqual(["arm"]);
	const expired = await apply([start], ops, [blip(fleet.SPILL_WAIT_MS), pending]);
	expect(expired.dispatches).toMatchObject([{ host: "x86" }]);
	expect(expired.dispatches[0]!.item.fleet!.ranked[1]).toMatchObject({ host: "x86", ready: false, load: 1 });
});

test("takeover during planning keeps the fast-forward receipt and the plan", async () => {
	const repo = Tree.committed();
	const root = repo.path;
	const from = git(root, ["rev-parse", "HEAD"]);
	git(root, ["commit", "--allow-empty", "-m", "base"]);
	const to = git(root, ["rev-parse", "HEAD"]);
	git(root, ["reset", "--hard", from]);
	stubEnv("CODEX_THREAD_ID", owner.session);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	await saveLoop(root, owner, state);
	const given = facts({ docs: tree({ "a.md": "" }), claims: [] });
	const { gather } = round(to, given);
	gather.mockImplementationOnce(async () => {
		await takeLoop(root, { ...owner, session: "successor" });
		return given;
	});
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const out = await repo.run("next", "--apply");
	expect(out.code).toBe(3);
	expect(JSON.parse(out.stdout)).toMatchObject({
		applied: [{ stage: "ff_pull", from, to }],
		remaining: [{ quest: "quest/m0/a.md" }],
		errors: [{ stage: "loop", code: "refused" }],
	});
	expect(admit).not.toHaveBeenCalled();
});

test("the target clock survives interrupted admission, handoff and flapping probes until admission or completion", async () => {
	const root = initRepository();
	const { at } = round(HEAD);
	const ops = operations();
	let now = 0;
	const step = (primary: fleet.ProbedHost, actions: NextAction[] = [start]) =>
		applyNext(
			root,
			{ ff: false },
			{
				...ops,
				now: () => now,
				target: async () => at,
				read: async () => ({ actions, probes: [primary, hot], pools: null, branches: new Map() }),
			},
		);
	ops.admit.mockRejectedValueOnce(new Error("cancelled")).mockResolvedValue(false);
	expect((await step(blip())).errors).toMatchObject([{ stage: "admit", message: "cancelled" }]);
	stubEnv("CODEX_THREAD_ID", owner.session);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	await saveLoop(root, owner, state, { handOff: true });
	await takeLoop(root, owner);
	now = fleet.SPILL_WAIT_MS / 2;
	expect((await step(probed("arm"))).deferred).toMatchObject([{ reason: "busy" }]);
	await saveLoop(root, owner, state);
	now = fleet.SPILL_WAIT_MS - 1;
	expect((await step(blip())).deferred).toMatchObject([{ reason: "spillover_wait" }]);
	now++;
	expect((await step(blip())).deferred).toMatchObject([{ reason: "busy" }]);
	now++;
	ops.admit.mockImplementation(async ({ host }) => (host === "x86" ? "agent-42" : false));
	const next = starts(tree({ "next.md": "" }))[0]!;
	const report = await step(blip(), [next, start]);
	expect(report.dispatches).toMatchObject([{ host: "x86", item: { quest: start.quest } }]);
	expect(report.deferred).toMatchObject([{ target: next.quest, reason: "spillover_wait" }]);
	expect((await step(blip())).deferred).toMatchObject([{ reason: "spillover_wait" }]);
	now += fleet.SPILL_WAIT_MS;
	await step(blip(), []);
	expect((await step(blip())).deferred).toMatchObject([{ reason: "spillover_wait" }]);
	ops.admit.mockResolvedValueOnce("agent-primary");
	expect((await step(probed("arm"))).dispatches).toMatchObject([{ host: "arm" }]);
	now += fleet.SPILL_WAIT_MS;
	expect((await step(blip())).deferred).toMatchObject([{ reason: "spillover_wait" }]);
});

test("an expired spill clock still admits guarded work only where two reviewers can run", async () => {
	const root = initRepository();
	const { at } = round(HEAD);
	const ops = operations();
	const missing = { state: "missing" as const, error: "not installed" };
	const one = probed("one");
	one.probe!.reviewers = { ...one.probe!.reviewers, codex: missing, agy: missing };
	const [guarded] = plan(facts({ docs: tree({ "a.md": "" }, "XS"), claims: [], reviewGuard: "the base guards it" }));
	let now = 0;
	const step = (probes: fleet.ProbedHost[]) =>
		applyNext(
			root,
			{ ff: false },
			{
				...ops,
				now: () => now,
				target: async () => at,
				read: async () => ({ actions: [guarded!], probes, pools: null, branches: new Map() }),
			},
		);
	ops.admit.mockImplementation(async ({ host }) => (host === "arm" ? false : "agent-42"));
	expect((await step([blip(), one, hot])).deferred).toMatchObject([{ reason: "spillover_wait" }]);
	now = fleet.SPILL_WAIT_MS;
	expect((await step([blip(), one])).deferred).toMatchObject([{ reason: "busy" }]);
	expect((await step([blip(), one, hot])).dispatches).toMatchObject([{ host: "x86" }]);
	expect(ops.admit.mock.calls.map(([{ host }]) => host)).toEqual(["arm", "arm", "x86"]);
});

test("apply sends reviews to --review-hosts, probes a shared host once, and counts it in both pools", async () => {
	const root = initRepository();
	const docs = tree({ "a.md": "\n## Hosts\n\n- x86_64\n", "b.md": "\n## Hosts\n\n- x86_64\n" });
	const arm = probed("arm", { arch: "aarch64" });
	const given = facts({ docs, pulls: [pull({ reviewRecord: null }, 1)] });
	const { probe } = round(HEAD, given);
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const next = async (...flags: string[]) => {
		const out = await run("--root", root, "next", "--apply", "--no-ff", ...flags);
		expect(out.code, out.stderr).toBe(0);
		const { dispatches } = JSON.parse(out.stdout) as Infer<typeof applyOutput>;
		return dispatches.map(({ item, host, readOnly }) => [item.action, host, readOnly]);
	};
	probe.mockResolvedValue([local, arm]);
	expect(await next("--review-hosts", "arm,local")).toEqual([
		["dispatch_review", "arm", true],
		["dispatch_start", "local", undefined],
	]);
	expect(probe.mock.lastCall![0]).toEqual(["local", "arm"]);
	// One agent fills `both`, so the build it would take first goes elsewhere.
	probe.mockResolvedValue([probed("both", { headroom: 4 }), probed("spare")]);
	expect(await next("--hosts", "both,spare", "--review-hosts", "both")).toEqual([
		["dispatch_review", "both", undefined],
		["dispatch_start", "spare", undefined],
	]);
	expect(probe.mock.lastCall![0]).toEqual(["both", "spare"]);
	expect(admit).toHaveBeenCalledTimes(4);
});

test("--review-hosts takes a PR into a base that guards every review only where two reviewers can run", async () => {
	const root = initRepository();
	const given = (reviewGuard: string | null) => {
		const body = "## Models\n\n- Size: XS";
		return facts({ pulls: [{ ...pull({ reviewRecord: null, body }), reviewGuard }] });
	};
	const missing = { state: "missing" as const, error: "not installed" };
	const { gather, probe } = round(HEAD, given("the base guards it"));
	const one = probed("one");
	one.probe!.reviewers = { ...one.probe!.reviewers, codex: missing, agy: missing };
	probe.mockResolvedValue([local, one, probed("two")]);
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const next = async (reviewHosts: string) => {
		const out = await run("--root", root, "next", "--apply", "--no-ff", "--review-hosts", reviewHosts);
		expect(out.code, out.stderr).toBe(0);
		const { dispatches, deferred } = JSON.parse(out.stdout) as Infer<typeof applyOutput>;
		return [dispatches.map(({ host }) => host), deferred.map(({ reason }) => reason)];
	};
	// `local` seats two, but a review never falls back to the hosts that build.
	expect(await next("one")).toEqual([[], ["no_eligible_host"]]);
	expect(admit).not.toHaveBeenCalled();
	expect(await next("one,two")).toEqual([["two"], []]);
	gather.mockResolvedValue(given(null));
	expect(await next("one")).toEqual([["one"], []]);
});

test("--review-hosts refuses --back, and a viewer whose own PR needs its review recorded", async () => {
	expect(await run("next", "--back", "--review-hosts", "arm")).toMatchObject({ code: 2, stdout: "" });
	const root = initRepository();
	round(HEAD, facts({ push: false }));
	const out = await run("--root", root, "next", "--review-hosts", "arm");
	expect(out).toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("write access") });
});

/** PRs 1 to 5: a planning merge, a fix merge, a stale draft to park, and two reviews, of which the last is unexcluded. */
const shared = () => {
	const branches = new Map([
		[pr(1), "quest-import/3078"],
		[pr(2), "fix/a/b"],
		[pr(3), "quest/m0/a"],
		[pr(4), "fix/c"],
		[pr(5), "quest/m0/b"],
	]);
	const actions = [candidate, candidate, park, review, review].map((item, i) => ({ ...item, pr: pr(i + 1) }));
	return { actions, branches };
};
const empty = (): Infer<typeof applyOutput> => ({
	applied: [],
	dispatches: [],
	deferred: [],
	remaining: [],
	errors: [],
});

test.each([
	["numbers, repeated", ["1", "#2", "3", "4"]],
	["numbers, comma-separated", ["1,#2,3,4"]],
	["URLs", [`${pr(1)},${pr(2)}/`, `${pr(3)}#discussion`, "https://github.com/O/R/pull/4"]],
	["branch globs", ["quest-import/*,fix/*", "quest/m?/a"]],
])("excluded PRs named by %s are never landed, parked, admitted or counted", async (_, values) => {
	const { actions, branches } = shared();
	const ops = operations();
	const report = empty();
	// The host takes one agent, which an excluded review must not use up.
	const exclude = parseExclude(values);
	await applyActions(report, actions, [probed("local", { headroom: 4 })], () => new Set(), ops, { branches, exclude });
	expect(described(applyOutput, report)).toMatchObject({
		applied: [{ stage: "admit", target: pr(5), host: "local" }],
		dispatches: [{ item: { pr: pr(5), fleet: { ranked: [{ ready: true }] } } }],
		deferred: [1, 2, 3, 4].map((number) => ({ target: pr(number), reason: "excluded" })),
		remaining: [],
		errors: [],
	});
	expect(ops.land).not.toHaveBeenCalled();
	expect(ops.park).not.toHaveBeenCalled();
	expect(ops.admit).toHaveBeenCalledTimes(1);
});

test("planning merge candidates stay in remaining, while other merges, and a planning PR's review, still apply", async () => {
	const branches = new Map([
		[pr(1), "quest-import/3078"],
		[pr(2), "quest-plan/cache"],
		[pr(3), "quest/m0/a"],
		[pr(4), "fix/quest-plan/a"],
		[pr(5), "quest-import/3079"],
	]);
	const actions = [1, 2, 3, 4].map((number): NextAction => ({ ...candidate, pr: pr(number) }));
	actions.push({ ...review, pr: pr(5) });
	const ops = operations();
	const report = empty();
	await applyActions(report, actions, [local], () => new Set(), ops, { branches });
	expect(ops.land.mock.calls.map(([url]) => url)).toEqual([pr(3), pr(4)]);
	expect(report.remaining).toEqual(actions.slice(0, 2));
	expect(report.dispatches).toMatchObject([{ item: { pr: pr(5) } }]);
	expect([report.errors, report.deferred]).toEqual([[], []]);
});

test("the CLI excludes by head branch and number, landing the rest", async () => {
	stubEnv("GH_TOKEN", "token");
	const root = initRepository();
	const pulls = [
		pull({ branch: "fix/a" }, 1),
		pull({ branch: "quest/m0/a" }, 2),
		pull({ branch: "fix/b" }, 3),
		pull({ branch: "quest-plan/c" }, 4),
		pull({ branch: "quest-import/d", reviewRecord: null }, 5),
	];
	round(HEAD, facts({ pulls, claims: [] }));
	const pick = spyOn(GitHubWrites.prototype, "pick").mockResolvedValue({ head: HEAD, outcome: "armed" });
	const admit = spyOn(fleet, "admitHost").mockResolvedValue(null);
	const flags = ["--exclude", "1,quest-import/*", "--exclude", pr(3)];
	const out = await run("--root", root, "next", "--apply", "--no-ff", ...flags);
	expect(out.code, out.stderr).toBe(0);
	const report: Infer<typeof applyOutput> = JSON.parse(out.stdout);
	expect(report.applied.filter(({ stage }) => stage === "land")).toMatchObject([{ pr: pr(2) }]);
	expect(pick).toHaveBeenCalledTimes(1);
	expect(report.deferred).toEqual([1, 3, 5].map((number) => ({ target: pr(number), reason: "excluded" })));
	expect(report.remaining.map((item) => item.pr)).toContain(pr(4));
	// Only the ready quest is left to admit.
	expect(admit.mock.calls.length).toBe(report.dispatches.length);
	expect(report.dispatches.every(({ item }) => item.pr === null)).toBe(true);
});

test("an unusable selector exits 2 before the round reads or changes anything", async () => {
	const repo = Tree.committed();
	const from = git(repo.path, ["rev-parse", "HEAD"]);
	git(repo.path, ["commit", "--allow-empty", "-m", "new base"]);
	const { target, gather, probe } = round(git(repo.path, ["rev-parse", "HEAD"]));
	git(repo.path, ["reset", "--hard", from]);
	const malformed = ["", "3,", ",3", "3,,4", " 3", "3, 4", "fix/\t", "0", "#0", "03", "#3a", "9".repeat(20)];
	malformed.push("https://github.com/o/r/issues/3", "http://github.com/o/r/pull/3", "github.com/o/r/pull/3", "o/r#3");
	malformed.push("https://example.com/3", "a..b", "a@{b", "/a", "a/", "a//b", "a~", "a^", "a:b", "a\\b");
	malformed.push("a[bc]", "a[", "{a,b}", "!a");
	for (const selector of malformed)
		expect(await repo.run("next", "--apply", "--exclude", selector), selector).toMatchObject({
			code: 2,
			stdout: "",
			stderr: expect.stringContaining("--exclude"),
		});
	expect(target).not.toHaveBeenCalled();
	// The upstream's name decides whose PR a URL is, before the fast-forward.
	expect(await repo.run("next", "--apply", "--exclude", "https://github.com/o/other/pull/3")).toMatchObject({
		code: 2,
		stdout: "",
		stderr: expect.stringContaining("not a PR of o/r"),
	});
	expect(git(repo.path, ["rev-parse", "HEAD"])).toBe(from);
	expect(gather).not.toHaveBeenCalled();
	expect(probe).not.toHaveBeenCalled();
});

test("a branch glob is refused exactly when git allows no such branch or it uses another glob's syntax", () => {
	const root = initRepository();
	const allowed = (branch: string) => {
		try {
			git(root, ["check-ref-format", `refs/heads/${branch}`]);
			return true;
		} catch {
			return false;
		}
	};
	const parts = ["a", "/", ".", "..", "@", "@{", ".lock", "~", "^", ":", "\\", " ", "\x7f", "é", "$(x)|+"];
	for (const first of ["", ...parts])
		for (const second of parts) {
			const branch = `a${first}${second}`;
			const accepted = () => parseExclude([branch]).matches(pr(1), branch);
			if (allowed(branch) && !branch.includes("{")) expect(accepted(), branch).toBe(true);
			else expect(accepted, branch).toThrow("--exclude");
		}
});

test("branch globs match whole names as an independent matcher does", () => {
	// Git branch names are case-sensitive.
	expect(parseExclude(["fix/*"]).matches(pr(1), "Fix/a")).toBe(false);
	const reference = (glob: string, name: string): boolean => {
		if (glob === "") return name === "";
		if (glob[0] === "*") return reference(glob.slice(1), name) || (name !== "" && reference(glob, name.slice(1)));
		return name !== "" && (glob[0] === "?" || glob[0] === name[0]) && reference(glob.slice(1), name.slice(1));
	};
	const piece = (...extra: string[]) => fc.array(fc.constantFrom("a", "b", "-", "+", ...extra), { maxLength: 6 });
	fc.assert(
		fc.property(piece("*", "?"), piece("/", "."), (glob, name) => {
			const pattern = `q${glob.join("")}`;
			const branch = `q${name.join("")}`;
			expect(parseExclude([pattern]).matches(pr(1), branch)).toBe(reference(pattern, branch));
		}),
		{ numRuns: 2_000 },
	);
});

test("an excluded review loses its spillover clock, and one left in the round keeps its own", async () => {
	const root = initRepository();
	const { at } = round(HEAD);
	const ops = operations();
	ops.admit.mockResolvedValue(false);
	let now = 0;
	const actions = [1, 2].map((number) => ({ ...review, pr: pr(number) }));
	const step = (exclude?: string) =>
		applyNext(
			root,
			{ ff: false, exclude: exclude === undefined ? undefined : parseExclude([exclude]) },
			{
				...ops,
				now: () => now,
				target: async () => at,
				read: async () => ({ actions, probes: [blip(), hot], pools: null, branches: new Map() }),
			},
		);
	const reasons = (report: Infer<typeof applyOutput>) => report.deferred.map(({ target, reason }) => [target, reason]);
	expect(reasons(await step())).toEqual([1, 2].map((number) => [pr(number), "spillover_wait"]));
	now = fleet.SPILL_WAIT_MS / 2;
	expect(reasons(await step("1"))).toEqual([
		[pr(1), "excluded"],
		[pr(2), "spillover_wait"],
	]);
	now = fleet.SPILL_WAIT_MS;
	// The first starts its minute again. The second's has run out, so it tries every host.
	expect(reasons(await step())).toEqual([
		[pr(1), "spillover_wait"],
		[pr(2), "busy"],
	]);
});

test.each(["opening the spillover clocks", "mid-round"])(
	"losing the loop %s keeps earlier receipts and never returns an excluded PR",
	async (when) => {
		const root = initRepository();
		const { actions, branches } = shared();
		const ops = operations();
		const report = empty();
		const opening = when !== "mid-round";
		const guard = () => {
			if (ops.land.mock.calls.length) throw new Refusal("lost loop");
			return new Set<string>();
		};
		await applyActions(report, actions, [local], guard, ops, {
			branches,
			exclude: parseExclude(["1,4"]),
			spill: async (targets) => {
				expect([...targets]).toEqual([pr(3), pr(5)]);
				if (opening) throw new Refusal("lost loop");
				return spillWaits(root, targets);
			},
		});
		expect(report.deferred).toEqual([1, 4].map((number) => ({ target: pr(number), reason: "excluded" })));
		expect(report.errors).toMatchObject([{ stage: "loop", code: "refused", message: "lost loop" }]);
		expect(report.applied).toMatchObject(opening ? [] : [{ stage: "land", pr: pr(2) }]);
		expect(report.remaining.map((item) => item.pr)).toEqual((opening ? [2, 3, 5] : [3, 5]).map(pr));
	},
);
