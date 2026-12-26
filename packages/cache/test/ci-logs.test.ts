import { createExecutionContext, env } from "cloudflare:test";
import { CI_LOG_RECORD_LIMIT, CI_LOG_UPLOAD_LIMIT, type CiLog, ciLogRecords } from "@kixel-ai/quest-protocol/ci-logs";
import { base64url } from "@kixel-ai/quest-protocol/crypto";
import { expect, test, vi } from "vitest";
import { compress } from "../src/ci-logs";
import worker from "../src/index";

const base = "https://kixel.quest/ci/logs/";
const now = "2026-12-25T00:00:00Z";
const task = {
	name: "<test>",
	platform: "linux",
	startedAt: now,
	endedAt: now,
	status: "failure" as const,
	exitCode: 42,
};
const log: CiLog = {
	repository: "moq-dev/open",
	visibility: "public",
	createdAt: now,
	tasks: [
		{ ...task, output: "\x1b[31mfailed\x1b[0m <script>alert(1)</script>" },
		{ ...task, name: "build", status: "success", exitCode: 0, output: "" },
	],
};
function route(id: string, init?: RequestInit) {
	return worker.fetch(
		new Request(base + id, init) as Request<unknown, IncomingRequestCfProperties>,
		env,
		createExecutionContext(),
	);
}
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const writer = auth("ci-log-writer");
async function gzip(records: unknown[]) {
	const text = records.map((r) => JSON.stringify(r)).join("\n");
	return new Response(new Response(`${text}\n`).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}
async function put(id: string, records: unknown[], headers: HeadersInit = writer) {
	return route(id, { method: "PUT", body: await gzip(records), headers });
}

test("anonymous readers get escaped collapsible HTML and raw text from immutable public R2", async () => {
	const records = [
		...ciLogRecords(log),
		"Authorization: Bearer PRIVATE",
		"INFO moq_token_cli: token: PRIVATE",
		'{"secretAccessKey":"PRIVATE"}',
		"https://store.example/object?X-Amz-Signature=PRIVATE",
	];
	for (const headers of [{}, auth("moq-reader"), auth("runner")])
		expect((await put("pub_test", records, headers)).status).toBe(401);
	expect((await put("pub_test", records)).status).toBe(201);
	expect((await put("pub_test", records)).status).toBe(409);
	expect(await env.CI_LOGS_PRIVATE.head("pub_test")).toBeNull();
	const object = await env.CI_LOGS_PUBLIC.get("pub_test");
	const text = await new Response(object!.body.pipeThrough(new DecompressionStream("gzip"))).text();
	expect(text).not.toContain("PRIVATE");
	expect(text).toContain("[redacted]");
	const page = await route("pub_test");
	expect(page.status).toBe(200);
	expect(page.headers.get("cache-control")).toContain("immutable");
	expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
	const html = await page.text();
	expect(html).toContain("<details open>");
	expect(html).toContain("<details>");
	expect(html).toContain("&lt;test&gt;");
	expect(html).toContain("exit 42");
	expect(html).toContain(now);
	expect(html).toContain('">failed</span>');
	expect(html).not.toContain("<script>");
	const raw = await route("pub_test?raw=1");
	expect(raw.headers.get("content-type")).toContain("text/plain");
	expect(await raw.text()).toContain("failed <script>alert(1)</script>");
});

test("colors basic foregrounds through bold and ignores extended color operands", async () => {
	const output = "\x1b[31m\x1b[1mbold\x1b[0m \x1b[38;5;31mextended\x1b[0m \x1b[92;1mbright\x1b[39m plain";
	expect((await put("pub_color", [...ciLogRecords({ ...log, tasks: [{ ...task, output }] })])).status).toBe(201);
	expect(await (await route("pub_color")).text()).toContain(
		'<span style="color:#ff9195">bold</span> extended <span style="color:#81deb6">bright</span> plain</pre>',
	);
});

test("a color split at the record boundary survives until the next task and leaves no raw fragments", async () => {
	const prefix = "x".repeat(65535);
	const red = "r".repeat(65536);
	const tasks = [
		{ ...task, output: `${prefix}\x1b[31m${red}` },
		{ ...task, output: "plain" },
	];
	expect((await put("pub_split", [...ciLogRecords({ ...log, tasks })])).status).toBe(201);
	const html = await (await route("pub_split")).text();
	expect(html).toContain(`${prefix}<span style="color:#ff9195">${red}</span></pre>`);
	expect(html).toContain("<pre>plain</pre>");
	expect(await (await route("pub_split?raw=1")).text()).toContain(prefix + red);
});

test("a style longer than one record cannot displace the task output", () => {
	const output = `before\x1b[${"0;".repeat(65536)}mend`;
	const records = [...ciLogRecords({ ...log, tasks: [{ ...task, output }] })];
	expect(records.slice(2).join("")).toBe("beforeend");
});

test("private reads verify Access signatures or the exact owner and conceal missing IDs", async () => {
	expect((await put("prv_test", [...ciLogRecords({ ...log, visibility: "private" })])).status).toBe(201);
	expect(await env.CI_LOGS_PUBLIC.head("prv_test")).toBeNull();
	for (const id of ["prv_test", "prv_missing"]) {
		for (const headers of [new Headers(), { "Cf-Access-Jwt-Assertion": "forged" }, auth("ci-log-writer")]) {
			expect((await route(id, { headers })).status).toBe(401);
		}
		const denied = await route(`${id}?raw=1`, { headers: auth("kixel-reader") });
		expect(denied.status).toBe(403);
		expect(await denied.text()).toBe('{"error":"Forbidden"}');
	}
	const pair = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const key = await crypto.subtle.exportKey("jwk", pair.publicKey);
	const issuer = "https://example.cloudflareaccess.com";
	const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
	async function assertion(aud: string) {
		const signed = `${encode({ kid: "1", alg: "RS256" })}.${encode({ iss: issuer, aud, type: "app", sub: "1", email: "user@example.com", exp: Date.now() / 1000 + 300 })}`;
		const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed));
		return { "Cf-Access-Jwt-Assertion": `${signed}.${base64url(new Uint8Array(signature))}` };
	}
	const fetchKeys = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
		expect(String(url)).toBe(`${issuer}/cdn-cgi/access/certs`);
		return Response.json({ keys: [{ ...key, kid: "1" }] });
	});
	try {
		expect((await route("prv_test", { headers: await assertion("elsewhere") })).status).toBe(401);
		for (const headers of [auth("moq-reader"), auth("both-reader"), await assertion("logs")]) {
			const res = await route("prv_test", { headers });
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("private, no-store");
			expect(await res.text()).toContain("moq-dev/open");
		}
	} finally {
		fetchKeys.mockRestore();
	}
});

