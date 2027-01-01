// quest cache push: building quest.toml's cache outputs, or taking the store paths given, and publishing the paths Kixel Quest's Nix cache lacks
// through its push exchange, against a fake Kixel Quest and R2 and a fake Nix.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import {
	type Cache,
	flakeAttribute,
	type Nix,
	nix32,
	type PushIO,
	parsePathInfo,
	push,
	RESEND_DELAYS,
	realNix,
	targetCache,
} from "../src/ci/cache-push";
import { initRepository, tempDir } from "./fixture";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest();

/** A SHA-256 from Nix's base 32, decoded as Kixel Quest's Worker decodes a NAR key (narChecksum in its narinfo.ts). */
function fromNix32(text: string): Uint8Array {
	const digits = "0123456789abcdfghijklmnpqrsvwxyz";
	const bytes = new Uint8Array(32);
	for (let n = 0; n < text.length; n++) {
		const digit = digits.indexOf(text[text.length - 1 - n] ?? "");
		const bit = n * 5;
		const i = bit >> 3;
		const j = bit & 7;
		bytes[i] = (bytes[i] ?? 0) | ((digit << j) & 0xff);
		if (i + 1 < bytes.length) bytes[i + 1] = (bytes[i + 1] ?? 0) | (digit >> (8 - j));
	}
	return bytes;
}

test("a hash in Nix's base 32 matches nix hash convert", () => {
	// sha256("abc"), sha256(""), and sha256("nar-bytes"), as `nix hash convert --to nix32` writes them.
	expect(nix32(sha256("abc"))).toBe("1b8m03r63zqhnjf7l5wnldhh7c134ap5vpj0850ymkq1iyzicy5s");
	expect(nix32(sha256(""))).toBe("0mdqa9w1p6cmli6976v4wi0sw9r4p5prkj7lzfd1877wk11c9c73");
	expect(nix32(sha256("nar-bytes"))).toBe("0z8435id4avn01wc5c8dk4bc5z5fb0sm262lwipycy8bqsd3h7lv");
	// A store path's 160-bit hash part.
	expect(nix32(new Uint8Array(20))).toBe("0".repeat(32));
	// Every SHA-256 round-trips through the Worker's decoding.
	for (let i = 0; i < 200; i++) {
		const digest = sha256(String(i));
		expect(Buffer.from(fromNix32(nix32(digest)))).toEqual(digest);
	}
});

test("an entry of [repo] cache names its flake attribute on this host's system", () => {
	expect(flakeAttribute("devShells.default", "x86_64-linux")).toBe("devShells.x86_64-linux.default");
	expect(flakeAttribute("packages.foo.bar", "aarch64-darwin")).toBe("packages.aarch64-darwin.foo.bar");
	expect(flakeAttribute("formatter", "x86_64-linux")).toBe("formatter.x86_64-linux");
});

test("a job's token picks the cache it writes", () => {
	expect(targetCache({ visibility: "public", ref: "refs/heads/main" })).toBe("public-ci");
	expect(targetCache({ visibility: "public", ref: "refs/tags/v1.2.0" })).toBe("public-release");
	// Kixel Quest refuses anything but main, and says why.
	expect(targetCache({ visibility: "public", ref: "refs/pull/1/merge" })).toBe("public-ci");
	expect(targetCache({ visibility: "private", ref: "refs/tags/v1" })).toBe("private");
	expect(targetCache({ visibility: "internal", ref: "refs/heads/main" })).toBe("private");
});

test("nix path-info's JSON reads with each hash Nix has written", () => {
	const hash = sha256("x");
	const json = (narHash: string) =>
		JSON.stringify({
			"/nix/store/0c2fk2lmqz4c3gmy3zwy1fzb2gqvczhf-a": {
				narHash,
				narSize: 1,
				references: [],
				deriver: null,
				ca: "fixed:r:sha256:x",
			},
		});
	for (const narHash of [
		`sha256-${hash.toString("base64")}`,
		`sha256:${hash.toString("hex")}`,
		`sha256:${nix32(hash)}`,
	])
		expect(parsePathInfo(json(narHash))[0]).toMatchObject({
			narHash: `sha256:${nix32(hash)}`,
			ca: "fixed:r:sha256:x",
		});
	expect(() => parsePathInfo(json("md5:abc"))).toThrow("NarHash");
	expect(() => parsePathInfo('{"/nix/store/0c2fk2lmqz4c3gmy3zwy1fzb2gqvczhf-a": null}')).toThrow("no valid path");
	expect(() => parsePathInfo("[]")).toThrow();
});

