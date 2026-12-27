import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	ENDPOINTS_DIR,
	extract,
	LEGACY_PARSERS,
	LEGACY_PAYLOADS,
	load,
	MissingWireError,
	PAYLOADS_DIR,
	type Parse,
	skew,
	type Wire,
} from "../scripts/skew";
import { ENDPOINTS } from "../src/wire";
import { canonical as canonicalCi } from "./wire/ci";
import { canonical as canonicalQueue, payloads as queuePayloads } from "./wire/queue";
import { canonical as canonicalRecords } from "./wire/records";
import { bodies, type Canonical, NOW, type Variants } from "./wire/shared";

/** This tree's wire, discovered as the check discovers it. */
const head = await load(join(import.meta.dir, "../../.."));

const QUEUE = ENDPOINTS.queue.path;
const TASK_CACHE = ENDPOINTS["task-cache"].path;
const parseQueue = ENDPOINTS.queue.parse;

/** This tree's wire with `parse` serving, and `payloads` posting to, the queue endpoint. */
const wire = ({ parse = parseQueue as Parse, payloads = head.payloads[QUEUE]! } = {}): Wire => ({
	...head,
	routes: { ...head.routes, [QUEUE]: parse },
	payloads: { ...head.payloads, [QUEUE]: payloads },
});

const [, queue] = canonicalQueue;
const [event] = queue.events;
/** The queue payload with its event carrying `fields`. */
const queueWith = (fields: Record<string, unknown>) => ({ ...queue, events: [{ ...event, ...fields }] });

/** A queue parser that takes `field` on each event, as a server that expanded to it, or has yet to contract it, does. */
const tolerating =
	(field: string): Parse =>
	(body) => {
		const { events, ...rest } = body as typeof queue;
		return parseQueue({
			...rest,
			events: events.map((e: Record<string, unknown>) =>
				Object.fromEntries(Object.entries(e).filter(([k]) => k !== field)),
			),
		});
	};

/** What the parser returns for a payload: a quota sample that leaves `grant_claim` out reads as a null claim. */
const parsed = (path: string, payload: unknown) =>
	path === ENDPOINTS["subscription-quota"].path
		? {
				samples: (payload as { samples: Record<string, unknown>[] }).samples.map((s) => ({
					...s,
					grant_claim: s.grant_claim ?? null,
				})),
			}
		: payload;

describe("payloads", () => {
	/** The kinds of post `dir`, from this package, has a module for. */
	const kinds = (dir: string) =>
		readdirSync(join(import.meta.dir, "..", dir))
			.map((name) => name.replace(/\.ts$/, ""))
			.sort();

	test("every endpoint is registered and has a payload module, and the reverse", () => {
		const registered = Object.keys(ENDPOINTS).sort();
		expect(kinds("src/endpoints")).toEqual(registered);
		expect(kinds("test/wire").filter((name) => name !== "shared" && name !== "http")).toEqual(registered);
		const paths = Object.values(ENDPOINTS)
			.map(({ path }) => path)
			.sort();
		expect(Object.keys(head.routes).sort()).toEqual(paths);
		expect(Object.keys(head.payloads).sort()).toEqual(paths);
	});

	test.each(Object.keys(head.payloads))("%s parse whole under this tree's parser", (path) => {
		for (const payload of head.payloads[path]!)
			expect(head.routes[path]!(JSON.parse(JSON.stringify(payload)), NOW)).toEqual(parsed(path, payload));
	});
});

