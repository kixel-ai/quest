// What the sender tests share: checkouts, hosts, sessions, and a sender with GitHub, token-max, and Kixel Quest faked.

import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { type Heartbeat, parseHeartbeat, parseUpload, type RecordUpload } from "@kixel-ai/quest-core/record";
import { type FlushDependencies, flush, schedule } from "../src/telemetry/flush";
import { queue } from "../src/telemetry/queue";
import type { SendDependencies } from "../src/telemetry/send";
import type { Session } from "../src/telemetry/sessions";
import { tempDir } from "./fixture";
import { configureIngest } from "./kixel-fakes";

export const OLD_CATALOG = "00000000000000aa";

export const URL_ = "https://kixel.example";
export const ENDPOINT = `${URL_}/ingest/records`;

/** A checkout that uses Quest, with a GitHub origin. */
export function checkout(): string {
	const dir = tempDir();
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	writeFileSync(join(dir, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	return dir;
}

/** A user's state and config, with a token for `URL_` unless told otherwise. */
export function home(token: string | null = "secret"): NodeJS.ProcessEnv {
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), T3CODE_HOME: tempDir() };
	mkdirSync(join(env.XDG_STATE_HOME, "quest", "records"), { recursive: true });
	configureIngest(env, token === null ? undefined : URL_, token ?? undefined);
	return env;
}

export function transcript(): string {
	const path = join(tempDir(), "s.jsonl");
	writeFileSync(path, `{"type":"summary"}\n{"type":"user","timestamp":"2026-11-06T10:00:00Z"}\n`);
	return path;
}

export const stopped = (cwd: string) => ({ harness: "claude", session: "s1", transcript: transcript(), cwd });

/** A token-max session in acme/proj on `branch`. */
export const session = (id: string, branch: string, extra: Partial<Session> = {}): Session => ({
	host: null,
	harness: "claude",
	id,
	parent: null,
	review: false,
	cwd: "/w",
	repositories: ["acme/proj"],
	branches: [{ name: branch, first: Date.parse("2026-11-06T10:00:00Z"), last: Date.parse("2026-11-06T10:30:00Z") }],
	start: Date.parse("2026-11-06T10:00:00Z"),
	end: Date.parse("2026-11-06T11:00:00Z"),
	models: [{ model: "m", effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 2, complete: true }],
	cost: 2,
	complete: true,
	skippedLines: 0,
	deferredBytes: 0,
	files: [],
	...extra,
});

/** One user's clock, shared by every sender built for it, so a test moves time across passes. */
const clocks = new WeakMap<NodeJS.ProcessEnv, { now: number }>();
export function clockOf(env: NodeJS.ProcessEnv): { now: number } {
	if (!clocks.has(env)) clocks.set(env, { now: Date.parse("2026-11-06T12:00:00Z") });
	return clocks.get(env)!;
}