/** Three paths: A references B and C, B references C, and the dev shell's profile references A. */
const STORE = "/nix/store";
const PATHS = {
	shell: `${STORE}/00000000000000000000000000000000-nix-shell-env`,
	a: `${STORE}/0c2fk2lmqz4c3gmy3zwy1fzb2gqvczhf-hello-2.12`,
	b: `${STORE}/1b9p07z77phvv2hf6gm9f28syp39f1ag-glibc-2.40`,
	c: `${STORE}/2a9p07z77phvv2hf6gm9f28syp39f1ag-libidn2`,
};
const REFERENCES: Record<string, string[]> = {
	[PATHS.shell]: [PATHS.a],
	[PATHS.a]: [PATHS.a, PATHS.b, PATHS.c],
	[PATHS.b]: [PATHS.c],
	[PATHS.c]: [],
};
const hashOf = (path: string) => path.slice(STORE.length + 1, STORE.length + 33);
/** Each path's NAR, long enough that compression changes it. */
const narOf = (path: string) => Buffer.from(`nar of ${path}\n`.repeat(50));

/** A Nix whose builds and closures are {@link PATHS}, logging each call. */
function fakeNix(log: string[], corrupt = false): Nix {
	return {
		system: async () => "x86_64-linux",
		build: async (_top, attr) => {
			log.push(`build ${attr}`);
			return [PATHS.b];
		},
		develop: async (_top, attr) => {
			log.push(`develop ${attr}`);
			return PATHS.shell;
		},
		closure: async (roots) => {
			const seen = new Set<string>();
			const visit = (path: string) => {
				if (seen.has(path)) return;
				seen.add(path);
				for (const ref of REFERENCES[path] ?? []) visit(ref);
			};
			roots.forEach(visit);
			// As Nix 2.35 writes it: an SRI hash, full paths.
			const json = Object.fromEntries(
				[...seen].sort().map((path) => [
					path,
					{
						narHash: `sha256-${sha256(narOf(path)).toString("base64")}`,
						narSize: narOf(path).length,
						references: REFERENCES[path],
						deriver: `${STORE}/${"3".repeat(32)}-x.drv`,
						ca: null,
					},
				]),
			);
			return parsePathInfo(JSON.stringify(json));
		},
		dump: async function* (path) {
			log.push(`dump ${path}`);
			const nar = narOf(path);
			if (corrupt) nar[0] = 0;
			yield nar.subarray(0, 10);
			yield nar.subarray(10);
		},
	};
}

/** A fake Kixel Quest and R2, holding each bucket's narinfos by path hash and the NARs uploaded. */
interface Fake {
	held: Record<Cache, Set<string>>;
	nars: Map<string, Buffer>;
	/** Each request, as `METHOD path` with the cache or count it names. */
	requests: string[];
	/** Each narinfo stored, by path. */
	narinfos: Map<string, Record<string, string>>;
	/** Statuses answered, in order, before a route answers as it would: `POST /push/upload` or `PUT`. */
	fail: Map<string, number[]>;
	/** A refusal Kixel Quest answers to every push request instead. */
	refuse: { status: number; body: unknown } | null;
	sleeps: number[];
}

/** The claims of a public repository's main run, over `claims`. */
function oidc(claims: Record<string, unknown> = {}): string {
	const body = { repository_visibility: "public", ref: "refs/heads/main", exp: 2_000_000_000, ...claims };
	return `head.${Buffer.from(JSON.stringify(body)).toString("base64url")}.sig`;
}

