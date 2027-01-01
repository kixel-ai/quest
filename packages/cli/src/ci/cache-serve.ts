// A host's HTTP task cache. One server owns the directory and keeps the lookup metadata in memory.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { InputError } from "@kixel-ai/quest-core/forge";
import { boundedBytes, json } from "@kixel-ai/quest-protocol/http";
import {
	DIGEST,
	parseTaskLookup,
	parseTaskResult,
	parseTaskUpload,
	TASK_LOOKUP_BODY_LIMIT,
	TASK_UPLOAD_LIMIT,
	type TaskLookup,
	type TaskResult,
	type TaskScope,
	type TaskUnit,
	type TaskUpload,
	type TaskVisibility,
	taskObjectPath,
} from "@kixel-ai/quest-protocol/task-cache";
import { interrupts } from "../sys/interrupt";
import { acquire, replace, unlock } from "../sys/state-io";
import { bearerToken } from "./task-cache-remote";

// As in program.ts, importing all Bun globals would change the type of every fetch mock in the CLI.
declare const Bun: {
	file(path: string): Blob;
	serve(options: {
		hostname: string;
		port: number;
		development: false;
		maxRequestBodySize: number;
		fetch(request: Request): Promise<Response>;
		error(error: NodeJS.ErrnoException): Response;
	}): { url: URL; stop(): Promise<void> };
};

/** One listener and its shared pass store. */
export interface CacheOptions {
	listen: string;
	dir?: string;
	maxBytes: number;
	readTokenFile?: string;
	writeTokenFile?: string;
}

const hash = (text: string) => createHash("sha256").update(text).digest();

function address(listen: string) {
	const match = /^(\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9.-]+):(\d+)$/.exec(listen);
	if (!match || !URL.canParse(`http://${listen}`)) throw new InputError("--listen needs host:port or [IPv6]:port");
	const host = new URL(`http://${listen}`).hostname.replace(/^\[|\]$/g, "");
	return { hostname: host === "localhost" ? "127.0.0.1" : host, port: Number(match[2]) };
}

function token(path: string | undefined) {
	return path === undefined ? null : hash(bearerToken(path, readFileSync(path, "utf8").trim()));
}

function access(header: string | null, read: Buffer | null, write: Buffer | null) {
	if (header === null) return "anonymous";
	const bearer = /^Bearer (\S+)$/.exec(header)?.[1];
	if (!bearer) return "invalid";
	const presented = hash(bearer);
	const reader = read && timingSafeEqual(presented, read);
	const writer = write && timingSafeEqual(presented, write);
	return writer ? "write" : reader ? "read" : "invalid";
}

/** The same scoped object as on B2, with only its opaque digest exposed in the URL or filesystem. */
function key(visibility: TaskVisibility, scope: TaskScope, unit: TaskUnit): string {
	return hash(taskObjectPath(visibility, scope, unit)).toString("hex");
}

interface Entry {
	size: number;
	seconds: number;
}

const PASS = /^(public|private)-[a-f0-9]{64}$/;