/** Sender dependencies whose endpoint answers `status`, recording each upload and token-max's window. */
export function sender(
	env: NodeJS.ProcessEnv,
	status: number | (() => number),
	sessions: Session[] | null,
	during: () => void = () => {},
	pulls: object[] = [],
	served: string[] = ["acme/proj"],
) {
	const uploads: { token: string; body: unknown }[] = [];
	const asked: string[] = [];
	const windows: Date[] = [];
	const selections: (readonly string[])[] = [];
	const beats: { token: string; body: Heartbeat }[] = [];
	const beat = { status: 200 };
	const clock = clockOf(env);
	const json = (value: unknown) =>
		new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
	const github = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		// A transferred repository: GitHub redirects its former name to the current one.
		const named = /^\/repos\/(?:acme|old)\/(proj|other)$/.exec(url.pathname)?.[1];
		if (named)
			return json({
				id: named === "proj" ? 1001 : 1002,
				owner: { login: "acme" },
				name: named,
				default_branch: "main",
				clone_url: `https://github.com/acme/${named}.git`,
				ssh_url: `git@github.com:acme/${named}.git`,
				fork: false,
				private: false,
			});
		// No PR body was ever edited, so each reads as it stands.
		if (url.pathname === "/graphql") {
			const { query } = JSON.parse(String(init?.body)) as { query: string };
			const unedited = (number: number) => ({
				body: (pulls as { number: number; body?: string }[]).find((pull) => pull.number === number)?.body ?? "",
				lastEditedAt: null,
				userContentEdits: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
			});
			const nodes = [...query.matchAll(/p(\d+): pullRequest/g)].map((m) => [`p${m[1]}`, unedited(Number(m[1]))]);
			return json({ data: { repository: Object.fromEntries(nodes) } });
		}
		if (url.pathname === "/repos/acme/other/pulls") return json([]);
		if (url.pathname === "/repos/acme/proj/pulls/3") return json(CULPRIT);
		if (url.pathname === "/repos/acme/proj/pulls")
			return json([
				...pulls,
				{
					number: 7,
					html_url: "https://github.com/acme/proj/pull/7",
					title: "A",
					head: { ref: "quest/m0/a", repo: { full_name: "acme/proj" } },
					state: "open",
					draft: true,
					merged_at: null,
					created_at: "2026-11-06T10:10:00Z",
					updated_at: "2026-11-06T11:00:00Z",
					closed_at: null,
					body: "",
				},
			]);
		return new Response("not found", { status: 404 });
	};
	const deps: SendDependencies = {
		env,
		github: () => ({
			fetch: github as typeof fetch,
			now: Date.now,
			sleep: async () => {},
			token: "t",
			quota: "wait",
			warn: () => {},
		}),
		sessions: (since, selection) => {
			windows.push(since);
			if (selection) selections.push(selection.roots);
			return sessions;
		},
		pricingKey: () => (sessions === null ? null : "0.1.0"),
		waits: () => [],
		now: () => clock.now,
		interval: 60_000,
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			// Kixel Quest says which repositories it serves, at GET /ingest/repositories, before anything is posted.
			if (String(input) === `${URL_}/ingest/repositories`) {
				expect(init?.method).toBe("GET");
				asked.push(String((init!.headers as Record<string, string>).authorization));
				return json({ login: "me", repositories: served });
			}
			if (String(input) === `${URL_}/ingest/heartbeats`) {
				expect([init?.method, init?.redirect]).toEqual(["POST", "error"]);
				beats.push({
					token: String((init!.headers as Record<string, string>).authorization),
					body: parseHeartbeat(JSON.parse(String(init?.body))),
				});
				return beat.status === 200
					? json({ ended: beats.at(-1)!.body.ended.length, refused: [] })
					: new Response("", { status: beat.status });
			}
			expect(String(input)).toBe(ENDPOINT);
			// A redirect fails the upload, never followed into a GET or off Kixel Quest with the token.
			expect(init?.redirect).toBe("error");
			uploads.push({
				token: String((init!.headers as Record<string, string>).authorization),
				body: JSON.parse(String(init?.body)),
			});
			during();
			const answered = typeof status === "number" ? status : status();
			parseUpload(JSON.parse(String(init?.body)));
			return answered === 200 ? json({ rows: {} }) : new Response("", { status: answered });
		}) as typeof fetch,
	};
	return { deps, uploads, asked, windows, selections, clock, beats, beat };
}

/** A merged PR older than any window, which later PRs name as a culprit. */
const CULPRIT = {
	number: 3,
	html_url: "https://github.com/acme/proj/pull/3",
	title: "C",
	head: { ref: "quest/m0/c", repo: { full_name: "acme/proj" } },
	state: "closed",
	draft: false,
	merged_at: "2026-10-01T00:00:00Z",
	created_at: "2026-09-30T00:00:00Z",
	updated_at: "2026-10-01T00:00:00Z",
	closed_at: "2026-10-01T00:00:00Z",
	body: "## Models\n\n- Size: M\n- Implementer: Claude Code, claude-opus-5-5, medium effort\n",
};

export const pending = (env: NodeJS.ProcessEnv) =>
	readdirSync(join(env.XDG_STATE_HOME!, "quest", "records", "pending"));