function setup(options: { manifest?: string; claims?: Record<string, unknown>; corrupt?: boolean } = {}) {
	const dir = initRepository(tempDir());
	writeFileSync(
		join(dir, "quest.toml"),
		options.manifest ?? '[repo]\ncache = ["devShells.default", "packages.default"]\n',
	);
	const fake: Fake = {
		held: { "public-release": new Set(), "public-ci": new Set(), private: new Set() },
		nars: new Map(),
		requests: [],
		narinfos: new Map(),
		fail: new Map(),
		refuse: null,
		sleeps: [],
	};
	const nixLog: string[] = [];
	let stderr = "";
	const failing = (route: string) => fake.fail.get(route)?.shift();

	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		if (url.startsWith("https://token.actions.example/")) {
			expect(new URL(url).searchParams.get("audience")).toBe("kixel.quest");
			expect((init.headers as Record<string, string>).Authorization).toBe("bearer request-token");
			fake.requests.push("GET token");
			return Response.json({ value: oidc(options.claims) });
		}
		if (url.startsWith("https://r2.example/")) {
			const key = new URL(url).pathname.slice(1);
			fake.requests.push(`PUT ${key}`);
			const status = failing("PUT");
			if (status !== undefined) return new Response("<Error/>", { status });
			const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
			const headers = init.headers as Record<string, string>;
			// R2 refuses bytes other than the checksum the URL is bound to.
			if (headers["x-amz-checksum-sha256"] !== sha256(bytes).toString("base64"))
				return new Response(null, { status: 400 });
			fake.nars.set(key, bytes);
			return new Response(null, { status: 200 });
		}
		const path = new URL(url).pathname;
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		const cache = body.cache as Cache;
		const listed = (body.hashes ?? body.nars ?? body.narinfos) as unknown[];
		fake.requests.push(`POST ${path} ${cache ?? ""} ${listed.length}`.replace("  ", " "));
		expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${oidc(options.claims)}`);
		const status = failing(`POST ${path}`);
		if (status !== undefined)
			return Response.json({ error: "Storage failed partway; send the same request again." }, { status });
		if (fake.refuse !== null) return Response.json(fake.refuse.body, { status: fake.refuse.status });
		if (path === "/push/missing") {
			const holders: Cache[] =
				cache === "public-release"
					? ["public-release"]
					: cache === "public-ci"
						? ["public-release", "public-ci"]
						: ["private", "public-release", "public-ci"];
			const missing = (body.hashes as string[]).filter((hash) => !holders.some((h) => fake.held[h].has(hash)));
			return Response.json({ missing });
		}
		if (path === "/push/upload") {
			const uploads = Object.fromEntries(
				(body.nars as string[]).map((nar) => {
					const file = /^nar\/([0-9a-z]{52})\.nar\.zst$/.exec(nar)?.[1];
					expect(file).toBeDefined();
					// Bound to the checksum the key names, as Kixel Quest presigns it.
					const checksum = Buffer.from(fromNix32(file ?? "")).toString("base64");
					return [
						nar,
						{
							url: `https://r2.example/${nar}`,
							headers: { "Content-Encoding": "identity", "x-amz-checksum-sha256": checksum },
						},
					];
				}),
			);
			return Response.json({ uploads });
		}
		if (path === "/push/narinfo") {
			// Like the Worker, which stores a batch in parallel: only paths stored before this request count as held.
			const before = new Set(Object.values(fake.held).flatMap((hashes) => [...hashes]));
			for (const text of body.narinfos as string[]) {
				const fields = Object.fromEntries(
					text
						.trimEnd()
						.split("\n")
						.map((line) => line.split(": ") as [string, string]),
				);
				const nar = fake.nars.get(fields.URL ?? "");
				if (nar === undefined)
					return Response.json({ error: "Upload each NAR first.", missing: [fields.URL] }, { status: 409 });
				const self = hashOf(fields.StorePath ?? "");
				const early = (fields.References ?? "")
					.split(" ")
					.filter((ref) => ref !== "" && ref.slice(0, 32) !== self && !before.has(ref.slice(0, 32)));
				if (early.length > 0) throw new Error(`${fields.StorePath} stored before its references ${early.join(" ")}`);
				fake.narinfos.set(fields.StorePath ?? "", fields);
				fake.held[cache].add(hashOf(fields.StorePath ?? ""));
			}
			return Response.json({ written: [] });
		}
		if (path === "/push/refresh") {
			const answer: Record<string, string> = {};
			const missing: string[] = [];
			for (const hash of body.hashes as string[]) {
				if (fake.held["public-ci"].has(hash)) answer[hash] = "refreshed";
				else if (fake.held["public-release"].has(hash)) answer[hash] = "release";
				else missing.push(hash);
			}
			if (missing.length > 0)
				return Response.json(
					{ error: "The cache no longer holds these paths; push them anew.", missing },
					{ status: 409 },
				);
			return Response.json({ hashes: answer });
		}
		throw new Error(`unexpected ${path}`);
	};
	const io: PushIO = {
		env: {
			ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/?x=1",
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
			RUNNER_TEMP: tempDir(),
		},
		stderr: (text) => {
			stderr += text;
		},
		fetch,
		sleep: async (ms) => void fake.sleeps.push(ms),
		now: () => 1_000_000,
		nix: fakeNix(nixLog, options.corrupt),
	};
	return { dir, fake, io, nixLog, stderr: () => stderr };
}