describe("skew", () => {
	test("canonical records send Claude lineage through ingest and still accept older senders", () => {
		const [upload] = canonicalRecords;
		const { resumeLineage, ...legacy } = upload.records[0];
		expect(resumeLineage).toBeString();
		const sender = { person: "me", githubId: 1, host: "box" };
		for (const record of [upload.records[0], legacy, { ...legacy, resumeLineage: null }]) {
			const body = JSON.parse(JSON.stringify({ ...upload, records: [record] }));
			const post = ENDPOINTS.records.ingest(body, { now: NOW, poster: { kind: "token", sender } });
			expect(post).toMatchObject({ rows: { sessions: [{ resume_lineage: body.records[0].resumeLineage ?? "" }] } });
		}
	});

	test("finds nothing between a tree and itself", () => {
		expect(skew(head, head)).toEqual([]);
	});

	test("flags a field a new sender adds before the old server accepts it", () => {
		const payloads = [queueWith({ priority: 1 })];
		const parse = tolerating("priority");
		expect(skew(head, wire({ parse, payloads }))).toEqual([
			"the old server refuses the new sender's /ingest/queue payload 1: malformed queue post: events[0] has an unknown field priority",
		]);
		// Expanded first, the server takes it before any sender posts it, and then the sender passes.
		expect(skew(head, wire({ parse }))).toEqual([]);
		expect(skew(wire({ parse }), wire({ parse, payloads }))).toEqual([]);
	});

	test("flags a new server tightening a parser an old sender's payload breaks", () => {
		const tightened: Parse = (body) => {
			const parsed = parseQueue(body);
			if (parsed.events.some((e) => e.reason === null)) throw new Error("a reason is required");
			return parsed;
		};
		const payloads = canonicalQueue;
		expect(skew(wire({ payloads }), wire({ parse: tightened, payloads }))).toEqual([
			"the new server refuses the old sender's /ingest/queue payload 2: a reason is required",
		]);
	});

	test("passes a server dropping a field only once the old sender no longer posts it", () => {
		const parse = tolerating("legacy");
		// The base's senders already stopped posting `legacy`, so the contracted parser breaks nothing.
		expect(skew(wire({ parse }), head)).toEqual([]);
		const stillSent = wire({ parse, payloads: [queueWith({ legacy: true })] });
		expect(skew(stillSent, head)).toEqual([
			"the new server refuses the old sender's /ingest/queue payload 1: malformed queue post: events[0] has an unknown field legacy",
		]);
	});

	test("flags a path one side posts to and the other does not serve", () => {
		const { [TASK_CACHE]: parse, ...routes } = head.routes;
		expect(skew({ ...head, routes }, head)).toEqual([
			"the new sender posts to /ingest/task-cache, which the old server does not serve",
		]);
		const { [TASK_CACHE]: events, ...payloads } = head.payloads;
		const cacheEvents = "/ingest/cache-events";
		const moved: Wire = {
			...head,
			routes: { ...routes, [cacheEvents]: parse! },
			payloads: { ...payloads, [cacheEvents]: events! },
		};
		expect(skew(head, moved)).toEqual([
			"the new sender posts to /ingest/cache-events, which the old server does not serve",
			"the old sender posts to /ingest/task-cache, which the new server does not serve",
		]);
	});

	test("passes an endpoint the new server serves before any sender posts to it", () => {
		const beacon = "/ingest/beacon";
		const routes = { ...head.routes, [beacon]: parseQueue as Parse };
		// Its payloads `Unposted`, the old server lacking its route refuses nothing.
		const serverFirst: Wire = { ...head, routes, payloads: { ...head.payloads, [beacon]: [] } };
		expect(skew(head, serverFirst)).toEqual([]);
		// Its first sender lands only once the old server serves it.
		const posted: Wire = { ...head, routes, payloads: { ...head.payloads, [beacon]: [queue] } };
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
			return parseQueue({
				...rest,
				events: events.map((e) => (e.state === state ? { ...e, state: "queued" } : e)),
			});
		};
	/** This tree's queue payloads plus one event in `state`, as a sender emitting it posts. */
	const emitting = (state: string) => [...queuePayloads, queueWith({ state })];

	test("passes a value a new server takes before any sender emits it", () => {
		// Its value listed under `Unemitted`, the new tree has no variant for it.
		expect(skew(head, wire({ parse: taking("parked") }))).toEqual([]);
	});

	test("flags a value a new sender emits before the old server takes it", () => {
		const parse = taking("parked");
		const payloads = emitting("parked");
		expect(skew(head, wire({ parse, payloads }))).toEqual([
			`the old server refuses the new sender's /ingest/queue payload ${payloads.length}: malformed queue post: events[0].state is not one of queued, testing, landed, dropped`,
		]);
		// Once the old server takes it, the sender passes.
		expect(skew(wire({ parse }), wire({ parse, payloads }))).toEqual([]);
	});

	test("flags a new server retiring a value only a variant carries while the old sender emits it", () => {
		// No canonical body carries the value, so the check caught nothing before the variants.
		expect(canonicalQueue.flatMap((body) => body.events.map((e): string => e.state))).not.toContain("testing");
		const retired: Parse = (body) => {
			const parsed = parseQueue(body);
			if (parsed.events.some((e) => e.state === "testing")) throw new Error("an event's state");
			return parsed;
		};
		const testing = queuePayloads.findIndex((body) => body.events.some((e) => e.state === "testing"));
		expect(skew(head, wire({ parse: retired }))).toEqual([
			`the new server refuses the old sender's /ingest/queue payload ${testing + 1}: an event's state`,
		]);
		// Once the old senders stopped emitting it, listing it under `Unemitted`, the new server may drop it.
		const unemitted = wire({ payloads: queuePayloads.filter((_, i) => i !== testing) });
		expect(skew(unemitted, wire({ parse: retired }))).toEqual([]);
	});

	test("tsc demands a variant for each emitted value and refuses any other", () => {
		interface Body {
			id: number;
			note?: string;
			state: "on" | "off" | "parked";
		}
		const tables: Variants<Body, "state=parked">[] = [
			{ state: { off: null, on: null } },
			// @ts-expect-error A table missing an emitted value.
			{ state: { on: null } },
			// @ts-expect-error A table naming a value listed under `Unemitted`.
			{ state: { off: null, on: null, parked: null } },
			// @ts-expect-error A table naming a value the parser refuses.
			{ state: { off: null, on: null, gone: null } },
		];
		expect(tables).toHaveLength(4);
		const full: Canonical<Body>[] = [
			[
				{ id: 1, note: "n", state: "on" },
				{ id: 1, state: "on" },
			],
			// @ts-expect-error A first body leaving out an optional field its senders post.
			[{ id: 1, state: "on" }],
		];
		const unsent: Canonical<Body, "note">[] = [
			[{ id: 1, state: "on" }],
			// @ts-expect-error A first body posting a field listed under `Unsent`.
			[{ id: 1, note: "n", state: "on" }],
		];
		expect([full, unsent]).toHaveLength(2);
		// @ts-expect-error A list naming no body type to check it against.
		expect(bodies([{ id: 1 }], {})).toEqual([{ id: 1 }]);
	});
});

describe("trees", () => {
	const scratch = mkdtempSync(join(tmpdir(), "skew-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	/** A repository whose one commit holds a core package and `files`, by path or with sources, and its root and commit. */
	function repo(files: string[] | Record<string, string>): { root: string; sha: string } {
		const root = mkdtempSync(join(scratch, "repo-"));
		const sources = Array.isArray(files) ? Object.fromEntries(files.map((file) => [file, "{}"])) : files;
		for (const [file, source] of Object.entries({ "packages/core/package.json": "{}", ...sources })) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), source);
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
		// The server reads its catalog from disk, so a baseline without it could not serve /ingest/prices.
		const files = [LEGACY_PARSERS, LEGACY_PAYLOADS, "packages/server/assets/prices/models.json"];
		const { root, sha } = repo(files);
		const tree = extract(root, sha, join(root, ".tmp"));
		try {
			for (const file of files) expect(existsSync(join(tree.dir, file)), file).toBe(true);
		} finally {
			tree.remove();
		}
	});

	test("resolves each workspace a merge base holds from that merge base", () => {
		const { root, sha } = repo([LEGACY_PARSERS, LEGACY_PAYLOADS, "packages/protocol/package.json"]);
		const tree = extract(root, sha, join(root, ".tmp"));
		try {
			for (const name of ["quest-core", "quest-protocol"])
				expect(existsSync(join(tree.dir, "node_modules/@kixel-ai", name, "package.json"))).toBe(true);
		} finally {
			tree.remove();
		}
		// A merge base from before the protocol package links none.
		const old = repo([LEGACY_PARSERS, LEGACY_PAYLOADS]);
		const before = extract(old.root, old.sha, join(old.root, ".tmp"));
		try {
			expect(existsSync(join(before.dir, "node_modules/@kixel-ai/quest-protocol"))).toBe(false);
		} finally {
			before.remove();
		}
	});

	test("installs a merge base's own packages when the head locks others", () => {
		const { root } = repo([LEGACY_PARSERS, LEGACY_PAYLOADS]);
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
		[[LEGACY_PAYLOADS], LEGACY_PARSERS],
		[[LEGACY_PARSERS], LEGACY_PAYLOADS],
		[[], `${ENDPOINTS_DIR} and ${PAYLOADS_DIR}`],
		[[`${ENDPOINTS_DIR}queue.ts`, LEGACY_PARSERS], PAYLOADS_DIR],
		[[`${PAYLOADS_DIR}queue.ts`, `${PAYLOADS_DIR}shared.ts`, LEGACY_PARSERS], ENDPOINTS_DIR],
		[[`${ENDPOINTS_DIR}queue.ts`, `${PAYLOADS_DIR}queue.ts`], `${PAYLOADS_DIR}shared.ts`],
		[
			[`${ENDPOINTS_DIR}ci.ts`, `${ENDPOINTS_DIR}queue.ts`, `${PAYLOADS_DIR}queue.ts`, `${PAYLOADS_DIR}shared.ts`],
			`${PAYLOADS_DIR}ci.ts`,
		],
		[
			[`${ENDPOINTS_DIR}queue.ts`, `${PAYLOADS_DIR}ci.ts`, `${PAYLOADS_DIR}queue.ts`, `${PAYLOADS_DIR}shared.ts`],
			`${ENDPOINTS_DIR}ci.ts`,
		],
	])("fails a merge base or head holding %p, naming %s", async (files, lacking) => {
		const { root, sha } = repo(files);
		expect(() => extract(root, sha, join(root, ".tmp"))).toThrow(
			new MissingWireError(
				`commit ${sha.slice(0, 12)} lacks the wire module${files.length === 0 ? "s" : ""} ${lacking}`,
			),
		);
		expect(() => extract(root, sha, join(root, ".tmp"))).toThrow(MissingWireError);
		await expect(load(root)).rejects.toThrow(MissingWireError);
	});

	test("leaves a module that exists but fails to load as its own error", async () => {
		const { root } = repo([]);
		for (const file of [LEGACY_PARSERS, LEGACY_PAYLOADS]) {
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

	test("fails a module that exports neither side rather than leaving its endpoint out", async () => {
		const files = tree("split", { fields: ["id"], states: ["on"], payloads: [] });
		const bare = (path: string) => {
			const { root, sha } = repo({ ...files, [path]: "export const other = 1;" });
			return load(extract(root, sha, join(root, ".tmp")).dir);
		};
		await expect(bare(`${ENDPOINTS_DIR}beacon.ts`)).rejects.toThrow("beacon.ts does not export a path and parse");
		await expect(bare(`${PAYLOADS_DIR}beacon.ts`)).rejects.toThrow("beacon.ts does not export payloads");
	});

	/** One tree's side of an endpoint: the fields and states its server takes, and what its senders post. */
	interface Side {
		fields: string[];
		states: string[];
		payloads: Record<string, unknown>[];
	}

	/** The wire modules of a tree holding `side`, from before or after the split into one module per endpoint. */
	function tree(layout: "legacy" | "split", { fields, states, payloads }: Side): Record<string, string> {
		// Each reaches the parser as real modules do: by name from the tree's own core.
		const core = {
			"packages/core/package.json": JSON.stringify({ name: "@kixel-ai/quest-core", exports: "./index.ts" }),
			"packages/core/index.ts": `export function parse(body) {
				for (const field of Object.keys(body))
					if (!${JSON.stringify(fields)}.includes(field)) throw new Error("unknown field " + field);
				if (!${JSON.stringify(states)}.includes(body.state)) throw new Error("unknown state " + body.state);
			}`,
		};
		const path = '"/ingest/beacon"';
		const posted = JSON.stringify(payloads);
		if (layout === "legacy")
			return {
				...core,
				[LEGACY_PARSERS]: `import { parse } from "@kixel-ai/quest-core";
					export const PARSERS = { beacon: parse };
					export const PATHS = { beacon: ${path} };`,
				[LEGACY_PAYLOADS]: `export const NOW = 1; export const PAYLOADS = { beacon: ${posted} };`,
			};
		return {
			...core,
			// An endpoint imports the server sources beside it, and the tree keeps a registry at the old parsers' path.
			"packages/server/src/endpoint.ts": `export const path = ${path};`,
			[LEGACY_PARSERS]: 'export * as beacon from "./endpoints/beacon";',
			[`${ENDPOINTS_DIR}beacon.ts`]: `export { path } from "../endpoint"; export { parse } from "@kixel-ai/quest-core";`,
			[`${PAYLOADS_DIR}shared.ts`]: "export const NOW = 1;",
			[`${PAYLOADS_DIR}beacon.ts`]: `export const payloads = ${posted};`,
		};
	}

	describe.each([
		["legacy", "legacy"],
		["legacy", "split"],
		["split", "legacy"],
		["split", "split"],
	] as const)("a %s merge base against a %s head", (before, after) => {
		const body = { id: 1, state: "on" };
		const same: Side = { fields: ["id", "state"], states: ["on", "off"], payloads: [body, { ...body, state: "off" }] };

		/** The skew the check finds between a commit holding `base` and one holding `head`, each extracted from Git. */
		async function between(base: Side, head: Side): Promise<string[]> {
			const [old, next] = [
				[before, base],
				[after, head],
			].map(([layout, side]) => {
				const { root, sha } = repo(tree(layout as "legacy" | "split", side as Side));
				return extract(root, sha, join(root, ".tmp"));
			});
			return skew(await load(old!.dir), await load(next!.dir));
		}

		test("passes an unchanged wire", async () => {
			expect(await between(same, same)).toEqual([]);
		});

		test("refuses a field removed while the old sender posts it", async () => {
			const posting = { ...same, fields: [...same.fields, "note"], payloads: [{ ...body, note: "n" }] };
			expect(await between(posting, same)).toEqual([
				"the new server refuses the old sender's /ingest/beacon payload 1: unknown field note",
			]);
		});

		test("refuses an enum value emitted before the old server takes it", async () => {
			const states = [...same.states, "parked"];
			const emitting = { ...same, states, payloads: [...same.payloads, { ...body, state: "parked" }] };
			expect(await between(same, emitting)).toEqual([
				"the old server refuses the new sender's /ingest/beacon payload 3: unknown state parked",
			]);
			expect(await between({ ...same, states }, emitting)).toEqual([]);
		});
	});
});

test("job metrics, stages and snapshots parse strictly", () => {
	const [ci] = canonicalCi;
	// cgroups count microseconds, so times keep their fraction while counts stay whole.
	const stage = { name: "build", status: "success", wallMs: 1, cpuMs: 1.5 } as const;
	const job = { ...ci, run: { ...ci.run, cpuMs: 1.001, psiCpuMs: 0.5, nixBuiltPaths: 0 }, stages: [stage] };
	expect(ENDPOINTS.ci.parse(job)).toEqual(job);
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
		expect(() => ENDPOINTS.ci.parse({ ...job, stages: [{ ...stage, ...changes }] })).toThrow();
	for (const changes of [{ psiIoMs: -1 }, { ioReadBytes: 0.5 }, { nixDownloadedBytes: 1.5 }])
		expect(() => ENDPOINTS.ci.parse({ ...job, run: { ...job.run, ...changes } })).toThrow();
	expect(() => ENDPOINTS.ci.parse({ ...job, stages: [stage, stage] })).toThrow();
	expect(() => ENDPOINTS.ci.parse({ ...job, run: { ...job.run, psiCpuMs: null } })).toThrow();
	const entry = { number: 1, state: "queued", enqueuedAt: event.at } as const;
	const snapshot = { repository: event.repository, base: "main", at: event.at, entries: [entry] };
	expect(parseQueue({ ...queue, snapshot })).toEqual({ ...queue, snapshot });
	for (const changes of [
		{ state: "waiting" },
		{ state: "testing" },
		{ testingSince: event.at },
		{ enqueuedAt: new Date(NOW).toISOString() },
	])
		expect(() => parseQueue({ ...queue, snapshot: { ...snapshot, entries: [{ ...entry, ...changes }] } })).toThrow();
	expect(() => parseQueue({ ...queue, snapshot: { ...snapshot, entries: [entry, entry] } })).toThrow();
	expect(() => parseQueue({ ...queue, snapshot: { ...snapshot, repository: "org/other" } })).toThrow();
});