function store(dir: string, limit: number, warn: (line: string) => void) {
	// Map order breaks ties even when many requests arrive in the same filesystem clock tick.
	const entries = new Map<string, Entry>();
	let bytes = 0;
	const forget = (file: string) => {
		bytes -= entries.get(file)?.size ?? 0;
		entries.delete(file);
	};
	const remember = (file: string, entry: Entry) => {
		forget(file);
		// A valid upload can exceed a small store's entire budget. Evict just that pass immediately
		// after publication, since rejecting the upload would fail the writer's test run.
		if (entry.size > limit) {
			unlinkSync(file);
			return;
		}
		bytes += entry.size;
		entries.set(file, entry);
	};
	const evict = () => {
		for (const file of entries.keys()) {
			if (bytes <= limit) break;
			rmSync(file, { force: true });
			forget(file);
		}
	};
	const files = [];
	for (const name of readdirSync(dir)) {
		const file = join(dir, name);
		if (/^pass-[a-f0-9-]{36}\.tmp$/.test(name)) unlinkSync(file);
		if (!PASS.test(name)) continue;
		const stat = lstatSync(file);
		if (!stat.isFile()) throw new Error(`invalid pass file: ${file}`);
		if (stat.size > Math.min(limit, TASK_UPLOAD_LIMIT)) {
			unlinkSync(file);
			continue;
		}
		files.push({ file, size: stat.size, used: stat.mtimeMs });
	}
	for (const { file, size } of files.sort((a, b) => a.used - b.used)) {
		const data = readFileSync(file, "utf8");
		let result: TaskResult;
		try {
			result = parseTaskResult(JSON.parse(data));
		} catch {
			warn(`discarding malformed task pass: ${file}`);
			unlinkSync(file);
			continue;
		}
		remember(file, { size, seconds: result.seconds });
	}
	evict();

	let pending: NodeJS.Immediate | undefined;
	const writes = new Set<Promise<Response>>();
	let closed = false;
	async function publish(file: string, result: TaskResult) {
		const data = JSON.stringify(result);
		const temporary = join(dir, `pass-${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
			// Publish the file and update its metadata in the same turn, even for concurrent replacements.
			replace(temporary, file);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
		remember(file, { size: Buffer.byteLength(data), seconds: result.seconds });
		if (bytes > limit)
			pending ??= setImmediate(() => {
				pending = undefined;
				evict();
			});
		return json(200, { stored: true });
	}
	return {
		touch(file: string) {
			const entry = entries.get(file);
			if (!entry) return;
			const now = new Date();
			try {
				utimesSync(file, now, now);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				forget(file);
				return;
			}
			remember(file, entry);
			return entry;
		},
		async put(file: string, result: TaskResult) {
			if (closed) return json(503, { error: "Cache closing." });
			const writing = publish(file, result);
			writes.add(writing);
			try {
				return await writing;
			} finally {
				writes.delete(writing);
			}
		},
		async close() {
			// Bun stops waiting for a request if the client disconnects, even while its write is in flight.
			closed = true;
			await Promise.allSettled(writes);
			if (pending) clearImmediate(pending);
			evict();
		},
	};
}

const missing = () => json(404, { error: "Not found." });
const unauthorized = () => json(401, { error: "A cache token is required." }, { "WWW-Authenticate": "Bearer" });

/** Serve task passes until a shutdown signal, finishing in-flight requests before releasing the directory. */
export async function serveCache(options: CacheOptions, print: (line: string) => void, warn: (line: string) => void) {
	const { hostname, port } = address(options.listen);
	const read = token(options.readTokenFile);
	const write = token(options.writeTokenFile);
	if (hostname !== "127.0.0.1" && hostname !== "::1" && !(read && write))
		throw new InputError("listening outside loopback requires --read-token-file and --write-token-file");
	if (read && write && timingSafeEqual(read, write)) throw new InputError("read and write tokens must differ");
	const dir = options.dir ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "served-tasks");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const info = lstatSync(dir);
	if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0)))
		throw new Error(`${dir} must be a directory owned by this user and writable by no one else`);
	const lock = join(dir, ".serve.lock");
	const owner = acquire(lock, "task cache");
	const cancel = interrupts();
	try {
		const passes = store(dir, options.maxBytes, warn);
		const server = Bun.serve({
			hostname,
			port,
			development: false,
			maxRequestBodySize: TASK_UPLOAD_LIMIT,
			async fetch(request) {
				const url = new URL(request.url);
				const role = access(request.headers.get("authorization"), read, write);
				if (role === "invalid" || (read !== null && role === "anonymous")) return unauthorized();
				if (request.method === "GET") {
					const [, visibility, id] = /^\/tasks\/pass\/(public|private)\/([^/]+)$/.exec(url.pathname) ?? [];
					if (!id || !DIGEST.test(id)) return missing();
					if (visibility === "private" && role === "anonymous") return unauthorized();
					const file = join(dir, `${visibility}-${id}`);
					if (!passes.touch(file)) return missing();
					return new Response(Bun.file(file), {
						headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
					});
				}
				const upload = url.pathname === "/tasks/upload";
				if (request.method !== "POST" || (!upload && url.pathname !== "/tasks/lookup")) return missing();
				if (upload && role !== "write")
					return role === "read" ? json(403, { error: "Read-only token." }) : unauthorized();
				const bytes = await boundedBytes(request, upload ? TASK_UPLOAD_LIMIT : TASK_LOOKUP_BODY_LIMIT);
				if (bytes === null) return json(413, { error: "Request too large." });
				let body: TaskLookup | TaskUpload;
				try {
					const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
					body = upload ? parseTaskUpload(value) : parseTaskLookup(value);
				} catch {
					return json(400, { error: "Invalid task cache request." });
				}
				const visibility = body.visibility ?? "public";
				if (visibility === "private" && role === "anonymous") return unauthorized();
				if ("result" in body) {
					const unit = { ...body.result, digest: body.digest };
					return passes.put(join(dir, `${visibility}-${key(visibility, body, unit)}`), body.result);
				}
				const results = body.units.map((unit) => {
					const id = key(visibility, body, unit);
					const entry = passes.touch(join(dir, `${visibility}-${id}`));
					return entry ? { seconds: entry.seconds, url: `/tasks/pass/${visibility}/${id}` } : null;
				});
				return json(200, { results });
			},
			error(error) {
				// Eviction between a hit and opening its file is an ordinary miss for quest test.
				if (error.code === "ENOENT" && error.path && PASS.test(basename(error.path))) return missing();
				warn(`task cache request failed: ${error.message}`);
				return json(500, { error: "Task cache request failed." });
			},
		});
		print(server.url.origin);
		await once(cancel.signal, "abort");
		await server.stop();
		await passes.close();
	} finally {
		cancel.close();
		unlock(lock, owner);
	}
}