test("a main push uploads only the missing paths, references first, and refreshes the reused ones", async () => {
	const { dir, fake, io, nixLog, stderr } = setup();
	fake.held["public-ci"].add(hashOf(PATHS.c));
	fake.held["public-release"].add(hashOf(PATHS.b));
	// The outputs, not their closure, including B, which the cache already held.
	expect(await push(dir, io)).toEqual([PATHS.shell, PATHS.b]);
	expect(nixLog.filter((line) => !line.startsWith("dump"))).toEqual([
		"develop devShells.x86_64-linux.default",
		"build packages.x86_64-linux.default",
	]);
	// Only the shell and A, which the cache lacks, are dumped: A before the shell that references it.
	expect(nixLog.filter((line) => line.startsWith("dump"))).toEqual([`dump ${PATHS.a}`, `dump ${PATHS.shell}`]);
	expect(fake.requests).toEqual([
		"GET token",
		"POST /push/missing public-ci 4",
		"POST /push/upload public-ci 2",
		expect.stringMatching(/^PUT nar\//),
		expect.stringMatching(/^PUT nar\//),
		// The shell references A, so its narinfo waits for A's to be stored.
		"POST /push/narinfo public-ci 1",
		"POST /push/narinfo public-ci 1",
		"POST /push/refresh 2",
	]);
	// Each narinfo names its uploaded NAR, which holds the path's NAR compressed with zstd.
	for (const path of [PATHS.a, PATHS.shell]) {
		const info = fake.narinfos.get(path) ?? {};
		const nar = fake.nars.get(info.URL ?? "") ?? Buffer.alloc(0);
		expect(info.URL).toBe(`nar/${nix32(sha256(nar))}.nar.zst`);
		expect(info.FileHash).toBe(`sha256:${nix32(sha256(nar))}`);
		expect(info.FileSize).toBe(String(nar.length));
		expect(info.Compression).toBe("zstd");
		expect(zstdDecompressSync(nar)).toEqual(narOf(path));
		expect(info.NarHash).toBe(`sha256:${nix32(sha256(narOf(path)))}`);
		expect(info.NarSize).toBe(String(narOf(path).length));
		expect(info.Deriver).toBe(`${"3".repeat(32)}-x.drv`);
		expect(info.Sig).toBeUndefined();
	}
	expect(fake.narinfos.get(PATHS.a)?.References).toBe(
		[PATHS.a, PATHS.b, PATHS.c].map((path) => path.slice(STORE.length + 1)).join(" "),
	);
	expect(stderr()).toContain("quest: kept 1 reused paths, 1 held by a release\n");

	// Pushed again, the closure uploads nothing and refreshes every path.
	fake.requests = [];
	expect(await push(dir, io)).toEqual([PATHS.shell, PATHS.b]);
	expect(fake.requests).toEqual(["GET token", "POST /push/missing public-ci 4", "POST /push/refresh 4"]);
});

/** A promise the test resolves itself. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("outputs build at most four at once, and keep quest.toml's order whichever finishes first", async () => {
	const names = ["a", "b", "c", "d", "e", "f"];
	const { dir, io } = setup({
		manifest: `[repo]\ncache = [${names.map((name) => `"packages.${name}"`).join(", ")}]\n`,
	});
	const finish = new Map<string, () => void>();
	const links = new Set<string>();
	let started = deferred();
	let awaited = 4;
	io.nix.build = async (_top, attr, link) => {
		links.add(link);
		const name = attr.split(".").at(-1) as string;
		const done = new Promise<void>((resolve) => finish.set(name, resolve));
		if (finish.size === awaited) started.resolve();
		await done;
		return [`${STORE}/${name.repeat(32)}-${name}`];
	};
	io.nix.closure = async () => [];
	const pushed = push(dir, io);
	await started.promise;
	expect([...finish.keys()]).toEqual(["a", "b", "c", "d"]);
	// Each build that ends starts the next one listed, so the first four finish last to first.
	awaited = 6;
	started = deferred();
	for (const name of ["d", "c"]) finish.get(name)?.();
	await started.promise;
	for (const name of ["f", "e", "b", "a"]) finish.get(name)?.();
	expect(await pushed).toEqual(names.map((name) => `${STORE}/${name.repeat(32)}-${name}`));
	expect(links.size).toBe(6);
});

test("a failed build stops its siblings, starts no other, and leaves the work directory only once they end", async () => {
	const { dir, fake, io } = setup({
		manifest: `[repo]\ncache = ["devShells.default", "packages.bad", "packages.c", "packages.d", "packages.never"]\n`,
	});
	const log: string[] = [];
	const running = deferred();
	const stopped = deferred();
	const exit = deferred();
	let work = "";
	/** Runs until aborted, then exits only once the test lets it, as a terminated `nix` does. */
	const untilAborted = async (attr: string, link: string, signal: AbortSignal): Promise<never> => {
		log.push(`start ${attr}`);
		work = dirname(link);
		if (log.length === 3) running.resolve();
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
		log.push(`stop ${attr}`);
		if (log.length === 6) stopped.resolve();
		await exit.promise;
		throw new Error("terminated");
	};
	io.nix.develop = (_top, attr, link, signal) => untilAborted(attr, link, signal);
	io.nix.build = async (_top, attr, link, signal) => {
		if (!attr.endsWith(".bad")) return untilAborted(attr, link, signal);
		await running.promise;
		throw new Error("bad does not build");
	};
	let settled = false;
	const pushed = push(dir, io).finally(() => {
		settled = true;
	});
	pushed.catch(() => {});
	await stopped.promise;
	await new Promise((done) => setTimeout(done, 0));
	expect(settled).toBe(false);
	expect(existsSync(work)).toBe(true);
	exit.resolve();
	await expect(pushed).rejects.toThrow("bad does not build");
	expect(existsSync(work)).toBe(false);
	expect(log.some((line) => line.includes("never"))).toBe(false);
	expect(fake.requests).toEqual(["GET token"]);
});

