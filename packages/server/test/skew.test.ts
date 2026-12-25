import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	assemble,
	extract,
	load,
	MissingWireError,
	PARSERS_PATH,
	PAYLOADS_PATH,
	type Parse,
	skew,
	type Wire,
} from "../scripts/skew";
import { type Body, PARSERS, PATHS } from "../src/wire";
import { CANONICAL, NOW, PAYLOADS, type Variants } from "./wire";

/** A tree's wire from endpoint-keyed tables, by default this tree's. */
const wire = ({
	parsers = PARSERS as Record<string, Parse>,
	paths = PATHS as Record<string, string>,
	payloads = PAYLOADS as Record<string, unknown[]>,
} = {}): Wire => assemble(parsers, paths, payloads, NOW);

const head = wire();

const [, queue] = CANONICAL.queue;
const [event] = queue.events;
/** The queue payload with its event carrying `fields`. */
const queueWith = (fields: Record<string, unknown>) => ({ ...queue, events: [{ ...event, ...fields }] });

/** A queue parser that takes `field` on each event, as a server that expanded to it, or has yet to contract it, does. */
const tolerating =
	(field: string): Parse =>
	(body) => {
		const { events, ...rest } = body as typeof queue;
		return PARSERS.queue({
			...rest,
			events: events.map((e: Record<string, unknown>) =>
				Object.fromEntries(Object.entries(e).filter(([k]) => k !== field)),
			),
		});
	};

/** What the parser returns for a payload: a quota sample that leaves `grant_claim` out reads as a null claim. */
const parsed = (endpoint: keyof typeof PAYLOADS, payload: unknown) =>
	endpoint === "subscription-quota"
		? {
				samples: (payload as Body<"subscription-quota">).samples.map((s) => ({
					...s,
					grant_claim: s.grant_claim ?? null,
				})),
			}
		: payload;

describe("payloads", () => {
	test.each(Object.keys(PAYLOADS) as (keyof typeof PAYLOADS)[])(
		"%s parse whole under this tree's parser",
		(endpoint) => {
			for (const payload of PAYLOADS[endpoint]) {
				const parse = PARSERS[endpoint] as Parse;
				expect(parse(JSON.parse(JSON.stringify(payload)), NOW)).toEqual(parsed(endpoint, payload));
			}
		},
	);
});

