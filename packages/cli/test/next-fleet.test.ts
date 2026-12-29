// How `quest next` ranks hosts for each action.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Size } from "@kixel-ai/quest-core/doc";
import type { HostProbe } from "../src/ci/probe";
import { hostList } from "../src/commands/arguments";
import { type ProbedHost, probeFleet, rankFleet, rankWork } from "../src/pr/fleet";
import { nextAction } from "../src/pr/next/action";
import { nextLine } from "../src/pr/next/render";
import * as models from "../src/review/models";
import { described } from "./fixture";
import { AT, all, facts, plan, pull, starts, tree } from "./next-fixture";

afterEach(() => {
	mock.restore();
});

const GiB = 2 ** 30;

/** An idle Linux host whose every CLI runs, changed by `given`. */
function probed(host: string, given: Partial<HostProbe> & { load?: number; headroom?: number } = {}): ProbedHost {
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
		reviews: models.REVIEWS,
		...rest,
	};
	return { host, probe, error: null };
}

/** The first quest's fleet, ranked hosts by name and excluded ones with why. */
function fleetOf(probes: ProbedHost[], body = "", size: Size = "S") {
	const [item] = rankFleet(starts(tree({ "c.md": body }, size)), probes);
	const { ranked, excluded } = item!.fleet!;
	return {
		ranked,
		names: ranked.map(({ host }) => host),
		excluded: excluded.map(({ host, why }) => `${host}: ${why}`),
	};
}

test("admit --rank ranks probes for one dispatch as next --hosts does, and refuses what it cannot read", () => {
	const [listed] = starts(tree({ "a.md": "" }, "M"));
	const probes = [probed("loaded", { load: 20 }), probed("idle"), probed("mac", { os: "macos" })];
	const work = {
		action: "dispatch_start",
		size: "M",
		models: listed!.models,
		arm: listed!.arm,
		cohort: listed!.cohort,
		hosts: { os: ["linux"], arch: [], nix: false },
	};
	const rank = (hosts: unknown[], change: object = {}) =>
		rankWork(JSON.stringify({ hosts, work: { ...work, ...change } }));
	const fleet = rank([...probes, { host: "down", probe: null, error: "timed out" }]);
	expect(fleet.ranked.map(({ host }) => host)).toEqual(["loaded", "idle"]);
	expect(fleet.excluded.map(({ host }) => host)).toEqual(["mac", "down"]);
	expect(fleet.ranked[0]!.routeCommand).toBe(listed!.models[0]!.routeCommand);
	// Where platform does not matter, a host nobody could probe ranks last.
	expect(rank([{ host: "down", probe: null }, probes[1]!], { hosts: null }).ranked.map(({ host }) => host)).toEqual([
		"idle",
		"down",
	]);
	expect(() => rank([probes[0]!, probes[0]!])).toThrow("give each host once");
	expect(() => rank([{ host: "odd", probe: { ready: true } }])).toThrow("unreadable snapshot");
	expect(() => rank(probes, { size: "XXL" })).toThrow("size");
	expect(() => rankWork("nope")).toThrow();
});

const percent = (remainingPercent: number) => ({ remainingPercent, updatedAt: AT });
const bad = (state: "missing" | "logged-out" | "unsupported" | "unavailable") => ({ state, error: "why" });

test("hosts with room rank as listed, whatever their load or memory, and one that cannot be probed comes last", () => {
	const { ranked, names } = fleetOf([
		{ host: "down", probe: null, error: "Connection refused" },
		probed("full", { ready: false, reason: "queue" }),
		probed("loaded", { load: 20 }),
		probed("small", { headroom: 8 }),
		probed("pending", { pending: 1, headroom: 60 }),
		probed("big", { headroom: 48 }),
	]);
	expect(names).toEqual(["loaded", "small", "pending", "big", "full", "down"]);
	expect(ranked.at(-1)).toMatchObject({ ready: null, load: null, error: "Connection refused" });
	expect(ranked[0]).toMatchObject({ ready: true, load: 0.5, entry: 0, error: null });
});

/** A host without Antigravity, whose two seats need both other reviewers. */
const agyless = { ...all, agy: bad("missing") };