test.skipIf(process.platform === "win32")(
	"aborting a real build terminates nix and settles once it exits",
	async () => {
		const bin = tempDir();
		// A nix that, once terminated, still takes a step before it exits.
		writeFileSync(
			join(bin, "nix"),
			`#!/bin/sh\ntrap 'echo exited > "${bin}/exited"; exit 1' TERM\necho $$ > "${bin}/pid.new"\nmv "${bin}/pid.new" "${bin}/started"\nwhile :; do sleep 0.01; done\n`,
			{ mode: 0o755 },
		);
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		try {
			const abort = new AbortController();
			const started = deferred();
			const watcher = watch(bin, (_event, name) => {
				if (name === "started") started.resolve();
			});
			const built = realNix.build(bin, "packages.x.default", join(bin, "root"), abort.signal);
			built.catch(() => {});
			await started.promise;
			watcher.close();
			abort.abort();
			await expect(built).rejects.toThrow("exited with 1");
			expect(existsSync(join(bin, "exited"))).toBe(true);
		} finally {
			process.env.PATH = path;
		}
	},
);

test("a tag push uploads every path the release lacks, even those the CI cache holds, and refreshes none", async () => {
	const { dir, fake, io } = setup({ claims: { ref: "refs/tags/v1" } });
	for (const path of Object.values(PATHS)) fake.held["public-ci"].add(hashOf(path));
	await push(dir, io);
	expect(fake.requests.filter((r) => r.startsWith("POST"))).toEqual([
		"POST /push/missing public-release 4",
		"POST /push/upload public-release 4",
		...Array(4).fill("POST /push/narinfo public-release 1"),
	]);
	expect(fake.held["public-release"].size).toBe(4);
});

test("a private push writes only nix-private and names no reused path", async () => {
	const { dir, fake, io } = setup({ claims: { repository_visibility: "private" } });
	fake.held["public-release"].add(hashOf(PATHS.c));
	await push(dir, io);
	expect(fake.requests.filter((r) => r.startsWith("POST"))).toEqual([
		"POST /push/missing private 4",
		"POST /push/upload private 3",
		...Array(3).fill("POST /push/narinfo private 1"),
	]);
});

