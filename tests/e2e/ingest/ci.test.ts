import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ciPost as questCiPost } from "@kixel-ai/quest-cli/ci/ci-post";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { CI_AUDIENCE, OIDC_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";
import { ACTIONS_HOST } from "@kixel-ai/quest-server/endpoints/ci";
import { CI_POSTS } from "@kixel-ai/quest-server/ingest";
import { ISSUER } from "@kixel-ai/quest-server/oidc";
import { ciPost, ciRun, ingestServer, iso, NOW, QUEST_ID, QUEUE_TOKEN, sha } from "./server";

const server = ingestServer();
const { post, postTwice, select } = server;

/** A GitHub Actions token for `claims`, signed with the test's key unless `sign` says otherwise. */
async function jwt(
	claims: Record<string, unknown>,
	signer: CryptoKey = server.key.privateKey,
	kid = "k1",
): Promise<string> {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const signed = `${encode({ alg: "RS256", kid })}.${encode({
		iss: ISSUER,
		aud: CI_AUDIENCE,
		exp: NOW / 1000 + 300,
		nbf: NOW / 1000 - 10,
		repository: "Kixel-AI/Quest",
		repository_owner: "Kixel-AI",
		repository_owner_id: "355263551",
		run_id: "123456789",
		run_attempt: "2",
		event_name: "push",
		ref: "refs/heads/main",
		sha: sha(9),
		...claims,
	})}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(signed));
	return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

test("a CI post lands with an ingest token or its own job's OIDC token", async () => {
	expect(await postTwice(INGEST.ci.path, ciPost(ciRun({ runId: 1 })))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	// OIDC authorizes its own run even outside the App's installations.
	const repository = "kixel-ai/other";
	expect(await postTwice(INGEST.ci.path, ciPost(ciRun({ repository })), await jwt({ repository }))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	// Another job of the same attempt, starting the same millisecond, keeps its own rows.
	expect(await postTwice(INGEST.ci.path, ciPost(ciRun({ runId: 1, job: "macos", status: "success" })))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	expect(await select("SELECT run_id, attempt, job, status, host FROM ci_runs FINAL ORDER BY run_id, job")).toEqual([
		{ run_id: 1, attempt: 2, job: "linux", status: "failure", host: "laptop" },
		{ run_id: 1, attempt: 2, job: "macos", status: "success", host: "laptop" },
		{ run_id: 123456789, attempt: 2, job: "linux", status: "failure", host: ACTIONS_HOST },
	]);
	expect(await select("SELECT job FROM benchmarks FINAL WHERE run_id = 1 ORDER BY job")).toEqual([
		{ job: "linux" },
		{ job: "macos" },
	]);
	expect(
		await select("SELECT benchmark, value, lower, upper, at FROM benchmarks FINAL WHERE run_id = 123456789"),
	).toEqual([{ benchmark: "parse", value: 12.5, lower: 11, upper: null, at: "2030-03-04 12:20:00.000" }]);
	// GitHub's keys were read once and cached.
	expect(server.jwksReads).toBe(1);
});

test("an OIDC token posts only its own run, from an allowed owner, to /ingest/ci, and must verify", async () => {
	const refused = async (token: string, status: number, path: string = INGEST.ci.path, body: unknown = ciPost()) => {
		const response = await post(path, body, token);
		expect(response.status).toBe(status);
		return ((await response.json()) as { error: string }).error;
	};
	expect(await refused(await jwt({ run_id: "5" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ run_attempt: "1" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ repository: "kixel-ai/other" }), 403)).toMatch(/not the posted run/);
	// Nor may it relabel its own run as another branch, commit, or event.
	expect(await refused(await jwt({ ref: "refs/heads/feature" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ ref: "refs/pull/7/merge", event_name: "pull_request" }), 403)).toMatch(
		/not the posted run/,
	);
	expect(await refused(await jwt({ sha: sha(8) }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ event_name: "workflow_dispatch" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ repository: "evil/quest", repository_owner: "evil" }), 403)).toMatch(/evil/);
	// Another account that took the owner's login has another ID.
	expect(await refused(await jwt({ repository_owner_id: "999" }), 403)).toMatch(/do not post here/);
	expect(await refused(await jwt({ repository_owner_id: undefined }), 401)).toMatch(/lacks/);
	expect(
		await refused(await jwt({}), 401, INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }),
	).toMatch(/not an ingest token/);
	expect(await refused(await jwt({ exp: NOW / 1000 - 120 }), 401)).toMatch(/expired/);
	expect(await refused(await jwt({ nbf: NOW / 1000 + 120 }), 401)).toMatch(/not valid yet/);
	expect(await refused(await jwt({ aud: "elsewhere" }), 401)).toMatch(/audience/);
	// The cache's audience: a token a CI collector receives never writes the cache, nor the reverse.
	expect(await refused(await jwt({ aud: OIDC_AUDIENCE }), 401)).toMatch(/audience/);
	expect(await refused(await jwt({ iss: "https://example.com" }), 401)).toMatch(/not issued/);
	expect(await refused(await jwt({ run_id: 5 }), 401)).toMatch(/lacks/);
	const other = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	expect(await refused(await jwt({}, other.privateKey), 401)).toMatch(/signature/);
	const token = await jwt({});
	const [head, body, signature] = token.split(".");
	const forged = Buffer.from(
		JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), run_id: "1" }),
	);
	expect(await refused(`${head}.${forged.toString("base64url")}.${signature}`, 401)).toMatch(/signature/);
	const none = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
	expect(await refused(`${none}.${body}.${signature}`, 401)).toMatch(/RS256/);
	// An unknown key id is not a refetch per request.
	const unknown = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k2" })).toString("base64url");
	expect(await refused(`${unknown}.${body}.${signature}`, 401)).toMatch(/not signed by a key/);
	expect(server.jwksReads).toBe(1);
});

test("one run's posts are limited, leaving another run's and a token holder's alone", async () => {
	const token = await jwt({ run_id: "777" });
	// Refused for their contents, after the limit counts them.
	const statuses = [];
	for (let i = 0; i < CI_POSTS + 1; i++) statuses.push((await post(INGEST.ci.path, {}, token)).status);
	expect(new Set(statuses.slice(0, -1))).toEqual(new Set([400]));
	expect(statuses.at(-1)).toBe(429);
	expect((await post(INGEST.ci.path, {}, await jwt({ run_id: "778" }))).status).toBe(400);
	expect((await post(INGEST.ci.path, {})).status).toBe(400);
});

test("quest ci post lands a job's reports through the server, with its OIDC token or the queue runner's token", async () => {
	const report = mkdtempSync(join(tmpdir(), "quest-ci-post-"));
	try {
		const write = (name: string, text: string) => {
			mkdirSync(dirname(join(report, name)), { recursive: true });
			writeFileSync(join(report, name), text);
		};
		write(
			"test/moq/junit.xml",
			'<testsuites><testsuite name="moq"><testcase classname="send" name="retries" time="1.2"><flakyFailure/></testcase>' +
				'<testcase classname="send" name="breaks"><failure message="boom"/></testcase>' +
				'<testcase classname="send" name="later"><skipped/></testcase></testsuite></testsuites>',
		);
		write(
			"bench/metrics.json",
			JSON.stringify({
				units: { latency: "ns" },
				samples: [
					{ metrics: { decode: { latency: { value: 7, upper_value: 8 } } } },
					{ commit: sha(1), metrics: { decode: { latency: { value: 70 } } } },
				],
			}),
		);
		const actions = {
			GITHUB_REPOSITORY: "Kixel-AI/Quest",
			GITHUB_RUN_ID: "555",
			GITHUB_WORKFLOW: "Platform",
			GITHUB_EVENT_NAME: "push",
			GITHUB_REF: "refs/heads/main",
			GITHUB_SHA: sha(9),
			QUEST_INGEST_URL: server.origin,
		};
		const options = {
			report,
			status: "failure" as const,
			startedAt: iso(NOW - 600_000),
			endedAt: null,
			job: "windows-X64",
		};
		const githubToken = (async (url: string, init: RequestInit) =>
			url.startsWith("https://token.actions.example/")
				? Response.json({ value: await jwt({ run_id: "555", run_attempt: "1" }) })
				: fetch(url, init)) as (url: string, init: RequestInit) => Promise<Response>;
		expect(
			await questCiPost(options, {
				env: {
					...actions,
					GITHUB_RUN_ATTEMPT: "1",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
				},
				fetch: githubToken,
				now: () => NOW,
			}),
		).toBe("posted kixel-ai/quest run 555 attempt 1 job windows-X64 (failure): 1 benchmark points");
		// A second attempt, posted by the queue runner's static token.
		await questCiPost(
			{ ...options, status: "success" },
			{
				env: { ...actions, GITHUB_RUN_ATTEMPT: "2", QUEST_INGEST_TOKEN: QUEUE_TOKEN },
				fetch: (url, init) => fetch(url, init),
				now: () => NOW,
			},
		);
		expect(
			await select(
				"SELECT attempt, workflow, job, status, host FROM ci_runs FINAL WHERE run_id = 555 ORDER BY attempt",
			),
		).toEqual([
			{ attempt: 1, workflow: "Platform", job: "windows-X64", status: "failure", host: ACTIONS_HOST },
			{ attempt: 2, workflow: "Platform", job: "windows-X64", status: "success", host: "land" },
		]);
		expect(
			await select("SELECT attempt, benchmark, value, upper FROM benchmarks FINAL WHERE run_id = 555 ORDER BY attempt"),
		).toEqual([
			{ attempt: 1, benchmark: "decode", value: 7, upper: 8 },
			{ attempt: 2, benchmark: "decode", value: 7, upper: 8 },
		]);
	} finally {
		rmSync(report, { recursive: true, force: true });
	}
});