test("a host is excluded when its review sandbox is broken or too few reviewers can run", () => {
	const { names, excluded } = fleetOf(
		[
			probed("broken", { reviewers: { ...all, codex: bad("unsupported") } }),
			probed("alone", { reviewers: { ...agyless, codex: bad("missing") } }),
			probed("spent", { reviewers: agyless, quota: { claude: percent(0) } }),
			probed("exhausted", { quota: { codex: percent(0), agy: percent(0) } }),
			probed("sound"),
			// Antigravity takes the seat of a reviewer that is missing or out of quota.
			probed("backed up", { reviewers: { ...all, codex: bad("missing") } }),
			probed("limited", { quota: { codex: percent(0) } }),
			// A quest there that reports no reviewers says nothing against it, and with no ladder it runs the built-in one.
			probed("older", { reviewers: undefined as never }),
			probed("unconfigured", { reviewers: { ...agyless, codex: bad("missing") }, reviews: undefined as never }),
		],
		"",
		"M",
	);
	// Inclusion only: relative order between `older` and Codex-less hosts depends on `c.md`'s writer A/B draw.
	expect([...names].sort()).toEqual(["backed up", "limited", "older", "sound"]);
	expect(excluded).toEqual([
		"broken: codex cannot review there: why",
		"alone: too few reviewers can run: codex missing, agy missing",
		"spent: too few reviewers can run: claude limited, agy missing",
		"exhausted: too few reviewers can run: codex limited, agy limited",
		"unconfigured: too few reviewers can run: codex missing, agy missing",
	]);
	// A host's own review ladder decides, not this one's.
	const own = (seats: number, ...ranked: models.ReviewModel[]) => ({ reviews: { M: { seats, models: ranked } } });
	const [opus, astra] = models.REVIEWS.M.models;
	const noCodex = { reviewers: { ...all, codex: bad("missing") } };
	const configured = fleetOf(
		[
			probed("claude", { ...noCodex, ...own(1, opus!) }),
			probed("codex", { ...noCodex, ...own(1, astra!) }),
			probed("prefixed", {
				quota: { codex: { ...percent(40), models: { [astra!.model]: percent(0) } } },
				...own(1, { ...astra!, model: `openai/${astra!.model}` }),
			}),
		],
		"",
		"M",
	);
	expect(configured.names).toEqual(["claude"]);
	expect(configured.excluded).toEqual([
		"codex: too few reviewers can run: codex missing",
		"prefixed: too few reviewers can run: codex limited",
	]);
	// XS and S seat Claude alone, so only a host where no reviewer runs, or Claude's sandbox is broken, is out.
	const codexless = { ...agyless, codex: bad("missing") };
	for (const size of ["XS", "S"] as const) {
		const built = fleetOf(
			[
				probed("alone", { reviewers: codexless }),
				probed("spent", { quota: { codex: percent(0) } }),
				probed("backup", { reviewers: { ...all, claude: bad("logged-out") } }),
				probed("broken", { reviewers: { ...all, claude: bad("unsupported") } }),
				probed("none", { reviewers: { ...codexless, claude: bad("logged-out") } }),
			],
			"",
			size,
		);
		expect([...built.names].sort(), size).toEqual(["alone", "backup", "spent"]);
		expect(built.excluded, size).toEqual([
			"broken: claude cannot review there: why",
			"none: too few reviewers can run: claude logged-out, codex missing, agy missing",
		]);
	}
});

test("a contributor's PR goes only to a host that can seat two reviewers, whatever its own ladder seats", () => {
	const url = "https://github.com/o/r/pull/1";
	const [opus] = models.REVIEWS.M.models;
	const probes = [
		probed("missing", { reviewers: { ...agyless, codex: bad("missing") } }),
		probed("one", {
			reviewers: { ...agyless, codex: bad("missing") },
			reviews: { M: { ...models.REVIEWS.M, seats: 1 } },
		}),
		probed("backup", { quota: { codex: percent(0) } }),
		probed("single", { reviews: { M: { seats: 1, models: [opus!] } } }),
		probed("both"),
	];
	const place = (contributors?: ReadonlySet<string>) => {
		const [item] = rankFleet(plan(facts({ pulls: [pull({ reviewRecord: null })] })), probes, contributors);
		expect(item).toMatchObject({ action: "dispatch_review", pr: url });
		const { ranked, excluded } = item!.fleet!;
		return { names: ranked.map(({ host }) => host), excluded: excluded.map(({ host, why }) => `${host}: ${why}`) };
	};
	const missing = "too few reviewers can run: codex missing, agy missing";
	expect(place()).toEqual({ names: ["one", "backup", "single", "both"], excluded: [`missing: ${missing}`] });
	expect(place(new Set([url]))).toEqual({
		names: ["backup", "both"],
		excluded: [
			`missing: ${missing}`,
			`one: ${missing}`,
			"single: its models.json lists too few reviewers at M for a contributor's PR",
		],
	});
});