test("given store paths, a push builds nothing and publishes their closures, quest.toml's cache aside", async () => {
	const { fake, io, nixLog } = setup({ claims: { repository_visibility: "private" } });
	// Run outside any Git checkout: store paths need no quest.toml.
	expect(await push(tempDir(), io, [PATHS.a, PATHS.a])).toEqual([PATHS.a]);
	// A's closure is A, B, and C; the shell, which only the manifest names, stays out.
	expect(nixLog.filter((line) => !line.startsWith("dump"))).toEqual([]);
	expect(fake.requests.filter((r) => r.startsWith("POST"))).toEqual([
		"POST /push/missing private 3",
		"POST /push/upload private 3",
		...Array(3).fill("POST /push/narinfo private 1"),
	]);

	// Store paths only, refused before any request, without reading quest.toml.
	const bad = setup({ manifest: '[repo]\nmerge = "main"\n' });
	await expect(push(bad.dir, bad.io, [PATHS.a, "./result"])).rejects.toThrow(
		"quest cache push takes only store paths, such as /nix/store/<hash>-<name>: ./result",
	);
	expect(bad.fake.requests).toEqual([]);
});

test("a push fails before building without a token, and with Kixel Quest's reason when it refuses", async () => {
	const bare = setup();
	bare.io.env = {};
	await expect(push(bare.dir, bare.io)).rejects.toThrow(
		/ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN are unset: .*permissions: id-token: write.*audience kixel\.quest/,
	);
	expect(bare.nixLog).toEqual([]);

	const pr = setup({ claims: { ref: "refs/pull/1/merge" } });
	pr.fake.refuse = { status: 403, body: { error: "Only a protected main or v* tag run pushes to the Nix cache." } };
	await expect(push(pr.dir, pr.io)).rejects.toThrow(
		"Kixel Quest answered 403 to POST /push/missing: Only a protected main or v* tag run pushes to the Nix cache.",
	);

	const none = setup({ manifest: '[repo]\nmerge = "main"\n' });
	await expect(push(none.dir, none.io)).rejects.toThrow("[repo] cache lists no flake outputs");
	expect(none.fake.requests).toEqual([]);
});

test("a reused path the cache no longer holds fails the push, naming it", async () => {
	const { dir, fake, io } = setup();
	for (const path of Object.values(PATHS)) fake.held["public-ci"].add(hashOf(path));
	const fetch = io.fetch;
	// Expired between the question and the refresh.
	io.fetch = async (url, init) => {
		const answer = await fetch(url, init);
		if (url.endsWith("/push/missing")) fake.held["public-ci"].delete(hashOf(PATHS.b));
		return answer;
	};
	await expect(push(dir, io)).rejects.toThrow(
		`Kixel Quest answered 409 to POST /push/refresh: The cache no longer holds these paths; push them anew.\n  ${hashOf(PATHS.b)}`,
	);
});

test("a failed dump waits for its aborted sibling before removing the work directory", async () => {
	const { dir, io } = setup();
	const started = deferred();
	const stopping = deferred();
	const exit = deferred();
	io.nix.dump = async function* (path, signal) {
		if (path === PATHS.a) {
			await started.promise;
			throw new Error("broken dump");
		}
		started.resolve();
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
		stopping.resolve();
		await exit.promise;
		signal.throwIfAborted();
		yield Buffer.alloc(0);
	};
	const pushed = push(dir, io);
	await stopping.promise;
	expect(readdirSync(io.env.RUNNER_TEMP!)).toHaveLength(1);
	exit.resolve();
	await expect(pushed).rejects.toThrow("broken dump");
	expect(readdirSync(io.env.RUNNER_TEMP!)).toEqual([]);
});

test("a NAR other than the one Nix recorded fails the push before any upload", async () => {
	const { dir, fake, io } = setup({ corrupt: true });
	await expect(push(dir, io)).rejects.toThrow(/^the NAR of \/nix\/store\/.* but Nix recorded/);
	expect(fake.requests.filter((r) => r.startsWith("PUT") || r.includes("upload"))).toEqual([]);
});

