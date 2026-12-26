// `quest cache push`: build the flake outputs quest.toml's `[repo] cache` lists, or take the store paths a job built,
// and publish the store paths Kixel Quest's Nix cache lacks through its push exchange (packages/cache/src/nix.ts), holding no R2 key and no signing key.
// The job's GitHub Actions OIDC token authorizes each request, each NAR goes straight to R2 through a presigned URL,
// and the Worker signs and stores each narinfo, then keeps the paths a public `main` build reused at least another 23 days.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, openAsBlob, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress } from "node:zlib";
import { InputError } from "@kixel-ai/quest-core/forge";
import { OIDC_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";
import { git } from "../sys/git";
import { actionsToken, noTokenRequest, tokenRequest } from "../telemetry/actions-token";
import { NIX_CACHE, rootManifest } from "./manifest";

/** The bucket a push writes, as Kixel Quest names it. */
export type Cache = "public-release" | "public-ci" | "private";

/** A store path's metadata, as Nix's `path-info` reports it and a narinfo carries it. */
interface PathInfo {
	path: string;
	/** `sha256:` and the NAR's SHA-256 in Nix's base 32. */
	narHash: string;
	narSize: number;
	/** Full store paths. */
	references: string[];
	/** The full path of the derivation that built it, if known. */
	deriver: string | null;
	ca: string | null;
}

/** The Nix commands a push runs. Aborting a build's `signal` ends it, and it settles only once it has stopped. */
export interface Nix {
	/** The system Nix builds for, such as `x86_64-linux`. */
	system(): Promise<string>;
	/** Builds `attr` of the flake at `top`, rooting each output under `link`, and returns the output paths. */
	build(top: string, attr: string, link: string, signal: AbortSignal): Promise<string[]>;
	/** Builds the dev shell `attr` of the flake at `top` into the profile `profile`, and returns its store path. */
	develop(top: string, attr: string, profile: string, signal: AbortSignal): Promise<string>;
	/** Every path in the closure of `paths`. */
	closure(paths: string[]): Promise<PathInfo[]>;
	/** `path`'s NAR, which throws once its bytes end if Nix failed to write all of them. */
	dump(path: string): AsyncIterable<Uint8Array>;
}

/** What a push runs with. */
export interface PushIO {
	env: NodeJS.ProcessEnv;
	stderr(text: string): void;
	fetch(url: string, init: RequestInit): Promise<Response>;
	/** Waits before a request is sent again, rejecting once `signal` aborts. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	now(): number;
	nix: Nix;
}

/** Waits before each resend, after the first answer and after the second. */
export const RESEND_DELAYS = [1000, 5000];

/**
 * Store path hashes per `/push/missing` or `/push/refresh`. The Worker makes up to four R2 calls per path (each
 * resent up to twice after an R2 `429`, `500`, or `503`), six at a time and about a second each, so without resends a batch of 100 answers in about a minute, well inside Bun's five-minute fetch
 * timeout, where its bound of 1000 took longer.
 */
const HASH_BATCH = 100;

/** Hash batches in flight at once, each a separate Worker request with its own six R2 connections. */
const QUERIES = 6;

/** Paths per round of dumps, presigned uploads, and narinfos, each round ending well inside an upload URL's hour. */
const ROUND = 32;

/** The most narinfo bytes per `/push/narinfo`, under the Worker's 1 MiB request bound. */
const NARINFO_BYTES = 512 * 1024;

/** Flake outputs evaluated and built at once, one per core of GitHub's four-core runners. */
const BUILDS = 4;

/** Dumps and uploads in flight at once. */
const DUMPS = 4;
const UPLOADS = 8;

/** Nix's base-32 digits, in order. */
const DIGITS = "0123456789abcdfghijklmnpqrsvwxyz";

/** `bytes` in Nix's base 32, as `nix hash convert --to nix32` writes a hash. */
export function nix32(bytes: Uint8Array): string {
	let text = "";
	// Nix writes the last 5-bit group first, each group's bits little-endian across bytes.
	for (let n = Math.ceil((bytes.length * 8) / 5) - 1; n >= 0; n--) {
		const bit = n * 5;
		const i = bit >> 3;
		const j = bit & 7;
		const value = ((bytes[i] ?? 0) >> j) | ((bytes[i + 1] ?? 0) << (8 - j));
		text += DIGITS[value & 0x1f];
	}
	return text;
}

/** A SHA-256 as Nix's JSON writes it, SRI or `sha256:` in base 32 or hex, as `sha256:` and base 32. */
function narHash(text: string): string {
	const sri = /^sha256-([A-Za-z0-9+/]{43}=)$/.exec(text)?.[1];
	if (sri !== undefined) return `sha256:${nix32(Buffer.from(sri, "base64"))}`;
	const hex = /^sha256:([0-9a-f]{64})$/.exec(text)?.[1];
	if (hex !== undefined) return `sha256:${nix32(Buffer.from(hex, "hex"))}`;
	if (/^sha256:[0-9a-df-np-sv-z]{52}$/.test(text)) return text;
	throw new Error(`nix path-info reported a NarHash quest cannot read: ${text}`);
}

/** The closure `nix path-info --json` reports: an object from each store path to its metadata. */
export function parsePathInfo(json: string): PathInfo[] {
	const value: unknown = JSON.parse(json);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("nix path-info --json printed no object of store paths");
	return Object.entries(value as Record<string, unknown>).map(([path, entry]) => {
		const info = entry as Record<string, unknown> | null;
		if (!path.startsWith("/nix/store/") || info === null || typeof info !== "object")
			throw new Error(`nix path-info reported no valid path for ${path}`);
		const { narSize, references, deriver, ca } = info;
		if (
			typeof info.narHash !== "string" ||
			typeof narSize !== "number" ||
			!Array.isArray(references) ||
			!references.every((ref) => typeof ref === "string" && ref.startsWith("/nix/store/")) ||
			(deriver !== null && deriver !== undefined && typeof deriver !== "string") ||
			(ca !== null && ca !== undefined && typeof ca !== "string")
		)
			throw new Error(`nix path-info reported metadata quest cannot read for ${path}`);
		return {
			path,
			narHash: narHash(info.narHash),
			narSize,
			references: references as string[],
			deriver: deriver ?? null,
			ca: ca ?? null,
		};
	});
}

/** A store path's hash part, which names its narinfo. */
const hashOf = (path: string) => basename(path).slice(0, 32);

/** `infos` with every path after the paths it references, so a narinfo never names a reference the cache lacks yet. */
function referencesFirst(infos: PathInfo[]): PathInfo[] {
	const byPath = new Map(infos.map((info) => [info.path, info]));
	const done = new Set<string>();
	const order: PathInfo[] = [];
	const visit = (info: PathInfo) => {
		if (done.has(info.path)) return;
		done.add(info.path);
		for (const ref of info.references) {
			const next = byPath.get(ref);
			if (next !== undefined) visit(next);
		}
		order.push(info);
	};
	for (const info of infos) visit(info);
	return order;
}

/** A NAR dumped and compressed into a file, ready to upload, and the narinfo naming it. */
interface Dumped {
	info: PathInfo;
	key: string;
	file: string;
	narinfo: string;
}

/** Dumps `info`'s NAR, compressed with zstd, into `dir`, checking it against the size and hash Nix recorded. */
async function dump(nix: Nix, info: PathInfo, dir: string): Promise<Dumped> {
	const file = join(dir, `${hashOf(info.path)}.nar.zst`);
	const nar = createHash("sha256");
	const compressed = createHash("sha256");
	let narSize = 0;
	let fileSize = 0;
	await pipeline(
		nix.dump(info.path),
		async function* (chunks: AsyncIterable<Uint8Array>) {
			for await (const chunk of chunks) {
				nar.update(chunk);
				narSize += chunk.length;
				yield chunk;
			}
		},
		createZstdCompress(),
		async function* (chunks: AsyncIterable<Uint8Array>) {
			for await (const chunk of chunks) {
				compressed.update(chunk);
				fileSize += chunk.length;
				yield chunk;
			}
		},
		createWriteStream(file),
	);
	const hash = `sha256:${nix32(nar.digest())}`;
	if (narSize !== info.narSize || hash !== info.narHash)
		throw new Error(
			`the NAR of ${info.path} is ${narSize} bytes hashing to ${hash}, but Nix recorded ${info.narSize} bytes and ${info.narHash}`,
		);
	const fileHash = nix32(compressed.digest());
	const key = `nar/${fileHash}.nar.zst`;
	const narinfo = [
		`StorePath: ${info.path}`,
		`URL: ${key}`,
		"Compression: zstd",
		`FileHash: sha256:${fileHash}`,
		`FileSize: ${fileSize}`,
		`NarHash: ${info.narHash}`,
		`NarSize: ${info.narSize}`,
		`References: ${info.references.map((ref) => basename(ref)).join(" ")}`,
		...(info.deriver === null ? [] : [`Deriver: ${basename(info.deriver)}`]),
		...(info.ca === null ? [] : [`CA: ${info.ca}`]),
		"",
	].join("\n");
	return { info, key, file, narinfo };
}

/**
 * Runs `work` over `items`, at most `limit` at once, in order. The first failure aborts the signal every item got,
 * starts no other item, and throws at once without waiting for the rest to settle.
 */
async function each<T, R>(items: T[], limit: number, work: (item: T, signal: AbortSignal) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	const abort = new AbortController();
	let next = 0;
	const worker = async () => {
		while (!abort.signal.aborted && next < items.length) {
			const i = next++;
			try {
				out[i] = await work(items[i] as T, abort.signal);
			} catch (error) {
				// Only the first failure aborts, and every worker throws it, whichever rejects first.
				if (!abort.signal.aborted) abort.abort(error);
				throw abort.signal.reason;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

/** `items` in consecutive slices of at most `size`. */
function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/**
 * Sends `send()` again, at most twice, while `again` holds for its answer, waiting {@link RESEND_DELAYS} before each,
 * and returns the last answer. Once `signal` aborts, it waits and sends no more.
 */
async function resend(
	io: PushIO,
	send: () => Promise<Response>,
	again: (status: number) => boolean,
	signal?: AbortSignal,
) {
	let response = await send();
	for (const delay of RESEND_DELAYS) {
		if (!again(response.status)) break;
		await response.body?.cancel();
		await io.sleep(delay, signal);
		signal?.throwIfAborted();
		response = await send();
	}
	return response;
}

/** A GitHub Actions OIDC token for the audience Kixel Quest checks, asked for again shortly before it expires. */
class Token {
	private value: string | null = null;
	private expires = 0;
	/** The renewal in flight, shared by concurrent callers so one batch's request is the only one made. */
	private renewal: Promise<string> | null = null;
	/** The claims of the first token, which say which cache the job writes. */
	claims: { visibility: string; ref: string } = { visibility: "", ref: "" };

	private constructor(
		private readonly io: PushIO,
		private readonly request: { url: string; bearer: string },
	) {}

	/** The job's token source, failing before anything is built when the job cannot ask GitHub for one. */
	static async open(io: PushIO): Promise<Token> {
		const request = tokenRequest(io.env);
		if (request === null) throw new Error(noTokenRequest("quest cache push", OIDC_AUDIENCE));
		const token = new Token(io, request);
		await token.get();
		return token;
	}

	async get(): Promise<string> {
		// A minute's margin, so a token never expires between this and the Worker's check.
		if (this.value !== null && this.expires - this.io.now() > 60_000) return this.value;
		this.renewal ??= this.renew().finally(() => {
			this.renewal = null;
		});
		return this.renewal;
	}

	private async renew(): Promise<string> {
		const value = await actionsToken(this.request, OIDC_AUDIENCE, this.io.fetch);
		// Read only to pick the cache and when to ask again; Kixel Quest verifies the token.
		const claims = JSON.parse(Buffer.from(value.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<
			string,
			unknown
		>;
		if (this.value === null)
			this.claims = { visibility: String(claims.repository_visibility), ref: String(claims.ref) };
		this.value = value;
		this.expires = Number(claims.exp) * 1000;
		return value;
	}
}

/**
 * Selects `private` for private or internal repositories. The cache Worker routes it to the owner's bucket.
 * Public tags select `public-release` and public branches select `public-ci`.
 */
export function targetCache(claims: { visibility: string; ref: string }): Cache {
	if (claims.visibility !== "public") return "private";
	return claims.ref.startsWith("refs/tags/") ? "public-release" : "public-ci";
}

/** An answer Kixel Quest refused, read as the error it names, and what it lists. */
async function refusal(path: string, response: Response): Promise<Error> {
	const text = await response.text();
	let reason = text.trim();
	try {
		const body = JSON.parse(text) as { error?: unknown; missing?: unknown; conflicts?: unknown };
		if (typeof body.error === "string") reason = body.error;
		for (const list of [body.missing, body.conflicts])
			if (Array.isArray(list) && list.length > 0) reason += `\n  ${list.join("\n  ")}`;
	} catch {}
	return new Error(`Kixel Quest answered ${response.status} to POST ${path}: ${reason}`);
}

/**
 * Posts `body` to Kixel Quest's `path`, sending it again on a 500, or a 503 when it could not read GitHub, and returns
 * the JSON answer. Aborting `signal` cancels the request and any wait to send it again.
 */
async function post(
	io: PushIO,
	token: Token,
	path: string,
	body: unknown,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const text = JSON.stringify(body);
	const response = await resend(
		io,
		async () =>
			io.fetch(`${NIX_CACHE}${path}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${await token.get()}`, "Content-Type": "application/json" },
				body: text,
				signal,
			}),
		(status) => status === 500 || status === 503,
		signal,
	);
	if (!response.ok) throw await refusal(path, response);
	return (await response.json()) as Record<string, unknown>;
}

/** Uploads each dumped NAR through the URL Kixel Quest presigns for it. */
async function upload(io: PushIO, token: Token, cache: Cache, dumped: Dumped[]): Promise<void> {
	const keys = [...new Set(dumped.map((nar) => nar.key))];
	const answer = await post(io, token, "/push/upload", { cache, nars: keys });
	const uploads = answer.uploads as Record<string, { url: string; headers: Record<string, string> }> | undefined;
	const files = new Map(dumped.map((nar) => [nar.key, nar.file]));
	await each(keys, UPLOADS, async (key, signal) => {
		const target = uploads?.[key];
		if (target === undefined) throw new Error(`Kixel Quest presigned no upload for ${key}`);
		// The first delay covers R2's one-second same-key write window.
		const response = await resend(
			io,
			async () =>
				io.fetch(target.url, {
					method: "PUT",
					headers: target.headers,
					body: await openAsBlob(files.get(key) as string),
					signal,
				}),
			(status) => status === 429 || status === 500 || status === 503,
			signal,
		);
		const text = await response.text();
		if (!response.ok) throw new Error(`R2 answered ${response.status} to the upload of ${key}: ${text.trim()}`);
	});
}

/**
 * Has Kixel Quest sign and store each dumped path's narinfo, in batches under its request bound. The Worker stores a
 * batch's narinfos in parallel, so a path referencing another in the batch starts the next one: no narinfo is stored
 * before its references', and a failed batch stops the push before any path referencing it.
 */
async function narinfos(io: PushIO, token: Token, cache: Cache, dumped: Dumped[]): Promise<void> {
	let batch: string[] = [];
	const paths = new Set<string>();
	let bytes = 0;
	const flush = async () => {
		if (batch.length > 0) await post(io, token, "/push/narinfo", { cache, narinfos: batch });
		batch = [];
		paths.clear();
		bytes = 0;
	};
	for (const { info, narinfo } of dumped) {
		if (bytes + narinfo.length > NARINFO_BYTES || info.references.some((ref) => paths.has(ref))) await flush();
		batch.push(narinfo);
		paths.add(info.path);
		bytes += narinfo.length;
	}
	await flush();
}

/** The hash part of each path in `hashes` Kixel Quest's `cache` lacks. */
async function lacking(io: PushIO, token: Token, cache: Cache, hashes: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	await each(chunks(hashes, HASH_BATCH), QUERIES, async (batch, signal) => {
		const answer = await post(io, token, "/push/missing", { cache, hashes: batch }, signal);
		if (!Array.isArray(answer.missing)) throw new Error("Kixel Quest's /push/missing answer lists no missing paths");
		for (const hash of answer.missing) out.add(String(hash));
	});
	return out;
}

/** Keeps each reused path in nix-public-ci at least another 23 days, and counts how many only a release holds. */
async function refresh(io: PushIO, token: Token, hashes: string[]): Promise<{ refreshed: number; release: number }> {
	const counts = { refreshed: 0, release: 0 };
	await each(chunks(hashes, HASH_BATCH), QUERIES, async (batch, signal) => {
		const answer = (await post(io, token, "/push/refresh", { hashes: batch }, signal)).hashes as Record<
			string,
			unknown
		>;
		for (const hash of batch) {
			const outcome = answer?.[hash];
			if (outcome !== "refreshed" && outcome !== "release")
				throw new Error(`Kixel Quest's /push/refresh answered ${String(outcome)} for ${hash}`);
			counts[outcome]++;
		}
	});
	return counts;
}

/** The flake attribute an entry of `[repo] cache` names on `system`: `devShells.default` is `devShells.<system>.default`. */
export function flakeAttribute(entry: string, system: string): string {
	const [kind, ...rest] = entry.split(".");
	return [kind, system, ...rest].join(".");
}

/** The flake outputs `[repo] cache` lists in the repository holding `root`, and that repository's top. */
function manifestOutputs(root: string): { top: string; outputs: string[] } {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const outputs = rootManifest(top)?.repo.cache ?? [];
	if (outputs.length === 0)
		throw new InputError(
			"quest.toml's [repo] cache lists no flake outputs to publish, such as devShells.default or packages.default",
		);
	return { top, outputs };
}

/**
 * Builds `outputs` for this host's system, at most {@link BUILDS} at once, each rooted under `work`, and returns their
 * store paths in the order listed. The first failure stops the other builds, and it throws once all have ended, so
 * none writes a root into `work` after the caller removes it.
 */
async function buildOutputs(io: PushIO, top: string, outputs: string[], work: string): Promise<string[]> {
	const system = await io.nix.system();
	const builds: Promise<string[]>[] = [];
	const build = async (entry: string, link: string, signal: AbortSignal) => {
		const attr = flakeAttribute(entry, system);
		io.stderr(`quest: building ${attr}\n`);
		return entry.split(".")[0] === "devShells"
			? [await io.nix.develop(top, attr, link, signal)]
			: io.nix.build(top, attr, link, signal);
	};
	try {
		const roots = await each([...outputs.entries()], BUILDS, ([i, entry], signal) => {
			// Rooted in the work directory, so a garbage collection while the push runs keeps them.
			const running = build(entry, join(work, `root-${i}`), signal);
			builds.push(running);
			return running;
		});
		return roots.flat();
	} finally {
		await Promise.allSettled(builds);
	}
}

/**
 * Publishes the closures of `paths`, store paths the job built and keeps rooted, or without any, builds and publishes
 * the `[repo] cache` outputs of the repository holding `root`. Returns each distinct store path it published the
 * closure of, in the order given or listed, whether or not the cache already held it.
 */
export async function push(root: string, io: PushIO, paths: string[] = []): Promise<string[]> {
	const bad = paths.filter((path) => !/^\/nix\/store\/[0-9a-z]{32}-[^/]+$/.test(path));
	if (bad.length > 0)
		throw new InputError(`quest cache push takes only store paths, such as /nix/store/<hash>-<name>: ${bad.join(" ")}`);
	const manifest = paths.length > 0 ? null : manifestOutputs(root);
	const token = await Token.open(io);
	const cache = targetCache(token.claims);

	const work = mkdtempSync(join(io.env.RUNNER_TEMP || tmpdir(), "quest-cache-"));
	try {
		const roots = manifest === null ? paths : await buildOutputs(io, manifest.top, manifest.outputs, work);
		const closure = await io.nix.closure(roots);
		const missing = await lacking(
			io,
			token,
			cache,
			closure.map((info) => hashOf(info.path)),
		);
		const pending = referencesFirst(closure.filter((info) => missing.has(hashOf(info.path))));
		io.stderr(`quest: ${closure.length} paths in the closure, ${pending.length} for ${cache} to upload\n`);

		let uploaded = 0;
		for (const round of chunks(pending, ROUND)) {
			const dumped = await each(round, DUMPS, (info) => dump(io.nix, info, work));
			await upload(io, token, cache, dumped);
			await narinfos(io, token, cache, dumped);
			for (const nar of dumped) rmSync(nar.file, { force: true });
			uploaded += round.length;
			io.stderr(`quest: uploaded ${uploaded} of ${pending.length} paths\n`);
		}

		// Only nix-public-ci expires: a release keeps every path, and a private push leaves the rest to public pushes.
		if (cache === "public-ci" && missing.size < closure.length) {
			const reused = closure.map((info) => hashOf(info.path)).filter((hash) => !missing.has(hash));
			const { refreshed, release } = await refresh(io, token, reused);
			io.stderr(`quest: kept ${refreshed} reused paths, ${release} held by a release\n`);
		}
		io.stderr(`quest: pushed ${pending.length} paths to ${cache}\n`);
		return [...new Set(roots)];
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/**
 * Runs `nix` with `args` from `cwd`, its log on this process's stderr, and returns what it printed. Aborting `signal`
 * terminates it, and the promise still settles only once it has exited.
 */
function nix(args: string[], cwd?: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("nix", args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
		let out = "";
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			out += text;
		});
		const stop = () => child.kill();
		signal?.addEventListener("abort", stop, { once: true });
		child.on("error", reject);
		child.on("close", (code) => {
			signal?.removeEventListener("abort", stop);
			if (code === 0) resolve(out);
			else reject(new Error(`nix ${args.join(" ")} exited with ${code}`));
		});
	});
}

/** Builds side by side only contend for the flake's one evaluation cache, logging an error each time it is locked. */
const NO_EVAL_CACHE = "--no-eval-cache";

/** The Nix on PATH. */
export const realNix: Nix = {
	system: async () => (await nix(["eval", "--impure", "--raw", "--expr", "builtins.currentSystem"])).trim(),
	build: async (top, attr, link, signal) =>
		(await nix(["build", NO_EVAL_CACHE, "--print-out-paths", "--out-link", link, `.#${attr}`], top, signal))
			.split("\n")
			.filter(Boolean),
	develop: async (top, attr, profile, signal) => {
		await nix(["develop", NO_EVAL_CACHE, "--profile", profile, `.#${attr}`, "--command", "true"], top, signal);
		return realpathSync(profile);
	},
	closure: async (paths) => parsePathInfo(await nix(["path-info", "--recursive", "--json", ...paths])),
	dump: async function* (path) {
		const child = spawn("nix", ["store", "dump-path", path], { stdio: ["ignore", "pipe", "inherit"] });
		const closed = new Promise<number | null>((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		try {
			yield* child.stdout;
		} finally {
			// A consumer that stopped early, such as on a failed write, leaves nothing running.
			if (child.exitCode === null) child.kill();
		}
		const code = await closed;
		if (code !== 0) throw new Error(`nix store dump-path ${path} exited with ${code}`);
	},
};