test("stops compressing once the sanitized log passes the limit, but reports a malformed one", async () => {
	const { tasks: _, ...header } = log;
	async function* records(last: unknown) {
		yield task;
		// Random text, so gzip emits output long before the input ends.
		for (let i = 0; i < 64; i++) yield base64url(crypto.getRandomValues(new Uint8Array(32 * 1024)));
		yield last;
	}
	expect(await compress(header, records("end"), 64 * 1024)).toBeNull();
	expect((await compress(header, records("end"), CI_LOG_UPLOAD_LIMIT))!.length).toBeGreaterThan(1024 * 1024);
	await expect(compress(header, records(7), CI_LOG_UPLOAD_LIMIT)).rejects.toThrow("CI log task");
});

test("rejects invalid gzip, malformed metadata, mismatched visibility and over-limit bodies", async () => {
	const [header] = ciLogRecords(log);
	for (const records of [
		[header],
		[header, "orphan"],
		[header, { ...task, exitCode: "1" }],
		[header, { ...task, unexpected: true }],
	]) {
		expect((await put("pub_bad", records)).status).toBe(400);
	}
	expect((await put("prv_bad", [...ciLogRecords(log)])).status).toBe(400);
	for (const body of ["bad", (await gzip([...ciLogRecords(log)])).slice(0, -4)]) {
		expect((await route("pub_bad", { method: "PUT", headers: writer, body })).status).toBe(400);
	}
	expect((await put("pub_bad", [header, task, "x".repeat(CI_LOG_RECORD_LIMIT)])).status).toBe(413);
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(CI_LOG_UPLOAD_LIMIT + 1));
			controller.close();
		},
	});
	expect((await route("pub_bad", { method: "PUT", headers: writer, body })).status).toBe(413);
	expect(await env.CI_LOGS_PUBLIC.head("pub_bad")).toBeNull();
});