/** Make `me/proj` a fork of `acme/proj`, which keeps the quest tree, for `deps`' GitHub; returns the paths GitHub was asked. */
export function forkOfAcme(deps: SendDependencies, visibility = { fork: false, parent: false }): string[] {
	const asked: string[] = [];
	const github = deps.github;
	deps.github = () => ({
		...github(),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			asked.push(url.pathname);
			if (url.pathname === "/repos/me/proj" || url.pathname === "/repos/former/proj")
				return new Response(
					JSON.stringify({
						id: 2001,
						owner: { login: "me" },
						name: "proj",
						default_branch: "main",
						clone_url: "https://github.com/me/proj.git",
						ssh_url: "git@github.com:me/proj.git",
						private: visibility.fork,
						fork: true,
						parent: { owner: { login: "acme" }, name: "proj", private: visibility.parent },
					}),
				);
			if (url.pathname === "/repos/acme/proj/contents/quest/README.md") return new Response("{}");
			return (github().fetch as typeof fetch)(input, init);
		}) as typeof fetch,
	});
	return asked;
}

/**
 * Flush dependencies over `sender`'s, with a lock held by at most one flush at a time and a sleep that moves the
 * sender's clock, noting each wait and, from the flush's own stamp, each pass's start.
 */
export function flushing(
	sent: ReturnType<typeof sender>,
	onRelease: () => void = () => {},
	onSleep: () => void = () => {},
) {
	const locks = new Set<string>();
	const passes: number[] = [];
	const waits: number[] = [];
	const stamp = join(sent.deps.env.XDG_STATE_HOME!, "quest", "records", "flush", "passed");
	const note = () => {
		const at = existsSync(stamp) ? Number(readFileSync(stamp, "utf8")) : null;
		if (at !== null && at !== passes.at(-1)) passes.push(at);
	};
	const deps: FlushDependencies = {
		...sent.deps,
		host: "laptop",
		lock: async (path) => {
			if (locks.has(path)) return null;
			locks.add(path);
			return async () => {
				if (path === join(stamp, "..", "scheduler.lock")) onRelease();
				locks.delete(path);
			};
		},
		sleep: async (ms) => {
			note();
			waits.push(ms);
			sent.clock.now += ms;
			onSleep();
		},
	};
	const log: string[] = [];
	const noting =
		(work: typeof schedule) =>
		async (with_: FlushDependencies = deps): Promise<boolean> => {
			try {
				return await work(with_, (line) => log.push(line));
			} finally {
				note();
			}
		};
	return { deps, locks, log, passes, waits, run: noting(schedule), once: noting(flush) };
}

/** A PR of acme/proj from `branch`, opened and last updated at `at`. */
export const opened = (number: number, branch: string, at: string) => ({
	number,
	html_url: `https://github.com/acme/proj/pull/${number}`,
	title: "B",
	head: { ref: branch, repo: { full_name: "acme/proj" } },
	state: "open",
	draft: true,
	merged_at: null,
	created_at: at,
	updated_at: at,
	closed_at: null,
	body: "",
});

export const remembered = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.flatMap((group) => readdirSync(join(dir, group)).map((name) => join(dir, group, name)))
		.map((path) => (JSON.parse(readFileSync(path, "utf8")) as { pending: { session: string } }).pending.session)
		.sort();
};

/** `s` priced by a token-max that lacks its model's rates, or by one that has them. */
export const unpriced = (s: Session): Session => ({
	...s,
	models: [{ ...s.models[0]!, model: "new-model", cost: 0, complete: false, unpricedCodes: ["missing_catalog_rate"] }],
	catalogRevision: OLD_CATALOG,
	cost: 0,
	complete: false,
});

/** A later session on main in `root`, queued, which only brings its group's next pass. */
export function later(env: NodeJS.ProcessEnv, root: string, id: string): Session {
	writeFileSync(join(root, `${id}.jsonl`), `{"type":"user","timestamp":"2026-11-06T13:00:00Z"}\n`);
	queue({ ...stopped(root), session: id, transcript: join(root, `${id}.jsonl`) }, env);
	const at = Date.parse("2026-11-06T13:00:00Z");
	return session(id, "main", {
		start: at,
		end: at + 60_000,
		branches: [{ name: "main", first: at, last: at + 60_000 }],
		files: [join(root, `${id}.jsonl`)],
	});
}

/** Each quarantined session's refusal, by session. */
export const quarantined = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "quarantine");
	if (!existsSync(dir)) return {};
	return Object.fromEntries(
		readdirSync(dir).map((name) => {
			const { item, reason } = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
				item: RecordUpload;
				reason: string;
			};
			return [item.records[0]!.session, reason];
		}),
	);
};