test("SSH hides a macOS login and Codex's Windows sandbox, so neither excludes a remote host", () => {
	const mac = { os: "macos" as const, reviewers: { ...agyless, claude: bad("logged-out") } };
	const windows = { os: "windows" as const, reviewers: { ...agyless, codex: bad("unsupported") } };
	expect(fleetOf([probed("mac", mac), probed("win", windows)], "", "M")).toMatchObject({
		names: ["mac", "win"],
		ranked: [{ entry: 0 }, { entry: 0 }],
	});
	expect(fleetOf([probed("local", mac)], "", "M").names).toEqual([]);
	expect(fleetOf([probed("local", windows)], "", "M").names).toEqual([]);
});

test("a host runs the first entry it can, naming those passed over, and ranks below one with room that runs a better entry", () => {
	const [opus, astra, neon] = models.WRITERS.S;
	spyOn(models, "questWriters").mockReturnValue({
		role: "code",
		arm: "A",
		cohort: "s-try",
		models: [astra!, opus!, neon!],
	});
	const spent = { codex: percent(0) };
	const { ranked, excluded } = fleetOf([
		probed("opus", { quota: spent }),
		probed("full", { ready: false, reason: "queue" }),
		// Its model has quota left, whatever the provider's total says.
		probed("model", { load: 35, quota: { codex: { ...percent(0), models: { [astra!.model]: percent(5) } } } }),
		probed("none", { quota: { ...spent, claude: percent(0), agy: percent(0) } }),
	]);
	expect(ranked.map(({ host, entry }) => [host, entry])).toEqual([
		["model", 0],
		["opus", 1],
		["full", 0],
	]);
	expect(ranked[1]!.routeCommand).toBe(
		`quest records route --size S --harness claude --model ${opus!.model} --effort ${opus!.effort} --role implementing --arm A --cohort s-try --passed codex/${astra!.model}/${astra!.effort}=limited`,
	);
	expect(excluded).toHaveLength(1);
	// Antigravity's quota ranks nothing until it runs out, which excludes the host with no other entry.
	spyOn(models, "questWriters").mockReturnValue({ role: "advice", arm: null, cohort: null, models: [neon!] });
	const left = (host: string, load: number, quota?: number) =>
		probed(host, { load, ...(quota !== undefined && { quota: { agy: percent(quota) } }) });
	const spread = fleetOf([left("unknown", 0), left("some", 1, 40), left("out", 0, 0), left("most", 20, 90)]);
	expect(spread.names).toEqual(["unknown", "some", "most"]);
	expect(spread.excluded).toEqual(["out: no entry can run: agy limited"]);
});

test("a quest's hosts exclude any other platform, and one nobody can tell", () => {
	const hosts = "\n## Hosts\n\n- linux - KVM\n- aarch64 - NEON\n- nix\n";
	const { names, excluded } = fleetOf(
		[
			probed("arm", { arch: "aarch64" }),
			probed("x64"),
			probed("mac", { os: "macos", arch: "aarch64" }),
			probed("bare", { arch: "aarch64", nix: false }),
			{ host: "down", probe: null, error: "refused" },
		],
		hosts,
	);
	expect(names).toEqual(["arm"]);
	expect(excluded).toEqual([
		"x64: is x86_64, not aarch64",
		"mac: runs macos, not linux",
		"bare: has no nix",
		"down: unknown whether it meets the quest's hosts: refused",
	]);
});

test("each action counts on its first host before the next is ranked, and only dispatches get a fleet", () => {
	const docs = tree({ "a.md": "", "b.md": "", "c.md": "", "d.md": "" });
	const probes = [probed("one", { headroom: 8 }), probed("two")];
	const pulls = [pull({ mergeable: "conflicting" }, 1), pull({ branch: "x/y" }, 2)];
	const found = rankFleet(plan(facts({ docs, pulls, claims: [] })), probes).map((action) =>
		described(nextAction, action),
	);
	expect(found.map(({ action, fleet }) => `${action} ${fleet?.ranked[0]?.host ?? "-"}`)).toEqual([
		"merge_candidate -",
		"dispatch_iterate one",
		"dispatch_start one",
		"dispatch_start two",
		"dispatch_start two",
		"dispatch_start two",
	]);
	expect(found[1]!.fleet!.ranked[0]).toMatchObject({
		entry: 0,
		routeCommand: expect.stringMatching(/ --size XS .* --role iterating$/),
	});
	// A review has no size to pick a model by.
	const [review] = rankFleet(plan(facts({ pulls: [pull({ reviewRecord: null })] })), probes);
	expect(review).toMatchObject({
		action: "dispatch_review",
		fleet: { ranked: [{ entry: null, routeCommand: null }, {}] },
	});
	expect(nextLine(found[1]!)).toEndWith("\thosts one, two");
	// The caller's probes are its own.
	expect(probes[0]!.probe!.pending).toBe(0);
});

