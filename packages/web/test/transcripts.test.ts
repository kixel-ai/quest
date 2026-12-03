import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import type * as login from "../src/login";
import type { SessionRecord } from "../src/schema";
import * as transcripts from "../src/transcripts";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw, stored } from "./raw";
import { alarm } from "./runs";

const EXAMPLE = 100;
const OTHER = 101;
const INSTALLATION = 7;
const ALICE = 1;
const NOW = Date.parse("2030-03-04T12:00:00Z");
let github: FakeGitHub;
const browsers = new Map<string, Browser>();

const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

/** A valid record of one Claude session in moq-dev/example. */
function record(id: string, repository = "moq-dev/example"): SessionRecord {
	return {
		harness: "claude",
		session: id,
		parent: null,
		repository,
		branch: "quest/m0/ready",
		quest: "quest/m0/ready.md",
		pulls: [1],
		role: "implementing",
		models: [],
		cost: 0,
		complete: true,
		start: at(0),
		end: at(60),
		waits: [],

		gated: null,
		shell: null,
	};
}

/** `text` gzipped, as `quest` uploads a transcript. */
function gzip(text: string): Promise<ArrayBuffer> {
	return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

/** Runs `quest login` for `who`, saying `transcripts` when asked, and returns the token it collects. */
async function questLogin(who: string, transcripts?: boolean): Promise<string> {
	const post = (path: string, body: unknown) =>
		SELF.fetch(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body) });
	const started = await post("/login/device", {
		label: "fedora",
		...(transcripts === undefined ? {} : { transcripts }),
	});
	expect(started.status).toBe(200);
	const code: login.Code = await started.json();
	expect((await browser(who).post("/login", { code: code.user_code })).status).toBe(200);
	const res = await post("/login/token", { device_code: code.device_code, deadline: Date.now() + 20_000 });
	expect(res.status).toBe(200);
	return ((await res.json()) as { access_token: string }).access_token;
}

function browser(who: string): Browser {
	const found = browsers.get(who);
	if (found === undefined) throw new Error(`${who} never signed in`);
	return found;
}

async function sendRecord(token: string, id: string, repository?: string): Promise<void> {
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({ records: [record(id, repository)], breakages: [] }),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(await res.json()).toMatchObject({ records: 1, refused: [] });
}

const upload = (token: string, id: string, body: BodyInit) =>
	SELF.fetch(`${ORIGIN}/transcripts/claude/${encodeURIComponent(id)}`, {
		method: "PUT",
		body,
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip" },
	});

