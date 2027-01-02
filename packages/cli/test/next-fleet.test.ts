// How `quest next` ranks hosts for each action.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Size } from "@kixel-ai/quest-core/doc";
import * as experiments from "@kixel-ai/quest-core/experiments";
import { parse, s } from "@kixel-ai/quest-protocol/schema";
import { hostProbeOutput } from "../src/ci/probe";
import { hostList } from "../src/commands/arguments";
import { type ProbedHost, probeFleet, rankFleet, rankWork } from "../src/pr/fleet";
import { type NextAction, nextAction } from "../src/pr/next/action";
import { nextLine } from "../src/pr/next/render";
import * as models from "../src/review/models";
import { described } from "./fixture";
import { AT, all, facts, type Given, plan, probed, pull, reader, recorded, starts, tree } from "./next-fixture";

afterEach(() => {
	mock.restore();
});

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
	// Older and newer hosts report the same PSI. Only the newer one measured the idle CPUs.
	const stalls = { avg10: 86, avg60: 69 };
	const cpu = probes[1]!.probe!.cpu;
	const older = probed("older", { ready: false, reason: "load", cpu: { ...cpu, pressure: stalls } });
	const pinned = probed("pinned", { cpu: { ...cpu, pressure: { ...stalls, idlePercent: 74 } } });
	expect(rank([older, pinned]).ranked.map(({ host, ready }) => [host, ready])).toEqual([
		["pinned", true],
		["older", false],
	]);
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
	const place = (access: "read" | "write") => {
		const given = facts({ pulls: [pull({ branch: "fix/a", reviewRecord: null })] });
		given.pulls[0]!.status!.author = { login: "author", access };
		const [item] = rankFleet(plan(given), probes);
		expect(item).toMatchObject({ action: "dispatch_review", pr: url });
		const { ranked, excluded } = item!.fleet!;
		return { names: ranked.map(({ host }) => host), excluded: excluded.map(({ host, why }) => `${host}: ${why}`) };
	};
	const missing = "codex missing, agy missing";
	expect(place("write")).toEqual({
		names: ["one", "backup", "single", "both"],
		excluded: [`missing: too few reviewers can run: ${missing}`],
	});
	expect(place("read")).toEqual({
		names: ["backup", "both"],
		excluded: [
			`missing: too few reviewers can run: ${missing}`,
			`one: too few reviewers can run for a contributor's PR: ${missing}`,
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
	const [opus, astra] = models.WRITERS.S;
	const [neon] = models.ADVICE.S;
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
	// Positive quota ranks ready hosts by remaining quota ahead of unknown quota; 0% excludes when no other entry runs.
	spyOn(models, "questWriters").mockReturnValue({ role: "advice", arm: null, cohort: null, models: [neon!] });
	const left = (host: string, load: number, quota?: number) =>
		probed(host, { load, ...(quota !== undefined && { quota: { agy: percent(quota) } }) });
	const spread = fleetOf([left("unknown", 0), left("some", 1, 40), left("out", 0, 0), left("most", 20, 90)]);
	expect(spread.names).toEqual(["most", "some", "unknown"]);
	expect(spread.excluded).toEqual(["out: no entry can run: agy limited"]);
});

test("quota headroom ranks ready hosts by headroomPerDay, falls back on mixed snapshots, and keeps shared accounts in listed order", () => {
	const [opus, astra] = models.WRITERS.S;
	const [neon] = models.ADVICE.S;
	spyOn(models, "questWriters").mockReturnValue({ role: "advice", arm: null, cohort: null, models: [neon!] });
	const reading = (
		remainingPercent: number,
		extra: { headroomPerDay?: number; account?: string; updatedAt?: string } = {},
	) => ({
		agy: {
			remainingPercent,
			...(extra.headroomPerDay !== undefined && { headroomPerDay: extra.headroomPerDay }),
			...(extra.account !== undefined && { account: extra.account }),
			updatedAt: extra.updatedAt ?? AT,
		},
	});

	// Higher headroomPerDay wins even with lower raw remainingPercent (earlier weekly reset), ahead of unknown.
	const expiring = probed("expiring", { quota: reading(44, { headroomPerDay: 39.1, account: "acct-c" }) });
	const full = probed("full", { quota: reading(77, { headroomPerDay: 23.7, account: "acct-b" }) });
	const low = probed("low", { quota: reading(30, { headroomPerDay: 9.2, account: "acct-a" }) });
	const unknown = probed("unknown");
	expect(fleetOf([unknown, low, full, expiring]).names).toEqual(["expiring", "full", "low", "unknown"]);

	// Model-specific headroomPerDay overrides the provider total.
	const byModel = fleetOf([
		probed("provider-high", {
			quota: {
				agy: {
					...reading(90, { headroomPerDay: 45 }).agy,
					models: { [neon!.model]: { remainingPercent: 20, headroomPerDay: 6 } },
				},
			},
		}),
		probed("model-high", {
			quota: {
				agy: {
					...reading(20, { headroomPerDay: 6 }).agy,
					models: { [neon!.model]: { remainingPercent: 80, headroomPerDay: 26 } },
				},
			},
		}),
	]);
	expect(byModel.names).toEqual(["model-high", "provider-high"]);

	// Rolling upgrade: if any quota-reporting host in the tier omits headroomPerDay, fall back to remainingPercent
	// instead of comparing %/day against raw %.
	const mixed = fleetOf([
		probed("upgraded-high", { quota: reading(77, { headroomPerDay: 23.7 }) }),
		probed("legacy-low", { quota: reading(30) }),
		probed("unknown"),
	]);
	expect(mixed.names).toEqual(["upgraded-high", "legacy-low", "unknown"]);

	// Hosts sharing an account take their freshest snapshot so refresh skew never flips --hosts order (cloud before home).
	const t1 = "2026-12-20T00:01:00.000Z";
	const t4 = "2026-12-20T00:04:00.000Z";
	const shared = fleetOf([
		probed("cloud-a", { quota: reading(30, { headroomPerDay: 9.2, account: "acct-a", updatedAt: t4 }) }),
		probed("cloud-b", { quota: reading(76.8, { headroomPerDay: 23.62, account: "acct-b", updatedAt: t4 }) }),
		probed("home-a", { quota: reading(30.4, { headroomPerDay: 9.4, account: "acct-a", updatedAt: t1 }) }),
		probed("home-b", { quota: reading(77.0, { headroomPerDay: 23.72, account: "acct-b", updatedAt: t1 }) }),
	]);
	expect(shared.names).toEqual(["cloud-b", "home-b", "cloud-a", "home-a"]);

	// If a fresher sibling already reports 0%, both hosts must pass over that entry.
	const siblingOut = fleetOf([
		probed("cloud-a", { quota: reading(0, { headroomPerDay: 0, account: "acct-a", updatedAt: t4 }) }),
		probed("home-a", { quota: reading(1, { headroomPerDay: 0.3, account: "acct-a", updatedAt: t1 }) }),
		probed("unknown"),
		probed("cloud-b", { quota: reading(60, { headroomPerDay: 18, account: "acct-b", updatedAt: t4 }) }),
	]);
	expect(siblingOut.names).toEqual(["cloud-b", "unknown"]);
	expect(siblingOut.excluded).toEqual([
		"cloud-a: no entry can run: agy limited",
		"home-a: no entry can run: agy limited",
	]);

	// A fresher sibling's provider total does not override another sibling's model-specific reading.
	const modelBeatsFallback = fleetOf([
		probed("cloud-a", { quota: reading(80, { headroomPerDay: 40, account: "acct-a", updatedAt: t4 }) }),
		probed("home-a", {
			quota: {
				agy: {
					...reading(80, { headroomPerDay: 40, account: "acct-a", updatedAt: t1 }).agy,
					models: { [neon!.model]: { remainingPercent: 3, headroomPerDay: 1 } },
				},
			},
		}),
		probed("cloud-b", { quota: reading(60, { headroomPerDay: 18, account: "acct-b", updatedAt: t4 }) }),
	]);
	expect(modelBeatsFallback.names).toEqual(["cloud-b", "cloud-a", "home-a"]);

	// A stale positive model reading cannot revive a more recently exhausted account.
	for (const updatedAt of [t1, t4]) {
		const total = probed("total", { quota: reading(0, { account: "acct-a", updatedAt: t4 }) });
		const specific = probed("specific", {
			quota: {
				agy: {
					...reading(80, { account: "acct-a", updatedAt }).agy,
					models: { [neon!.model]: { remainingPercent: 30 } },
				},
			},
		});
		for (const pair of [
			[total, specific],
			[specific, total],
		])
			expect(fleetOf(pair).names).toEqual([]);
	}

	// Compute readiness and better model entry still outrank quota headroom.
	spyOn(models, "questWriters").mockReturnValue({
		role: "code",
		arm: "A",
		cohort: "s-try",
		models: [astra!, opus!, neon!],
	});
	const priority = fleetOf([
		probed("busy-high", { ready: false, reason: "queue", quota: reading(99, { headroomPerDay: 90 }) }),
		probed("fallback-high", {
			quota: { codex: percent(0), claude: percent(0), ...reading(99, { headroomPerDay: 90 }) },
		}),
		// Shared-gateway harness with no codex quota preserves --hosts order regardless of agy readings.
		probed("first-primary", { quota: reading(10, { headroomPerDay: 3 }) }),
		probed("second-primary", { quota: reading(90, { headroomPerDay: 45 }) }),
	]);
	expect(priority.names).toEqual(["first-primary", "second-primary", "fallback-high", "busy-high"]);

	// `admit --rank` shares the same quota ranking and stays safe on null or malformed caller-supplied quota fields.
	const ranked = rankWork(
		JSON.stringify({
			hosts: [
				probed("null-harness", { quota: { agy: null } as never }),
				probed("null-model", {
					quota: { agy: { remainingPercent: 50, models: { [neon!.model]: null } } } as never,
				}),
				probed("bad-quota", { quota: { agy: { remainingPercent: "oops", headroomPerDay: -1 } } as never }),
				probed("low-rate", { quota: reading(80, { headroomPerDay: 11.4, account: "acct-a" }) }),
				probed("high-rate", { quota: reading(45, { headroomPerDay: 38.0, account: "acct-b" }) }),
			],
			work: { action: "dispatch_start", size: "S", models: [neon!] },
		}),
	);
	expect(ranked.ranked.map(({ host }) => host)).toEqual([
		"high-rate",
		"low-rate",
		"null-harness",
		"null-model",
		"bad-quota",
	]);

	// Seeded property check: ranking is a permutation, respects ready > tier > rate, and keeps same-account order.
	spyOn(models, "questWriters").mockReturnValue({ role: "advice", arm: null, cohort: null, models: [neon!] });
	let state = 20261230;
	const nextRand = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
	for (let seed = 0; seed < 80; seed++) {
		const accounts = ["acct-a", "acct-b", "acct-c"] as const;
		const truth = new Map(
			accounts.map((acct) => [
				acct,
				{
					percent: Math.round((1 + nextRand() * 99) * 100) / 100,
					rate: Math.round((1 + nextRand() * 80) * 100) / 100,
				},
			]),
		);
		const candidates: ProbedHost[] = [];
		const memberOrder = new Map<string, string[]>();
		const hostAccount = new Map<string, string>();
		const freshest = new Map<string, { at: number; percent: number; rate: number }>();
		for (let i = 0; i < 8; i++) {
			const host = `h${i}`;
			const kind = Math.floor(nextRand() * 5);
			if (kind === 0) {
				candidates.push(probed(host));
				continue;
			}
			const acct = accounts[kind % accounts.length]!;
			const list = memberOrder.get(acct) ?? [];
			list.push(host);
			memberOrder.set(acct, list);
			hostAccount.set(host, acct);
			const base = truth.get(acct)!;
			// Perturb timestamps and readings slightly across siblings sharing an account.
			const minute = Math.floor(nextRand() * 5);
			const updatedAt = `2026-12-20T00:0${minute}:00.000Z`;
			const jitter = (nextRand() - 0.5) * 0.4;
			const pct = Math.max(0.5, base.percent + jitter);
			const rate = Math.max(0.1, base.rate + jitter);
			const at = Date.parse(updatedAt);
			const prev = freshest.get(acct);
			if (
				prev === undefined ||
				at > prev.at ||
				(at === prev.at && (pct < prev.percent || (pct === prev.percent && rate < prev.rate)))
			) {
				freshest.set(acct, { at, percent: pct, rate });
			}
			candidates.push(
				probed(host, {
					ready: nextRand() > 0.2,
					quota: reading(pct, { headroomPerDay: rate, account: acct, updatedAt }),
				}),
			);
		}
		const { ranked: placed } = fleetOf(candidates);
		expect(placed.map(({ host }) => host).sort()).toEqual(candidates.map(({ host }) => host).sort());
		// Every ready host comes before every busy host; within each tier, known positive accounts descend by rate
		// ahead of unknown hosts, and siblings sharing an account keep --hosts order.
		const readyNames = placed.filter(({ ready }) => ready).map(({ host }) => host);
		const busyNames = placed.filter(({ ready }) => !ready).map(({ host }) => host);
		expect(placed.map(({ host }) => host)).toEqual([...readyNames, ...busyNames]);
		for (const slice of [readyNames, busyNames]) {
			const inSlice = new Set(slice);
			for (const members of memberOrder.values()) {
				expect(slice.filter((host) => members.includes(host))).toEqual(members.filter((host) => inSlice.has(host)));
			}
			const tiers = slice.map((host) => (hostAccount.has(host) ? 0 : 1));
			expect(tiers).toEqual([...tiers].sort((a, b) => a - b));
			const rates = slice.flatMap((host) => {
				const acct = hostAccount.get(host);
				return acct === undefined ? [] : [freshest.get(acct)!.rate];
			});
			expect(rates).toEqual([...rates].sort((a, b) => b - a));
		}
	}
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
	// A review without a quest or recorded size dispatches at the default level.
	const [review] = rankFleet(plan(facts({ pulls: [pull({ branch: "x/y", reviewRecord: null })] })), probes);
	expect(review).toMatchObject({
		action: "dispatch_review",
		size: "M",
		fleet: { ranked: [{ entry: 0, routeCommand: expect.stringMatching(/ --size M .* --role reviewing$/) }, {}] },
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

test("a review dispatch uses the recorded size for both host seats and the delegate's route, passing skipped entries in order", () => {
	const pulls = [pull({ branch: "fix/a", reviewRecord: null, body: "## Models\n\n- Size: XS" })];
	const [review] = plan(facts({ pulls }));
	const probes = [probed("one", { reviewers: { ...all, claude: bad("missing") }, quota: { codex: percent(0) } })];
	const [ranked] = rankFleet([review!], probes);
	expect(ranked).toMatchObject({ action: "dispatch_review", size: "XS", arm: null, cohort: null });
	const [first, second, third] = models.REVIEWS.XS.models;
	const passed = (model: models.Model) => `${model.harness}/${model.model}/${model.effort}`;
	const route = (entry: models.Model) =>
		`quest records route --size XS --harness ${entry.harness} --model ${entry.model} --effort ${entry.effort} --role reviewing`;
	expect(ranked!.fleet!.ranked[0]).toMatchObject({
		entry: 2,
		routeCommand: `${route(third!)} --passed ${passed(first!)}=missing --passed ${passed(second!)}=limited`,
	});
	expect(rankWork(JSON.stringify({ hosts: probes, work: review }))).toEqual(ranked!.fleet!);
	expect(
		rankFleet([{ ...review!, twoSeats: { why: "for a test", contributor: false } }], probes)[0]!.fleet!.ranked,
	).toEqual([]);
});

test("a base that guards every review places its PRs and new quests only where two reviewers can run", () => {
	const guard = 'the base\'s quest.toml sets [repo] review = "guarded"';
	const one = probed("one", { reviewers: { ...all, codex: bad("missing"), agy: bad("missing") } });
	const placed = (own: string | null, upstream: string | null) => {
		const body = "## Models\n\n- Size: XS";
		const given = facts({
			docs: tree({ "a.md": "" }, "XS"),
			claims: [],
			pulls: [{ ...pull({ reviewRecord: null, body }), reviewGuard: own }],
			reviewGuard: upstream,
		});
		given.pulls[0]!.status!.author = { login: "writer", access: "write" };
		return Object.fromEntries(
			rankFleet(plan(given), [one, probed("both")]).map(({ action, fleet }) => [
				action,
				[fleet!.ranked.map(({ host }) => host), fleet!.excluded.map(({ why }) => why)],
			]),
		);
	};
	const open = [["one", "both"], []];
	const guarded = [["both"], [`too few reviewers can run since ${guard}: codex missing, agy missing`]];
	expect(placed(null, null)).toEqual({ dispatch_review: open, dispatch_start: open });
	// Each PR follows its own base, and a quest with no PR yet the default branch.
	expect(placed(guard, null)).toEqual({ dispatch_review: guarded, dispatch_start: open });
	expect(placed(null, guard)).toEqual({ dispatch_review: open, dispatch_start: guarded });
});

test("the freshest account quota decides writer fallbacks and reviewer seats independently of host order", () => {
	const [primary, fallback] = models.WRITERS.S;
	const [reviewer] = models.ADVICE.S;
	spyOn(models, "questWriters").mockReturnValue({
		role: "code",
		arm: null,
		cohort: null,
		models: [primary!, fallback!],
	});
	const ladder = { S: { seats: 1, models: [reviewer!] } };
	for (const writer of [0, 75])
		for (const review of [0, 75])
			for (const reverse of [false, true]) {
				const member = (host: string, current: boolean) => {
					const shared = (pct: number) => ({
						remainingPercent: current ? pct : 75 - pct,
						updatedAt: current ? "2026-12-21T00:00:00Z" : AT,
						account: "shared",
					});
					return probed(host, {
						reviews: ladder,
						quota: {
							[primary!.harness]: shared(writer),
							[fallback!.harness]: percent(90),
							[reviewer!.harness]: shared(review),
						},
					});
				};
				const group = [member("old", false), member("new", true)];
				if (reverse) group.reverse();
				const { ranked, excluded } = fleetOf([...group, probed("unknown")]);
				// A review-only host can report a fresher account balance than the build host.
				const pools = { hosts: ["old"], reviewHosts: ["new"] };
				const [build] = rankFleet(starts(tree({ "c.md": "" }, "S")), group, pools);
				expect(build!.fleet!.ranked.map(({ host, entry }) => [host, entry])).toEqual(
					review ? [["old", writer ? 0 : 1]] : [],
				);
				const siblings = group.map(({ host }) => [host, writer ? 0 : 1]);
				const unknown = ["unknown", 0];
				expect(ranked.map(({ host, entry }) => [host, entry])).toEqual(
					!review ? [unknown] : writer ? [...siblings, unknown] : [unknown, ...siblings],
				);
				expect(excluded).toEqual(
					review ? [] : group.map(({ host }) => `${host}: too few reviewers can run: ${reviewer!.harness} limited`),
				);
				for (const entry of ranked.filter(({ entry }) => entry === 1)) expect(entry.routeCommand).toContain("limited");
			}
});

const X86 = "\n## Hosts\n\n- x86_64\n";
const arm = (host: string, given: Parameters<typeof probed>[1] = {}) => probed(host, { arch: "aarch64", ...given });

/** An iterate, a review, and a start, each of a quest that only x86_64 can build. */
const pinned = () => {
	const docs = tree({ "a.md": X86, "b.md": X86, "c.md": X86 });
	const pulls = [
		pull({ mergeable: "conflicting" }, 1),
		pull({ reviewRecord: null, branch: "quest/m0/b", body: "## Models\n\n- Size: M" }, 2),
	];
	const claims = ["a", "b"].map((name, i) => ({
		branch: `quest/m0/${name}`,
		url: `https://github.com/o/r/pull/${i + 1}`,
	}));
	return plan(facts({ docs, pulls, claims }));
};
/** Each dispatch's ranked hosts, a read-only one in parentheses. */
const spread = (...given: Parameters<typeof rankFleet>) =>
	Object.fromEntries(
		rankFleet(...given).map((item) => [
			(item as NextAction).action,
			item.fleet?.ranked.map(({ host, readOnly }) => (readOnly ? `(${host})` : host)),
		]),
	);

test("review hosts take reviews off the quest's platform, read-only, and never a build", () => {
	const probes = [probed("x64"), arm("arm"), { host: "down", probe: null, error: "refused" } as const];
	const actions = pinned();
	expect(spread(actions, probes, { hosts: ["x64"], reviewHosts: ["arm", "x64", "down"] })).toEqual({
		dispatch_iterate: ["x64"],
		dispatch_review: ["(arm)", "x64", "(down)"],
		dispatch_start: ["x64"],
	});
	// Being listed in --hosts as well does not make a host fit to build.
	expect(spread(actions, probes, { hosts: ["arm", "down", "x64"], reviewHosts: ["down", "arm"] })).toEqual({
		dispatch_iterate: ["x64"],
		dispatch_review: ["(arm)", "(down)"],
		dispatch_start: ["x64"],
	});
	// Omitted, a review keeps to the quest's hosts.
	expect(spread(actions, probes)).toEqual({
		dispatch_iterate: ["x64"],
		dispatch_review: ["x64"],
		dispatch_start: ["x64"],
	});
	// Without --hosts, nothing says where a build may go.
	const alone = rankFleet(actions, probes, { hosts: [], reviewHosts: ["x64"] });
	expect(alone.map(({ fleet }) => fleet?.ranked.map(({ readOnly }) => readOnly))).toEqual([
		undefined,
		[true],
		undefined,
	]);
	expect(nextLine(alone[1]!)).toEndWith("\thosts x64 (read-only)");
	for (const item of alone) described(nextAction, item);
});

test("review hosts still need reviewers, and a contributor's PR is read-only even where builds run", () => {
	const review = pinned().filter(({ action }) => action === "dispatch_review");
	const out = { codex: percent(0), agy: percent(0) };
	const one = { M: { ...models.REVIEWS.M, seats: 1 } };
	const probes = [
		arm("broken", { reviewers: { ...all, codex: bad("unsupported") } }),
		arm("missing", { reviewers: { ...agyless, codex: bad("missing") } }),
		arm("spent", { quota: out }),
		arm("one", { quota: out, reviews: one }),
		probed("x64"),
	];
	const pools = { hosts: ["x64"], reviewHosts: probes.map(({ host }) => host) };
	expect(spread(review, probes, pools)).toEqual({ dispatch_review: ["(one)", "x64"] });
	expect(
		spread([{ ...review[0]!, twoSeats: { why: "for a contributor's PR", contributor: true } }], probes, pools),
	).toEqual({
		dispatch_review: ["(x64)"],
	});
});

test("a base that guards every review needs two reviewers on review hosts, and its writers' PRs stay open to builders", () => {
	const guard = 'the base\'s quest.toml sets [repo] review = "guarded"';
	const spent = { codex: percent(0), agy: percent(0) };
	const probes = [
		arm("one", { reviewers: { ...all, codex: bad("missing"), agy: bad("missing") } }),
		arm("spent", { quota: spent }),
		arm("arm"),
		probed("x64"),
	];
	const pools = { hosts: ["x64"], reviewHosts: probes.map(({ host }) => host) };
	const placed = (reviewGuard: string | null, author: "write" | "read") => {
		const docs = tree({ "a.md": X86 }, "XS");
		const body = "## Models\n\n- Size: XS";
		const given = facts({ docs, pulls: [{ ...pull({ reviewRecord: null, body }), reviewGuard }] });
		given.pulls[0]!.status!.author = { login: "someone", access: author };
		const review = plan(given).filter(({ action }) => action === "dispatch_review");
		const [item] = rankFleet(review, probes, pools);
		const { ranked, excluded } = item!.fleet!;
		return [ranked.map(({ host, readOnly }) => (readOnly ? `(${host})` : host)).sort(), excluded];
	};
	const short = (why: string) => [
		{ host: "one", why: `too few reviewers can run ${why}: codex missing, agy missing` },
		{ host: "spent", why: `too few reviewers can run ${why}: codex limited, agy limited` },
	];
	expect(placed(null, "write")).toEqual([["(arm)", "(one)", "(spent)", "x64"], []]);
	// Two seats are about risk, and only a contributor's code is unsafe to check out.
	expect(placed(guard, "write")).toEqual([["(arm)", "x64"], short(`since ${guard}`)]);
	expect(placed(guard, "read")).toEqual([["(arm)", "(x64)"], short("for a contributor's PR")]);
});

const settled = "## Waiting\n\n- [x] Maintainer: which?\n  - One (Recommended) - why\n  - Two - why not\n";
test.each([
	["cleared_wait", { body: settled, waits: [] }],
	["decisions_pending", { decisions: "pending" }],
	["missing_review", { reviewRecord: null, recorded: recorded(["low"]) }],
] as const)("a %s review that quest review alone cannot settle stays with the hosts that build", (code, given) => {
	const docs = tree({ "a.md": X86 });
	const [item] = plan(facts({ docs, pulls: [pull(given as Given)] }));
	expect(item).toMatchObject({ action: "dispatch_review", reasons: [{ code }], needsEdits: true });
	const probes = [probed("x64"), arm("arm")];
	expect(spread([item!], probes, { hosts: ["x64"], reviewHosts: ["arm"] })).toEqual({
		dispatch_review: ["x64"],
	});
	expect(() => rankWork(JSON.stringify({ hosts: probes, work: item, readOnlyReview: true }))).toThrow("readOnlyReview");
});

test("a review needs no edits once its findings are settled, nor on a contributor's PR", () => {
	const needsEdits = (given: Given) => {
		const [item] = plan(facts({ pulls: [pull({ reviewRecord: null, ...given })] }));
		return item!.action === "dispatch_review" && item!.needsEdits;
	};
	expect(needsEdits({ recorded: recorded(["low"]) })).toBe(true);
	expect(needsEdits({ recorded: recorded([]) })).toBe(false);
	expect(needsEdits({})).toBe(false);
	expect(plan(facts({ pulls: [pull({ ...reader, recorded: recorded(["low"]) })] }))[0]).toMatchObject({
		action: "dispatch_review",
		needsEdits: false,
	});
});

test("admit --rank skips the quest's hosts only for a review the caller calls read-only", () => {
	const probes = [probed("x64"), arm("arm")];
	const hosts = (work: NextAction, change: object = {}) =>
		rankWork(JSON.stringify({ hosts: probes, work, ...change })).ranked.map(({ host, readOnly }) => [host, readOnly]);
	for (const work of pinned()) {
		expect(hosts(work)).toEqual([["x64", undefined]]);
		expect(hosts(work, { readOnlyReview: false })).toEqual([["x64", undefined]]);
		if (work.action !== "dispatch_review")
			expect(() => hosts(work, { readOnlyReview: true })).toThrow("dispatch_review");
		else
			expect(hosts(work, { readOnlyReview: true })).toEqual([
				["x64", true],
				["arm", true],
			]);
	}
});

test("a host in both pools has one capacity, so a review there displaces the next build", () => {
	const work = pinned();
	const [review, start] = (["dispatch_review", "dispatch_start"] as const).map(
		(action) => work.find((item) => item.action === action)!,
	);
	const probes = [probed("both", { headroom: 4 }), probed("spare")];
	const pools = { hosts: ["both", "spare"], reviewHosts: ["both"] };
	expect(spread([review!, start!], probes, pools)).toEqual({
		dispatch_review: ["both"],
		dispatch_start: ["spare", "both"],
	});
	expect(spread([start!], probes, pools)).toEqual({ dispatch_start: ["both", "spare"] });
});

test("dispatch_iterate checks host reviewers at the PR's non-lowering reviewSize, not M or its iterate size", () => {
	const one = probed("one", { reviewers: { ...agyless, codex: bad("missing") } });
	const two = probed("two");
	const [opus] = models.REVIEWS.M.models;
	// Can review M (two seats), but lists only one reviewer at L and XL.
	const mOnly = probed("m-only", {
		reviews: { ...models.REVIEWS, L: { seats: 2, models: [opus!] }, XL: { seats: 2, models: [opus!] } },
	});
	const failing3 = {
		checks: {
			failing: ["Build", "Test", "Lint"].map((name) => ({ name, required: true, result: "failure", url: null })),
		},
	};
	const planOne = (given: Given, quest?: Size) => {
		const docs = quest ? tree({ "a.md": "" }, quest) : tree({});
		const [item] = plan(facts({ docs, pulls: [pull(given)] }));
		if (item?.action !== "dispatch_iterate") throw new Error(`expected dispatch_iterate, got ${item?.action}`);
		return item;
	};

	// XS and S PRs admit a 1-reviewer host even when iterateSize() is M for rework.
	for (const questSize of ["XS", "S"] as const) {
		const small = planOne({ mergeable: "conflicting" }, questSize);
		const rework = planOne(failing3, questSize);
		expect([small.size, small.reviewSize]).toEqual(["XS", questSize]);
		expect([rework.size, rework.reviewSize]).toEqual(["M", questSize]);
		for (const item of [small, rework]) {
			const [ranked] = rankFleet([item], [one, two]);
			expect(ranked!.fleet!.ranked.map(({ host }) => host)).toEqual(["one", "two"]);
		}
	}
	// Non-quest PR with recorded Size: S also admits a 1-reviewer host.
	const recordedS = planOne({ branch: "fix/typo", body: "## Models\n\n- Size: S", mergeable: "conflicting" });
	expect([recordedS.size, recordedS.reviewSize]).toEqual(["XS", "S"]);
	expect(rankFleet([recordedS], [one])[0]!.fleet!.ranked.map(({ host }) => host)).toEqual(["one"]);

	// M, L, and XL PRs (and non-quest PRs with no size) still require two reviewers even for an XS iterate.
	for (const [label, item, expected] of [
		["M", planOne({ mergeable: "conflicting" }, "M"), "M"],
		["L", planOne({ mergeable: "conflicting" }, "L"), "L"],
		["XL", planOne({ mergeable: "conflicting" }, "XL"), "XL"],
		["default", planOne({ branch: "fix/typo", mergeable: "conflicting" }), "M"],
	] as const) {
		expect([label, item.size, item.reviewSize]).toEqual([label, "XS", expected]);
		const [ranked] = rankFleet([item], [one, two]);
		expect(
			ranked!.fleet!.ranked.map(({ host }) => host),
			label,
		).toEqual(["two"]);
		expect(ranked!.fleet!.excluded, label).toEqual([
			{ host: "one", why: "too few reviewers can run: codex missing, agy missing" },
		]);
	}

	// L and XL PRs with an XS iterate check host reviewers at L/XL, not M.
	const mIterate = planOne({ mergeable: "conflicting" }, "M");
	expect(rankFleet([mIterate], [mOnly])[0]!.fleet!.ranked.map(({ host }) => host)).toEqual(["m-only"]);
	for (const level of ["L", "XL"] as const) {
		const big = planOne({ mergeable: "conflicting" }, level);
		const [ranked] = rankFleet([big], [mOnly, two]);
		expect(
			ranked!.fleet!.ranked.map(({ host }) => host),
			level,
		).toEqual(["two"]);
		expect(ranked!.fleet!.excluded, level).toEqual([
			{ host: "m-only", why: `its models.json lists too few reviewers at ${level}` },
		]);
	}

	// Non-lowering floor applies to both dispatch_review and dispatch_iterate:
	// stale Size: S cannot lower an [M] quest, posted level M cannot lower an [S] quest,
	// and posted level S cannot lower the default M on a non-quest PR without ## Models.
	const priorS = recorded([]);
	priorS.progress.attempts = priorS.progress.attempts.map((attempt) => ({ ...attempt, level: "S" }));
	const floorCases: [string, Given, Size | undefined][] = [
		["stale Size: S on [M] quest", { body: "## Models\n\n- Size: S" }, "M"],
		["posted M on [S] quest", { body: "## Models\n\n- Size: S", recorded: recorded([]) }, "S"],
		["posted S without quest or ## Models", { branch: "fix/a", recorded: priorS }, undefined],
	];
	for (const [label, given, quest] of floorCases) {
		const docs = quest ? tree({ "a.md": "" }, quest) : tree({});
		const [iter] = rankFleet(plan(facts({ docs, pulls: [pull({ ...given, mergeable: "conflicting" })] })), [one, two]);
		expect(iter, label).toMatchObject({ action: "dispatch_iterate", size: "XS", reviewSize: "M" });
		expect(
			iter!.fleet!.ranked.map(({ host }) => host),
			label,
		).toEqual(["two"]);
		const [rev] = rankFleet(plan(facts({ docs, pulls: [pull({ ...given, reviewRecord: null })] })), [one, two]);
		expect(rev, label).toMatchObject({ action: "dispatch_review", size: "M" });
		expect(
			rev!.fleet!.ranked.map(({ host }) => host),
			label,
		).toEqual(["two"]);
	}

	// `admit --rank` honors reviewSize on dispatch_iterate and defaults to M when omitted.
	const base = { action: "dispatch_iterate", size: "XS", models: models.WRITERS.XS };
	expect(
		rankWork(JSON.stringify({ hosts: [one], work: { ...base, reviewSize: "S" } })).ranked.map(({ host }) => host),
	).toEqual(["one"]);
	expect(rankWork(JSON.stringify({ hosts: [one], work: base })).ranked).toEqual([]);
	expect(rankWork(JSON.stringify({ hosts: [mOnly], work: base })).ranked.map(({ host }) => host)).toEqual(["m-only"]);
	expect(rankWork(JSON.stringify({ hosts: [mOnly], work: { ...base, reviewSize: "L" } })).excluded).toEqual([
		{ host: "m-only", why: "its models.json lists too few reviewers at L" },
	]);
	expect(() => rankWork(JSON.stringify({ hosts: [one], work: { ...base, reviewSize: "XXL" } }))).toThrow("reviewSize");

	// A protected path, CODEOWNERS, or unlisted files requires two reviewers on S PRs too.
	const guardedCases: [string, Given][] = [
		["workflow", { files: [".github/workflows/ci.yml"] }],
		["CODEOWNERS", { files: ["CODEOWNERS"] }],
		["renamed out of CODEOWNERS", { files: ["docs/owners.md"], unswept: [".github/CODEOWNERS"] }],
		["unlisted files", { unswept: null }],
	];
	for (const [label, extra] of guardedCases) {
		const [iter] = rankFleet(plan(facts({ pulls: [pull({ ...extra, mergeable: "conflicting" })] })), [one, two]);
		expect(iter, label).toMatchObject({
			action: "dispatch_iterate",
			reviewSize: "S",
			twoSeats: { contributor: false },
		});
		expect(
			iter!.fleet!.ranked.map(({ host }) => host),
			label,
		).toEqual(["two"]);
		const [rev] = rankFleet(plan(facts({ pulls: [pull({ ...extra, reviewRecord: null })] })), [one, two]);
		expect(rev, label).toMatchObject({ action: "dispatch_review", size: "S", twoSeats: { contributor: false } });
		expect(
			rev!.fleet!.ranked.map(({ host }) => host),
			label,
		).toEqual(["two"]);
	}

	// A PR targeting a non-default base resolves its quest size against that base, not the default branch.
	const onRelease = { ...pull({ mergeable: "conflicting" }), baseQuestSize: "M" as const };
	const [releaseIter] = rankFleet(plan(facts({ docs: tree({ "a.md": "" }, "S"), pulls: [onRelease] })), [one, two]);
	expect(releaseIter).toMatchObject({ action: "dispatch_iterate", size: "XS", reviewSize: "M" });
	expect(releaseIter!.fleet!.ranked.map(({ host }) => host)).toEqual(["two"]);
	// Absent on the target base falls back to DEFAULT_SIZE (M), never the default branch's S quest.
	const absentOnRelease = { ...pull({ mergeable: "conflicting" }), baseQuestSize: null };
	const [absentIter] = rankFleet(plan(facts({ docs: tree({ "a.md": "" }, "S"), pulls: [absentOnRelease] })), [
		one,
		two,
	]);
	expect(absentIter).toMatchObject({ action: "dispatch_iterate", size: "XS", reviewSize: "M" });
	expect(absentIter!.fleet!.ranked.map(({ host }) => host)).toEqual(["two"]);
});

test("a Mac offering only Codex and Claude never receives the coordinator's Antigravity lead", () => {
	const [start] = starts(tree({ "a.md": "" }, "S"));
	const codex = { harness: "codex", model: "gpt-6.3-astra", effort: "high" } as const;
	const claude = { harness: "claude", model: "claude-opus-5-6", effort: "high" } as const;
	const work = { ...start!, models: [{ harness: "agy", model: "gemini-4-neon", effort: "high" }] };
	const mac = probed("mac", { os: "macos", writers: { S: [codex, claude] }, drawsWriter: false });
	const { ranked } = rankWork(JSON.stringify({ hosts: [mac], work }));
	expect(ranked[0]?.routeCommand).toBe(
		"quest records route --size S --harness codex --model gpt-6.3-astra --effort high --role implementing",
	);
	expect(ranked[0]).toMatchObject({ entry: 0, model: codex });
});

test("old snapshots keep coordinator routes and pre-upgrade readers ignore new probe fields", () => {
	const [start] = starts(tree({ "a.md": "" }));
	const old = probed("old");
	const remote = { harness: "codex", model: "remote", effort: "high" } as const;
	const snapshot = described(hostProbeOutput, {
		...old.probe!,
		writers: { S: [remote] },
		writerStarts: {},
		advice: models.ADVICE,
		drawsWriter: false,
	});
	// Older coordinators read just the fields they know, without rejecting unknown fields.
	const { writers, writerStarts, advice, drawsWriter, ...legacy } = hostProbeOutput.shape;
	const read = parse(s.object(legacy), JSON.parse(JSON.stringify(snapshot)), "legacy probe", { strict: false });
	expect(read).toEqual(old.probe!);
	const hosts = [
		old,
		{ host: "new", probe: snapshot, error: null },
		{ host: "down", probe: null, error: "down" },
	] as const;
	const [item] = rankFleet([start!], hosts);
	const { routeCommand, ...model } = start!.models[0]!;
	expect(item!.models).toEqual(start!.models);
	expect(item!.fleet!.ranked).toMatchObject([
		{ host: "old", model, entry: 0, routeCommand },
		{ host: "new", model: remote, entry: 0 },
		{ host: "down", model, entry: 0, routeCommand },
	]);
	expect(rankWork(JSON.stringify({ hosts, work: start }))).toEqual(item!.fleet!);
});

test("rank validates remote commands and split weights before placement", () => {
	const [work] = starts(tree({ "a.md": "" }));
	const entry = { harness: "codex", model: "bad name", effort: "high" };
	for (const invalid of [
		{ writers: { S: [entry] } },
		{ advice: { S: [entry] } },
		{ reviews: { S: { seats: 1, models: [entry] } } },
		{ writerStarts: { S: [{ ...entry, model: "ok", percent: 99 }] } },
		{ drawsWriter: "false" },
	]) {
		const probe = { ...probed("remote").probe, ...invalid };
		expect(() => rankWork(JSON.stringify({ hosts: [{ host: "remote", probe }], work }))).toThrow("probe");
	}
});

test("rank hashes the quest on each host's split and skips only entries in that order", () => {
	const first = { harness: "codex", model: "split", effort: "high" } as const;
	const second = { harness: "claude", model: "other", effort: "medium" } as const;
	const remote = {
		writers: { S: [second, first] },
		writerStarts: {
			S: [
				{ ...first, percent: 50 },
				{ ...second, percent: 50 },
			],
		},
	};
	const hosts = [probed("limited", { ...remote, quota: { codex: percent(0) } }), probed("free", remote)];
	const rank = (quest: string) =>
		rankWork(
			JSON.stringify({
				hosts,
				work: { action: "dispatch_start", size: "S", quest, models: models.WRITERS.S },
			}),
		).ranked;
	expect(rank("quest/m0/c.md")).toMatchObject([
		{ host: "free", entry: 0, model: first },
		{
			host: "limited",
			entry: 1,
			model: second,
			routeCommand: expect.stringMatching(/ --passed codex\/split\/high=limited$/),
		},
	]);
	expect(rank("quest/m0/a.md").map(({ model }) => model)).toEqual([second, second]);
});

test("advice survives planning on starts and iterates, and reviews use the remote review ladder", () => {
	const advice = { harness: "codex", model: "adviser", effort: "medium" } as const;
	const reviewer = { harness: "agy", model: "reviewer", effort: "high" } as const;
	const docs = tree({ "a.md": "\n## Role\n\n- advice\n" });
	const [iterate] = plan(facts({ docs, pulls: [pull({ branch: "quest/m0/a", mergeable: "conflicting" })] }));
	const [review] = plan(facts({ pulls: [pull({ reviewRecord: null, body: "## Models\n\n- Size: S" })] }));
	const hosts = [
		probed("remote", {
			advice: { S: [advice], XS: [advice] },
			reviews: { S: { seats: 1, models: [reviewer] } },
		}),
	];
	for (const work of [...starts(docs), iterate!, review!]) {
		const { ranked } = rankWork(JSON.stringify({ hosts, work }));
		if (work.action !== "dispatch_review") expect(work).toMatchObject({ role: "advice" });
		expect(ranked[0]).toMatchObject({ entry: 0, model: work.action === "dispatch_review" ? reviewer : advice });
	}
});

test("writer attribution follows the dispatch host, including opted-out coordinators and cleared starts", () => {
	const [start] = starts(tree({ "a.md": "" }));
	const experiment: experiments.Experiment<"A" | "B"> = {
		id: "s-test",
		question: "lead",
		surface: "writer",
		sizes: ["S"],
		control: "A",
		hashPrefix: "s-test",
		start: "2026-12-25",
		arms: [
			{ arm: "A", share: 128, label: "first" },
			{ arm: "B", share: 128, label: "second" },
		],
	};
	spyOn(experiments, "writerCohort").mockReturnValue(experiment);
	const [a, b] = models.WRITERS.S;
	const variants = { A: a!, B: b! };
	const hosts = [true, false].map((drawsWriter) =>
		probed(String(drawsWriter), { writers: models.WRITERS, drawsWriter }),
	);
	const commands = (work: object) =>
		rankWork(JSON.stringify({ hosts, work })).ranked.map(({ routeCommand }) => routeCommand);
	const excluded = expect.stringContaining(`--excluded ${experiment.id}`);
	const arm = experiments.drawExperiment(experiment, start!.quest!);
	const enrolled = expect.stringContaining(`--arm ${arm} --cohort ${experiment.id}`);
	Object.assign(models.WRITER_MODELS, { [experiment.id]: variants });
	try {
		expect(commands(start!)).toEqual([enrolled, excluded]);
		expect(commands({ ...start, arm, cohort: experiment.id })).toEqual([enrolled, excluded]);
		expect(commands({ ...start, cleared: true })).toEqual([excluded, excluded]);
	} finally {
		Reflect.deleteProperty(models.WRITER_MODELS, experiment.id);
	}
	spyOn(models, "armEntry").mockReturnValue(a!);
	const [iterate] = plan(facts({ pulls: [pull({ mergeable: "conflicting", recorded: recorded([], "B") })] }));
	expect(commands(iterate!)).toEqual([
		expect.stringContaining("--arm B --cohort m-try"),
		expect.stringMatching(/ --role iterating$/),
	]);
});