test("a 500 from Kixel Quest and an R2 429, 500 or 503 are sent again at most twice, nothing else", async () => {
	const ok = setup();
	// Only A is uploaded, so one upload takes both failures.
	for (const path of [PATHS.b, PATHS.c, PATHS.shell]) ok.fake.held["public-ci"].add(hashOf(path));
	ok.fake.fail.set("PUT", [429, 500]);
	ok.fake.fail.set("POST /push/narinfo", [500]);
	await push(ok.dir, ok.io);
	expect(ok.fake.sleeps).toEqual([RESEND_DELAYS[0], RESEND_DELAYS[1], RESEND_DELAYS[0]]);
	expect(ok.fake.held["public-ci"].size).toBe(4);
	expect(ok.fake.sleeps[0]).toBeGreaterThanOrEqual(1000);

	const down = setup();
	down.fake.fail.set("POST /push/missing", [500, 500, 500]);
	await expect(push(down.dir, down.io)).rejects.toThrow(
		"Kixel Quest answered 500 to POST /push/missing: Storage failed partway; send the same request again.",
	);
	expect(down.fake.requests.filter((r) => r.startsWith("POST"))).toHaveLength(3);

	const bad = setup();
	bad.fake.fail.set("POST /push/missing", [400]);
	await expect(push(bad.dir, bad.io)).rejects.toThrow("Kixel Quest answered 400 to POST /push/missing");
	expect(bad.fake.sleeps).toEqual([]);

	const r2 = setup();
	for (const path of [PATHS.b, PATHS.c, PATHS.shell]) r2.fake.held["public-ci"].add(hashOf(path));
	r2.fake.fail.set("PUT", [503, 503, 503]);
	await expect(push(r2.dir, r2.io)).rejects.toThrow(/^R2 answered 503 to the upload of nar\//);
	const forbidden = setup();
	forbidden.fake.fail.set("PUT", [403]);
	await expect(push(forbidden.dir, forbidden.io)).rejects.toThrow(/^R2 answered 403/);
	expect(forbidden.fake.sleeps).toEqual([]);
});

test("a refresh batch Kixel Quest refuses aborts its sibling in flight or waiting to send again", async () => {
	for (const sibling of ["in flight", "waiting"] as const) {
		const { dir, fake, io } = setup();
		// 150 reused paths, so the refresh sends two batches side by side.
		const many = Array.from({ length: 150 }, (_, i) => `${STORE}/${String(i).padStart(32, "0")}-p${i}`);
		for (const path of many) fake.held["public-ci"].add(hashOf(path));
		const nar = `sha256:${nix32(sha256(""))}`;
		io.nix.closure = async () =>
			many.map((path) => ({ path, narHash: nar, narSize: 0, references: [], deriver: null, ca: null }));
		const first = many.slice(0, 100).map(hashOf);
		let refusal: () => void = () => {};
		const refused = new Promise<void>((done) => {
			refusal = done;
		});
		const aborted: string[] = [];
		// A clock that never reaches a resend's delay, so only an abort ends the wait.
		io.sleep = (ms, signal) => {
			fake.sleeps.push(ms);
			refusal();
			return new Promise((_, reject) =>
				signal?.addEventListener("abort", () => {
					aborted.push("sleep");
					reject(signal.reason);
				}),
			);
		};
		const fetch = io.fetch;
		io.fetch = async (url, init) => {
			if (!url.endsWith("/push/refresh")) return fetch(url, init);
			const hashes = (JSON.parse(String(init.body)) as { hashes: string[] }).hashes;
			fake.requests.push(`POST /push/refresh ${hashes.length}`);
			if (hashes[0] === first[0]) {
				if (sibling === "waiting") return Response.json({ error: "GitHub is down." }, { status: 503 });
				refusal();
				return new Promise((_, reject) =>
					init.signal?.addEventListener("abort", () => {
						aborted.push("fetch");
						reject(init.signal?.reason);
					}),
				);
			}
			await refused;
			return Response.json({ error: "The cache no longer holds these paths; push them anew." }, { status: 409 });
		};
		await expect(push(dir, io)).rejects.toThrow("Kixel Quest answered 409 to POST /push/refresh");
		expect(aborted).toEqual([sibling === "waiting" ? "sleep" : "fetch"]);
		// Let the aborted sibling settle, then check neither batch sent anything after the refusal.
		await new Promise((done) => setTimeout(done, 0));
		expect(fake.requests.filter((r) => r.startsWith("POST /push/refresh"))).toEqual([
			"POST /push/refresh 100",
			"POST /push/refresh 50",
		]);
		expect(fake.sleeps).toEqual(sibling === "waiting" ? [RESEND_DELAYS[0]] : []);
	}
});