describe("skew", () => {
	test("finds nothing between a tree and itself", () => {
		expect(skew(head, head)).toEqual([]);
	});

	test("flags a field a new sender adds before the old server accepts it", () => {
		const sends = { ...PAYLOADS, queue: [queueWith({ priority: 1 })] };
		const parsers = { ...PARSERS, queue: tolerating("priority") };
		expect(skew(head, wire({ parsers, payloads: sends }))).toEqual([
			"the old server refuses the new sender's /ingest/queue payload 1: malformed queue post: events[0] has an unknown field priority",
		]);
		// Expanded first, the server takes it before any sender posts it, and then the sender passes.
		expect(skew(head, wire({ parsers }))).toEqual([]);
		expect(skew(wire({ parsers }), wire({ parsers, payloads: sends }))).toEqual([]);
	});

	test("flags a new server tightening a parser an old sender's payload breaks", () => {
		const tightened: Parse = (body) => {
			const parsed = PARSERS.queue(body);
			if (parsed.events.some((e) => e.reason === null)) throw new Error("a reason is required");
			return parsed;
		};
		const canonical = wire({ payloads: CANONICAL });
		expect(skew(canonical, wire({ parsers: { ...PARSERS, queue: tightened }, payloads: CANONICAL }))).toEqual([
			"the new server refuses the old sender's /ingest/queue payload 2: a reason is required",
		]);
	});

	test("passes a server dropping a field only once the old sender no longer posts it", () => {
		const parsers = { ...PARSERS, queue: tolerating("legacy") };
		// The base's senders already stopped posting `legacy`, so the contracted parser breaks nothing.
		expect(skew(wire({ parsers }), head)).toEqual([]);
		const stillSent = wire({ parsers, payloads: { ...PAYLOADS, queue: [queueWith({ legacy: true })] } });
		expect(skew(stillSent, head)).toEqual([
			"the new server refuses the old sender's /ingest/queue payload 1: malformed queue post: events[0] has an unknown field legacy",
		]);
	});

	test("flags a path one side posts to and the other does not serve", () => {
		const { "task-cache": _, ...served } = PARSERS;
		expect(skew(wire({ parsers: served }), head)).toEqual([
			"the new sender posts to /ingest/task-cache, which the old server does not serve",
		]);
		const moved = wire({ paths: { ...PATHS, "task-cache": "/ingest/cache-events" } });
		expect(skew(head, moved)).toEqual([
			"the new sender posts to /ingest/cache-events, which the old server does not serve",
			"the old sender posts to /ingest/task-cache, which the new server does not serve",
		]);
	});

	test("passes an endpoint the new server serves before any sender posts to it", () => {
		const parsers = { ...PARSERS, beacon: PARSERS.queue as Parse };
		const paths = { ...PATHS, beacon: "/ingest/beacon" };
		// Listed under `Unposted`, the endpoint has no payloads, so the old server lacking its route refuses nothing.
		const serverFirst = wire({ parsers, paths, payloads: { ...PAYLOADS, beacon: [] } });
		expect(skew(head, serverFirst)).toEqual([]);
		// Its first sender lands only once the old server serves it.
		const posted = wire({ parsers, paths, payloads: { ...PAYLOADS, beacon: [queue] } });
		expect(skew(head, posted)).toEqual(["the new sender posts to /ingest/beacon, which the old server does not serve"]);
		expect(skew(serverFirst, posted)).toEqual([]);
	});
});

describe("enum values", () => {
	/** A queue parser that also takes `state`, reading it as `queued`, as a server that expanded to it does. */
	const taking =
		(state: string): Parse =>
		(body) => {
			const { events, ...rest } = body as typeof queue;
			return PARSERS.queue({
				...rest,
				events: events.map((e) => (e.state === state ? { ...e, state: "queued" } : e)),
			});
		};
	/** This tree's queue payloads plus one event in `state`, as a sender emitting it posts. */
	const emitting = (state: string) => ({ ...PAYLOADS, queue: [...PAYLOADS.queue, queueWith({ state })] });

	test("passes a value a new server takes before any sender emits it", () => {
		// Its value listed under `Unemitted`, the new tree has no variant for it.
		expect(skew(head, wire({ parsers: { ...PARSERS, queue: taking("parked") } }))).toEqual([]);
	});

	test("flags a value a new sender emits before the old server takes it", () => {
		const parsers = { ...PARSERS, queue: taking("parked") };
		const payloads = emitting("parked");
		expect(skew(head, wire({ parsers, payloads }))).toEqual([
			`the old server refuses the new sender's /ingest/queue payload ${payloads.queue.length}: malformed queue post: events[0].state is not one of queued, testing, landed, dropped`,
		]);
		// Once the old server takes it, the sender passes.
		expect(skew(wire({ parsers }), wire({ parsers, payloads }))).toEqual([]);
	});

	test("flags a new server retiring a value only a variant carries while the old sender emits it", () => {
		// No canonical body carries the value, so the check caught nothing before the variants.
		expect(CANONICAL.queue.flatMap((body) => body.events.map((e): string => e.state))).not.toContain("testing");
		const retired: Parse = (body) => {
			const parsed = PARSERS.queue(body);
			if (parsed.events.some((e) => e.state === "testing")) throw new Error("an event's state");
			return parsed;
		};
		const testing = PAYLOADS.queue.findIndex((body) => body.events.some((e) => e.state === "testing"));
		expect(skew(head, wire({ parsers: { ...PARSERS, queue: retired } }))).toEqual([
			`the new server refuses the old sender's /ingest/queue payload ${testing + 1}: an event's state`,
		]);
		// Once the old senders stopped emitting it, listing it under `Unemitted`, the new server may drop it.
		const unemitted = wire({
			payloads: { ...PAYLOADS, queue: PAYLOADS.queue.filter((_, i) => i !== testing) },
		});
		expect(skew(unemitted, wire({ parsers: { ...PARSERS, queue: retired } }))).toEqual([]);
	});

	test("tsc demands a variant for each emitted value and refuses any other", () => {
		const tables: Variants<"queue">[] = [
			// @ts-expect-error A table missing an emitted value.
			{ "events.state": { landed: null, queued: null, testing: null } },
			// @ts-expect-error A table naming a value the parser refuses.
			{ "events.state": { dropped: null, landed: null, queued: null, testing: null, parked: null } },
		];
		expect(tables).toHaveLength(2);
	});
});