test("a batch fills the first host's CPU slots or memory, whichever runs out first, then the next", () => {
	const docs = tree(Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`${name}.md`, ""])));
	const first = (probes: ProbedHost[]) => rankFleet(starts(docs), probes).map(({ fleet }) => fleet!.ranked[0]!.host);
	const cpu = (budget: number, running = 0, queued = 0) => ({
		budget,
		running: running / 4,
		runningCpu: running,
		queued: queued / 4,
		queuedCpu: queued,
		backlog: false,
		pressure: null,
	});
	// Each agent takes 4 CPUs and 4 GiB. The second host is idle and larger throughout.
	const large = probed("large");
	const placed = (count: number) => Array.from({ length: 5 }, (_, i) => (i < count ? "small" : "large"));
	expect(first([probed("small", { cpu: cpu(12) }), large])).toEqual(placed(3));
	expect(first([probed("small", { headroom: 8 }), large])).toEqual(placed(2));
	// Running, queued, and pending work already holds slots.
	expect(first([probed("small", { cpu: cpu(20, 4, 4), pending: 1 }), large])).toEqual(placed(2));
	// Pending agents alone can hold every slot before the first action, though the probe calls the host ready.
	expect(first([probed("small", { cpu: cpu(20), pending: 5 }), large])).toEqual(placed(0));
	// Once every host is full, the listed order holds again.
	expect(first([probed("small", { cpu: cpu(4) }), probed("large", { headroom: 4 })])).toEqual([
		"small",
		"large",
		"small",
		"small",
		"small",
	]);
});

test.each(["queue", "load"] as const)("a probe held by %s ranks behind a ready host despite spare slots", (reason) => {
	const cpu = {
		budget: 256,
		running: 29,
		runningCpu: 116,
		queued: 19,
		queuedCpu: 76,
		backlog: reason === "queue",
		pressure: reason === "load" ? { avg10: 12, avg60: 24 } : null,
	};
	const busy = probed("busy", { ready: false, reason, cpu });
	const { names, ranked } = fleetOf([busy, probed("ready")]);
	expect(names).toEqual(["ready", "busy"]);
	expect(ranked[1]).toMatchObject({ ready: false, load: 0.75 });
});

test("every host is probed at once, through a login shell first, and a failure is that host's alone", async () => {
	const snapshot = JSON.stringify(probed("x").probe);
	const calls: string[] = [];
	const found = await probeFleet(
		["local", "sh", "cmd", "down", "old", "hung", "noisy"],
		{},
		{
			local: async () => probed("local").probe!,
			remote: async (host, command) => {
				const login = command.startsWith("exec ");
				calls.push(`${host} ${login ? "login" : "plain"}`);
				if (host === "down") return { code: 255, stdout: "", stderr: "** warning\nssh: Connection refused\n" };
				if (host === "hung") return { code: null, stdout: "", stderr: "no answer within 30s" };
				if (host === "old") return { code: 0, stdout: "{}\n", stderr: "" };
				if (host === "cmd" && login) return { code: 1, stdout: "", stderr: "'exec' is not recognized" };
				return { code: 0, stdout: `${host === "noisy" ? "Welcome!\r\n" : ""}${snapshot}\r\n`, stderr: "" };
			},
		},
	);
	expect(found.map(({ host, error }) => [host, error])).toEqual([
		["local", null],
		["sh", null],
		["cmd", null],
		["down", "ssh: Connection refused"],
		["old", expect.stringContaining("upgrade quest there")],
		["hung", "no answer within 30s"],
		["noisy", null],
	]);
	expect(calls.sort()).toEqual(
		["cmd login", "cmd plain", "down login", "hung login", "noisy login", "old login", "sh login"].sort(),
	);
	expect(hostList("local, me@box")).toEqual(["local", "me@box"]);
	for (const list of ["", "local,", "-oProxyCommand=x", "a,a", "a b"]) expect(() => hostList(list)).toThrow();
});