/** The transcript as `token` reads it, inflated, or the status it was refused with. */
async function read(token: string, id: string): Promise<string | number> {
	const res = await SELF.fetch(`${ORIGIN}/transcripts/claude/${encodeURIComponent(id)}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (res.status !== 200) {
		await res.body?.cancel();
		return res.status;
	}
	expect(res.headers.get("Content-Type")).toBe("application/gzip");
	return new Response(res.body?.pipeThrough(new DecompressionStream("gzip"))).text();
}

const reads = () => env.DB.prepare("SELECT reader, sender, session, read_at FROM transcript_reads").all();

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	for (const [who, id] of [
		["alice", ALICE],
		["bob", 2],
		["carol", 3],
		["dave", 4],
	] as const)
		github.users.set(who, id);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"logins",
			"session_owners",
			"transcript_reads",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	await resetRaw();
	await auth.storeApp(
		env,
		{
			id: 42,
			owner: { login: "kixel-ai", type: "Organization" },
			client_id: github.clientId,
			client_secret: github.clientSecret,
			webhook_secret: github.webhookSecret,
			pem: github.pem,
		},
		NOW,
	);
	// Alice and Bob own moq-dev, Carol only belongs to it, and Dave does not.
	for (const [id, name] of [
		[EXAMPLE, "example"],
		[OTHER, "other"],
	] as const) {
		const repo = await github.createRepo(id, "moq-dev", name, { "quest/README.md": "# Example\n" });
		repo.maintainers = new Set(["alice", "bob"]);
		github.memberships.set("moq-dev/dave", "none");
	}
	github.installations.set(INSTALLATION, {
		account: "moq-dev",
		repositories: new Set([EXAMPLE, OTHER]),
		suspended: false,
	});
	const body = JSON.stringify({
		action: "created",
		installation: { id: INSTALLATION, account: { login: "moq-dev" } },
		sender: { login: "alice" },
	});
	await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": "installation",
			"X-GitHub-Delivery": "delivery-1",
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	for (const id of [EXAMPLE, OTHER]) await alarm(id);
	browsers.clear();
	for (const who of ["alice", "bob", "carol"]) {
		const signed = new Browser();
		await signed.signIn(github, who);
		browsers.set(who, signed);
	}
	await resetRaw();
});

afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

test("an agreed session's transcript is read by its sender and its repository's maintainers, and by no one else", async () => {
	const alice = await questLogin("alice", true);
	await sendRecord(alice, "s1");
	// Random enough not to compress, so it streams in many chunks.
	const noise = [...crypto.getRandomValues(new Uint8Array(1 << 16))].map((b) => b.toString(16)).join("");
	const text = `${JSON.stringify({ type: "user", message: noise })}\n`;
	expect((await upload(alice, "s1", await gzip(text))).status).toBe(200);
	expect([...(await stored("transcripts/")).keys()]).toEqual([`transcripts/${ALICE}/claude/s1.gz`]);
	expect(await read(alice, "s1")).toBe(text);
	// The sender's own reads are not logged.
	expect((await reads()).results).toEqual([]);

	const [bob, carol] = [await questLogin("bob"), await questLogin("carol")];
	// Dave belongs to no allowed account, so he can hold a contributor token but never reads another person's transcript.
	await auth.join(env, { id: 4, login: "dave" }, NOW);
	const dave = await issue(4, "fedora", NOW);
	expect(await read(bob, "s1")).toBe(text);
	expect((await reads()).results).toEqual([{ reader: 2, sender: ALICE, session: "s1", read_at: NOW }]);
	// A fresh read of the account grants nothing through a membership row older than it, as one left by a repository
	// that moved accounts in between would be.
	await env.DB.prepare("UPDATE org_memberships SET checked_at = ? WHERE github_id = 2")
		.bind(NOW - 61_000)
		.run();
	expect(await read(bob, "s1")).toBe(404);
	await env.DB.prepare("UPDATE org_memberships SET checked_at = ? WHERE github_id = 2").bind(NOW).run();
	// Carol belongs to moq-dev but does not own it; Dave belongs to no allowed account, so neither sees Alice's transcript.
	expect(await read(carol, "s1")).toBe(404);
	expect(await read(dave, "s1")).toBe(404);
	expect(await read(bob, "nope")).toBe(404);
	expect(await read("nope", "s1")).toBe(401);
	expect((await reads()).results).toHaveLength(1);
	const page = main(await browser("alice").page("/tokens"));
	expect(page).toContain("On since 2030-03-04");
	expect(page).toMatch(
		/<strong>bob<\/strong> read claude session <code[^>]*>s1<\/code><div class="meta">moq-dev\/example, 2030-03-04/,
	);

	// Losing maintain on GitHub stops Bob's reads within a minute.
	for (const owned of github.repos.values()) owned.maintainers.delete("bob");
	vi.setSystemTime(NOW + 61_000);
	expect(await read(bob, "s1")).toBe(404);
	expect((await reads()).results).toHaveLength(1);

	// A transcript a failed turning off left is hers alone.
	for (const owned of github.repos.values()) owned.maintainers.add("bob");
	vi.setSystemTime(NOW + 122_000);
	expect(await read(bob, "s1")).toBe(text);
	await env.DB.prepare("UPDATE people SET transcripts_at = NULL, transcripts_off_at = ? WHERE github_id = ?")
		.bind(NOW + 122_000, ALICE)
		.run();
	expect(await read(bob, "s1")).toBe(404);
	expect(await read(alice, "s1")).toBe(text);
	expect(main(await browser("alice").page("/tokens"))).toContain("Delete the transcripts left");
	// Agreeing again shares only what is uploaded under the new agreement.
	await env.DB.prepare("UPDATE people SET transcripts_at = ? WHERE github_id = ?")
		.bind(NOW + 1, ALICE)
		.run();
	expect(await read(bob, "s1")).toBe(404);
	expect((await upload(alice, "s1", await gzip(text))).status).toBe(200);
	expect(await read(bob, "s1")).toBe(text);
	// Nor does a record moved to another repository take its transcript along until it is uploaded again.
	await sendRecord(alice, "s1", "moq-dev/other");
	expect(await read(bob, "s1")).toBe(404);
	expect((await upload(alice, "s1", await gzip(text))).status).toBe(200);
	expect(await read(bob, "s1")).toBe(text);
	expect((await reads()).results.map((row) => row.read_at)).toEqual([NOW, NOW + 122_000, NOW + 122_000, NOW + 122_000]);
});

test("the sender pages through every maintainer's read, newest first", async () => {
	await env.DB.batch(
		Array.from({ length: 45 }, (_, i) =>
			env.DB.prepare(
				`INSERT INTO transcript_reads (sender, harness, session, repository_id, reader, read_at)
				VALUES (?, 'claude', ?, ?, 2, ?)`,
			).bind(ALICE, `s${i}`, EXAMPLE, NOW),
		),
	);
	const sessions = (page: string) =>
		[...page.matchAll(/read claude session <code[^>]*>(s\d+)<\/code>/g)].map((m) => m[1]);
	let page = main(await browser("alice").page("/tokens"));
	const seen: (string | undefined)[] = [];
	for (;;) {
		seen.push(...sessions(page));
		const older = /href="(\/tokens\?reads=\d+#transcripts)"/.exec(page)?.[1];
		if (older === undefined) break;
		page = main(await browser("alice").page(older));
	}
	expect(seen).toEqual(Array.from({ length: 45 }, (_, i) => `s${44 - i}`));
});

test("turning transcripts off cancels a quest login approved before it, so that agreement cannot turn it on again", async () => {
	const post = (path: string, body: unknown) =>
		SELF.fetch(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body) });
	const code: login.Code = await (await post("/login/device", { label: "fedora", transcripts: true })).json();
	expect((await browser("alice").post("/login", { code: code.user_code })).status).toBe(200);
	await browser("alice").post("/tokens/transcripts/off");
	expect(await (await post("/login/token", { device_code: code.device_code, deadline: NOW + 20_000 })).json()).toEqual({
		error: "authorization_pending",
	});
	expect(
		await env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?").bind(ALICE).first("transcripts_at"),
	).toBe(null);
});

test("a quest login code sealed before turning transcripts off cannot turn it on again, though approved after", async () => {
	const post = (path: string, body: unknown) =>
		SELF.fetch(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body) });
	const code: login.Code = await (await post("/login/device", { label: "fedora", transcripts: true })).json();
	vi.setSystemTime(NOW + 1);
	await browser("alice").post("/tokens/transcripts/off");
	vi.setSystemTime(NOW + 2);
	expect((await browser("alice").post("/login", { code: code.user_code })).status).toBe(200);
	const res = await post("/login/token", { device_code: code.device_code, deadline: NOW + 20_000 });
	const token = ((await res.json()) as { access_token: string }).access_token;
	await sendRecord(token, "s1");
	expect((await upload(token, "s1", await gzip("late"))).status).toBe(403);
	expect(
		await env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?").bind(ALICE).first("transcripts_at"),
	).toBe(null);
});

test.each(["on the way to the Worker", "on the way to D1"])(
	"a collection that expires %s keeps the old token and consent",
	async (where) => {
		const post = (path: string, body: unknown) =>
			SELF.fetch(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body) });
		const old = await questLogin("alice", false);
		const databaseTime = await env.DB.prepare("SELECT unixepoch('subsec') * 1000 AS now").first<number>("now");
		if (databaseTime === null) throw new Error("D1 did not return its current time");
		const deadline = where === "on the way to D1" ? Math.floor(databaseTime) : NOW + 20_000;
		vi.setSystemTime(deadline - 20_000);
		const code: login.Code = await (await post("/login/device", { label: "fedora", transcripts: true })).json();
		expect((await browser("alice").post("/login", { code: code.user_code })).status).toBe(200);
		const body = { device_code: code.device_code, deadline };
		if (where === "on the way to the Worker") vi.setSystemTime(deadline);
		const refused = await post("/login/token", body);
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({ error: "authorization_pending" });
		expect(
			await env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?").bind(ALICE).first("transcripts_at"),
		).toBeNull();
		await sendRecord(old, "still-signed-in");

		// A fresh poll can still use the approval.
		vi.setSystemTime(deadline + 1);
		expect((await post("/login/token", { ...body, deadline: deadline + 20_000 })).status).toBe(200);
	},
);

test("turning transcripts off deletes every one its person sent and refuses the next upload", async () => {
	const alice = await questLogin("alice", true);
	const bob = await questLogin("bob", true);
	for (const id of ["s1", "s2"]) await sendRecord(alice, id);
	await sendRecord(bob, "b1");
	for (const [token, id] of [
		[alice, "s1"],
		[alice, "s2"],
		[bob, "b1"],
	] as const)
		expect((await upload(token, id, await gzip(id))).status).toBe(200);

	const off = await browser("alice").post("/tokens/transcripts/off");
	expect(off.headers.get("Location")).toBe("/tokens");
	expect([...(await stored("transcripts/")).keys()]).toEqual(["transcripts/2/claude/b1.gz"]);
	const refused = await upload(alice, "s1", await gzip("again"));
	expect(refused.status).toBe(403);
	expect(await read(alice, "s1")).toBe(404);
	expect(main(await browser("alice").page("/tokens"))).toContain("Off.");
	// Her records stay.
	expect(
		(await env.DB.prepare("SELECT session FROM session_owners WHERE sender = ? ORDER BY session").bind(ALICE).all())
			.results,
	).toEqual([{ session: "s1" }, { session: "s2" }]);

	// Answering no at a later login leaves it off; answering yes turns it on again.
	const no = await questLogin("alice", false);
	expect((await upload(no, "s1", await gzip("again"))).status).toBe(403);
	vi.setSystemTime(NOW + 1);
	const again = await questLogin("alice", true);
	expect((await upload(again, "s1", await gzip("again"))).status).toBe(200);
	expect(await read(again, "s1")).toBe("again");
});

test("an upload is refused whole unless its sender agreed, sent its record, and sent one whole gzip stream", async () => {
	for (const transcripts of ["yes", 1, null])
		expect(
			(
				await SELF.fetch(`${ORIGIN}/login/device`, {
					method: "POST",
					body: JSON.stringify({ label: "a", transcripts }),
				})
			).status,
		).toBe(400);
	const unasked = await questLogin("alice");
	await sendRecord(unasked, "s1");
	expect((await upload(unasked, "s1", await gzip("x"))).status).toBe(403);
	const alice = await questLogin("alice", true);
	expect((await upload(alice, "s2", await gzip("x"))).status).toBe(404);
	// Bob agreed too, but the session is hers.
	const bob = await questLogin("bob", true);
	expect((await upload(bob, "s1", await gzip("x"))).status).toBe(404);
	const whole = new Uint8Array(await gzip("a transcript"));
	for (const body of [new TextEncoder().encode("not gzip"), whole.slice(0, whole.length - 4)]) {
		expect((await upload(alice, "s1", body)).status).toBe(400);
		expect((await stored("transcripts/")).size, String(body.length)).toBe(0);
	}
	expect((await upload("nope", "s1", whole)).status).toBe(401);
	expect((await stored("transcripts/")).size).toBe(0);
	expect((await upload(alice, "s1", whole)).status).toBe(200);
	expect(await read(alice, "s1")).toBe("a transcript");
});

test("an upload that lands after its person turned transcripts off deletes itself", async () => {
	const alice = await questLogin("alice", true);
	await sendRecord(alice, "s1");
	const bytes = new Uint8Array(await gzip("late"));
	// The setting turns off while the upload streams, after the turning off listed nothing to delete.
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			expect(await transcripts.turnOff(env, ALICE, NOW)).toBe(0);
			controller.enqueue(bytes);
			controller.close();
		},
	});
	const outcome = await transcripts.store(
		env,
		{ authorization: `Bearer ${alice}`, harness: "claude", session: "s1", length: String(bytes.length), body },
		NOW,
	);
	expect(outcome.status).toBe(403);
	expect((await stored("transcripts/")).size).toBe(0);
});

test("a removed org member can no longer read or replace old transcripts, but can still delete them via /tokens", async () => {
	const carol = await questLogin("carol", true);
	await sendRecord(carol, "c1");
	expect((await upload(carol, "c1", await gzip("private transcript"))).status).toBe(200);
	expect(await read(carol, "c1")).toBe("private transcript");

	// Remove Carol from moq-dev and let ACCESS_AGE pass.
	github.memberships.set("moq-dev/carol", "none");
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);

	expect(await read(carol, "c1")).toBe(404);
	expect((await upload(carol, "c1", await gzip("replacement"))).status).toBe(403);
	// Maintainer Bob can still read the untouched original until Carol withdraws it.
	const bob = await questLogin("bob");
	expect(await read(bob, "c1")).toBe("private transcript");
	// Self-service withdrawal via /tokens/transcripts/off still works for a removed member.
	expect((await browser("carol").post("/tokens/transcripts/off")).headers.get("Location")).toBe("/tokens");
	expect([...(await stored("transcripts/")).keys()]).toEqual([]);
	expect(await read(bob, "c1")).toBe(404);
});
