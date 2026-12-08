import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { expect, test } from "bun:test";

import { queryPath, queryTarget } from "../packages/cli/src/query";
import { ingestPath, ingestTarget, telemetryToken, telemetryUrl } from "../packages/cli/src/tokens";
import { tempDir } from "./fixture";

const INGEST = { url: "https://ingest.example", token: "ingest-secret" };
const QUERY = { url: "https://query.example", token: "query-secret" };
const posix = process.platform !== "win32";

function host(files: { ingest?: unknown; query?: unknown } = {}): NodeJS.ProcessEnv {
	const env = { XDG_CONFIG_HOME: tempDir() };
	if (files.ingest !== undefined) save(ingestPath(env), files.ingest);
	if (files.query !== undefined) save(queryPath(env), files.query);
	return env;
}

function save(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
}

test("an ingest token in the environment wins over ingest.json and needs the URL there too", () => {
	const env = host({ ingest: INGEST });
	expect(ingestTarget({ ...env, QUEST_INGEST_URL: "https://env.example", QUEST_INGEST_TOKEN: " t " })).toEqual({
		url: "https://env.example",
		token: "t",
	});
	expect(() => ingestTarget({ ...env, QUEST_INGEST_TOKEN: "t" })).toThrow("QUEST_INGEST_TOKEN is set without");
	expect(() => ingestTarget({ ...env, QUEST_INGEST_URL: "http://env.example", QUEST_INGEST_TOKEN: "t" })).toThrow(
		"not an HTTPS URL",
	);
});

test("a URL alone in the environment names no ingest token, never the file's", () => {
	const env = { ...host({ ingest: INGEST }), QUEST_INGEST_URL: "https://env.example" };
	expect(ingestTarget(env)).toBeNull();
	// Records on such a host go to Kixel Quest, as before the file existed.
	expect(telemetryUrl({ ...env, QUEST_KIXEL_URL: "https://kixel.example" })).toBe("https://kixel.example");
});

test("with neither variable set, every ingest reader takes ingest.json, and nothing without it", () => {
	expect(ingestTarget(host())).toBeNull();
	const env = host({ ingest: { url: " https://ingest.example ", token: " ingest-secret " } });
	expect(ingestTarget(env)).toEqual(INGEST);
	expect(telemetryUrl(env)).toBe("https://ingest.example/ingest");
	expect(telemetryToken("https://ingest.example/ingest", env)).toBe("ingest-secret");
	// A queue for another ingest origin gets no token from a file naming a different one.
	expect(telemetryToken("https://old.example/ingest", env)).toBeNull();
});

test("query takes its token and URL together, from the environment or else query.json", () => {
	const env = host({ ingest: INGEST, query: QUERY });
	expect(queryTarget(env)).toEqual(QUERY);
	// Ingest variables, as a host sending with the environment sets, never pair with the query file's token.
	expect(queryTarget({ ...env, QUEST_INGEST_URL: "https://env.example", QUEST_INGEST_TOKEN: "t" })).toEqual(QUERY);
	// A query-only host: the URL and query token in the environment, with no ingest token anywhere.
	const queryOnly = { ...host(), QUEST_INGEST_URL: "https://env.example", QUEST_QUERY_TOKEN: "q" };
	expect(queryTarget(queryOnly)).toEqual({ url: "https://env.example", token: "q" });
	expect(ingestTarget(queryOnly)).toBeNull();
	expect(() => queryTarget({ ...env, QUEST_QUERY_TOKEN: "q" })).toThrow("QUEST_INGEST_URL is not set");
	const bare = host();
	expect(() => queryTarget(bare)).toThrow(`QUEST_QUERY_TOKEN is not set and ${queryPath(bare)} does not exist`);
	// Query credentials never serve ingest.
	expect(ingestTarget(host({ query: QUERY }))).toBeNull();
});

test("malformed credential files fail loud without repeating the token", () => {
	for (const [value, message] of [
		['{"url": "https://ingest.example", "token": secret-in-text}', "is not JSON"],
		[["x"], "must hold"],
		[{ url: INGEST.url }, "must hold"],
		[{ ...INGEST, extra: 1 }, "must hold"],
		[{ url: INGEST.url, token: 5 }, "must hold"],
		[{ url: INGEST.url, token: " " }, "token is empty"],
		[{ ...INGEST, url: "http://ingest.example" }, "not an HTTPS URL"],
		[{ ...INGEST, url: "https://ingest.example/api" }, "not an origin"],
		[{ ...INGEST, url: "nope" }, "not a URL"],
		[{ ...INGEST, url: "https://user:secret@ingest.example" }, "not an origin"],
		[{ ...INGEST, url: "https://ingest.example/?sig=secret" }, "not an origin"],
	] as const) {
		for (const read of [() => ingestTarget(host({ ingest: value })), () => queryTarget(host({ query: value }))]) {
			let error: unknown;
			try {
				read();
			} catch (caught) {
				error = caught;
			}
			expect(String(error)).toContain(message);
			expect(String(error)).not.toContain("secret");
		}
	}
	expect(ingestTarget(host({ ingest: { ...INGEST, url: "http://127.0.0.1:8080" } }))?.url).toBe(
		"http://127.0.0.1:8080",
	);
});

test.skipIf(!posix)("a credential file others can read is refused", () => {
	for (const mode of [0o640, 0o604, 0o660]) {
		const env = host({ ingest: INGEST, query: QUERY });
		chmodSync(ingestPath(env), mode);
		chmodSync(queryPath(env), mode);
		expect(() => ingestTarget(env)).toThrow("accessible by other users; run `chmod 600");
		expect(() => queryTarget(env)).toThrow("accessible by other users");
	}
	const env = host({ ingest: INGEST });
	chmodSync(ingestPath(env), 0o400);
	expect(ingestTarget(env)).toEqual(INGEST);
});

test("a credential file written with a UTF-8 byte-order mark reads", () => {
	expect(ingestTarget(host({ ingest: `\uFEFF${JSON.stringify(INGEST)}` }))).toEqual(INGEST);
});