describe("missing wire modules", () => {
	const scratch = mkdtempSync(join(tmpdir(), "skew-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	/** A repository whose one commit holds a core package and the wire `files`, returning its root and commit. */
	function repo(files: string[]): { root: string; sha: string } {
		const root = mkdtempSync(join(scratch, "repo-"));
		for (const file of ["packages/core/package.json", ...files]) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), "{}");
		}
		const run = (...args: string[]) => {
			const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
			expect(result.status).toBe(0);
			return result.stdout.trim();
		};
		run("init", "-q");
		run("add", ".");
		run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
		return { root, sha: run("rev-parse", "HEAD") };
	}

	test("extracts a merge base holding both modules", () => {
		const { root, sha } = repo([PARSERS_PATH, PAYLOADS_PATH]);
		const tree = extract(root, sha, join(root, ".tmp"));
		try {
			expect(existsSync(join(tree.dir, PARSERS_PATH))).toBe(true);
			expect(existsSync(join(tree.dir, PAYLOADS_PATH))).toBe(true);
		} finally {
			tree.remove();
		}
	});

	test("resolves each workspace a merge base holds from that merge base", () => {
		const { root, sha } = repo([PARSERS_PATH, PAYLOADS_PATH, "packages/protocol/package.json"]);
		const tree = extract(root, sha, join(root, ".tmp"));
		try {
			for (const name of ["quest-core", "quest-protocol"])
				expect(existsSync(join(tree.dir, "node_modules/@kixel-ai", name, "package.json"))).toBe(true);
		} finally {
			tree.remove();
		}
		// A merge base from before the protocol package links none.
		const old = repo([PARSERS_PATH, PAYLOADS_PATH]);
		const before = extract(old.root, old.sha, join(old.root, ".tmp"));
		try {
			expect(existsSync(join(before.dir, "node_modules/@kixel-ai/quest-protocol"))).toBe(false);
		} finally {
			before.remove();
		}
	});

	test("installs a merge base's own packages when the head locks others", () => {
		const { root } = repo([PARSERS_PATH, PAYLOADS_PATH]);
		const manifest = (path: string, value: object) => {
			mkdirSync(join(root, path), { recursive: true });
			writeFileSync(join(root, path, "package.json"), JSON.stringify(value));
		};
		const run = (command: string, ...args: string[]) => {
			const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
			expect(result.stderr).not.toContain("error:");
			expect(result.status).toBe(0);
			return result.stdout.trim();
		};
		manifest(".", { name: "root", private: true, workspaces: ["packages/*"] });
		manifest("packages/core", { name: "@kixel-ai/quest-core", dependencies: { dropped: "workspace:*" } });
		manifest("packages/dropped", { name: "dropped", version: "1.0.0" });
		run(process.execPath, "install", "--lockfile-only");
		run("git", "add", ".");
		run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
		const sha = run("git", "rev-parse", "HEAD");
		// The head no longer depends on the package, and its node_modules lacks it.
		rmSync(join(root, "packages/dropped"), { recursive: true });
		manifest("packages/core", { name: "@kixel-ai/quest-core" });
		run(process.execPath, "install", "--lockfile-only");
		const tree = extract(root, sha, join(root, ".tmp"));
		try {
			const resolved = Bun.resolveSync("dropped/package.json", join(tree.dir, "packages/core"));
			expect(resolved).toBe(realpathSync(join(tree.dir, "packages/dropped/package.json")));
		} finally {
			tree.remove();
		}
	});

	test.each([
		[[PAYLOADS_PATH], PARSERS_PATH],
		[[PARSERS_PATH], PAYLOADS_PATH],
		[[], `${PARSERS_PATH} and ${PAYLOADS_PATH}`],
	])("fails a merge base holding %p, naming %s", (files, lacking) => {
		const { root, sha } = repo(files);
		expect(() => extract(root, sha, join(root, ".tmp"))).toThrow(
			new MissingWireError(
				`commit ${sha.slice(0, 12)} lacks the wire module${files.length === 0 ? "s" : ""} ${lacking}`,
			),
		);
		expect(() => extract(root, sha, join(root, ".tmp"))).toThrow(MissingWireError);
	});

	test.each([
		[[PAYLOADS_PATH], PARSERS_PATH],
		[[PARSERS_PATH], PAYLOADS_PATH],
	])("fails a head holding %p, as when it renames %s", async (files, lacking) => {
		const { root } = repo(files);
		await expect(load(root)).rejects.toThrow(new MissingWireError(`${root} lacks the wire module ${lacking}`));
	});

	test("leaves a module that exists but fails to load as its own error", async () => {
		const { root } = repo([]);
		for (const file of [PARSERS_PATH, PAYLOADS_PATH]) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), 'throw new Error("cannot resolve a dependency");');
		}
		const error = await load(root).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(MissingWireError);
		expect((error as Error).message).toContain("cannot resolve a dependency");
	});
});

test("job metrics, stages and snapshots parse strictly", () => {
	const [ci] = CANONICAL.ci;
	// cgroups count microseconds, so times keep their fraction while counts stay whole.
	const stage = { name: "build", status: "success", wallMs: 1, cpuMs: 1.5 } as const;
	const job = { ...ci, run: { ...ci.run, cpuMs: 1.001, psiCpuMs: 0.5, nixBuiltPaths: 0 }, stages: [stage] };
	expect(PARSERS.ci(job)).toEqual(job);
	for (const changes of [
		{ wallMs: -1 },
		{ wallMs: 1.5 },
		{ cpuMs: -0.5 },
		{ cpuMs: Infinity },
		{ nixBuiltPaths: 1.5 },
		{ peakMemoryBytes: 0.5 },
		{ status: "unknown" },
		{ name: "" },
		{ extra: true },
	])
		expect(() => PARSERS.ci({ ...job, stages: [{ ...stage, ...changes }] })).toThrow();
	for (const changes of [{ psiIoMs: -1 }, { ioReadBytes: 0.5 }, { nixDownloadedBytes: 1.5 }])
		expect(() => PARSERS.ci({ ...job, run: { ...job.run, ...changes } })).toThrow();
	expect(() => PARSERS.ci({ ...job, stages: [stage, stage] })).toThrow();
	expect(() => PARSERS.ci({ ...job, run: { ...job.run, psiCpuMs: null } })).toThrow();
	const entry = { number: 1, state: "queued", enqueuedAt: event.at } as const;
	const snapshot = { repository: event.repository, base: "main", at: event.at, entries: [entry] };
	expect(PARSERS.queue({ ...queue, snapshot })).toEqual({ ...queue, snapshot });
	for (const changes of [
		{ state: "waiting" },
		{ state: "testing" },
		{ testingSince: event.at },
		{ enqueuedAt: new Date(NOW).toISOString() },
	])
		expect(() => PARSERS.queue({ ...queue, snapshot: { ...snapshot, entries: [{ ...entry, ...changes }] } })).toThrow();
	expect(() => PARSERS.queue({ ...queue, snapshot: { ...snapshot, entries: [entry, entry] } })).toThrow();
	expect(() => PARSERS.queue({ ...queue, snapshot: { ...snapshot, repository: "org/other" } })).toThrow();
});
