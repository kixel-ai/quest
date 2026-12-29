// Sessions sent again once token-max can price them.

import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload } from "@kixel-ai/quest-core/record";
import { ROUTING_AGE } from "../src/review/routing";
import { catalogDigest } from "../src/telemetry/prices";
import { type Pending, queue } from "../src/telemetry/queue";
import { HEARTBEAT_INTERVAL, heartbeat, sendPass } from "../src/telemetry/send";
import type { Session } from "../src/telemetry/sessions";
import { tempDir } from "./fixture";
import { checkout, home, pending, remembered, sender, session, stopped, transcript, unpriced } from "./send-fixture";

/** Each remembered session's kept file, by session. */
const rememberedFiles = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	return new Map(
		readdirSync(dir)
			.flatMap((group) => readdirSync(join(dir, group)).map((name) => join(dir, group, name)))
			.map((path) => {
				const kept = JSON.parse(readFileSync(path, "utf8")) as { pending: Pending; incomplete?: string };
				return [kept.pending.session, kept] as const;
			}),
	);
};

const OLD_CATALOG = "00000000000000aa";
const NEW_CATALOG = "00000000000000bb";
const repriced = (s: Session): Session => {
	const { unpricedCodes: _, ...model } = s.models[0]!;
	return {
		...s,
		models: [{ ...model, model: "new-model", cost: 3, complete: true }],
		catalogRevision: NEW_CATALOG,
		cost: 3,
		complete: true,
	};
};

test("a session priced incompletely is sent again once per new token-max, keeping its stop's review and rules", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const review = {
		harness: "claude",
		session: "rev",
		cwd: root,
		start,
		branch: "quest/m0/a",
		role: "reviewing" as const,
	};
	queue({ ...review, pull: "https://github.com/acme/proj/pull/7" }, env);
	queue({ ...stopped(root), session: "stuck" }, env);
	queue({ ...stopped(root), session: "exact" }, env);
	const files = { rev: [transcript()], stuck: [transcript()], exact: [transcript()] };
	const at = (id: keyof typeof files, tail = "kix-review/1") => session(id, tail, { files: files[id] });
	const old = [unpriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const sent = (pass: ReturnType<typeof sender>) =>
		pass.uploads.flatMap((u) =>
			parseUpload(u.body).records.map((r) => [r.session, r.role, r.pulls, r.cost, r.complete]),
		);

	const first = sender(env, 200, old);
	await sendPass(first.deps);
	expect(pending(env)).toEqual([]);
	// Each record names why token-max left it unpriced and the catalog that priced it.
	expect(
		first.uploads
			.flatMap((u) => parseUpload(u.body).records)
			.map((r) => [r.session, r.catalogRevision, r.models.map((m) => m.unpricedCodes)])
			.sort(),
	).toEqual([
		["exact", undefined, [undefined]],
		["rev", OLD_CATALOG, [["missing_catalog_rate"]]],
		["stuck", OLD_CATALOG, [["missing_catalog_rate"]]],
	]);
	// The exact session needs nothing; every incomplete one keeps its whole stop and the token-max that priced it.
	const kept = rememberedFiles(env);
	expect([...kept.keys()].sort()).toEqual(["rev", "stuck"]);
	expect(kept.get("rev")).toMatchObject({
		incomplete: "0.1.0",
		pending: { reviewed: { pull: "https://github.com/acme/proj/pull/7", branch: "quest/m0/a", role: "reviewing" } },
	});
	for (const each of kept.values()) expect(each.pending.rules).toBeString();

	// The same token-max sends nothing again.
	const same = sender(env, 200, old);
	await sendPass(same.deps);
	expect(same.uploads).toEqual([]);

	// A new one requeues each once: the review keeps its PR and role, priced exactly now, and is forgotten.
	const fresh = [repriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const upgraded = sender(env, 200, fresh);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(sent(upgraded).sort()).toEqual([
		["rev", "reviewing", [7], 3, true],
		["stuck", "implementing", [], 0, false],
	]);
	expect(upgraded.windows).toEqual([new Date(start)]);
	expect(pending(env)).toEqual([]);
	const after = rememberedFiles(env);
	expect([...after.keys()].sort()).toEqual(["stuck"]);
	expect(after.get("stuck")).toMatchObject({ incomplete: "0.2.0" });

	// Still incomplete under it, they are not retried on every pass.
	const again = sender(env, 200, fresh);
	again.deps.pricingKey = async () => "0.2.0";
	await sendPass(again.deps);
	expect(again.uploads).toEqual([]);

	// Quest's own catalog changing under the same token-max requeues them once too.
	for (const uploads of [1, 0]) {
		const refreshed = sender(env, 200, fresh);
		refreshed.deps.pricingKey = async () => `0.2.0 ${catalogDigest(0)}`;
		await sendPass(refreshed.deps);
		expect(refreshed.uploads).toHaveLength(uploads);
	}
});

test("automatic repricing keeps archived rollouts until attribution expires", async () => {
	const env = home();
	const root = checkout();
	const dir = tempDir();
	mkdirSync(join(dir, "sessions"));
	mkdirSync(join(dir, "archived_sessions"));
	const path = join(dir, "sessions", "rollout-old.jsonl");
	const archive = join(dir, "archived_sessions", "rollout-old.jsonl");
	writeFileSync(path, readFileSync(transcript()));
	const sessions = (file: string) => [unpriced(session("s1", "quest/m0/a", { files: [file] }))];
	queue(stopped(root), env);
	await sendPass(sender(env, 200, sessions(path)).deps);
	renameSync(path, archive);
	const next = sender(env, 200, sessions(archive));
	next.deps.pricingKey = async () => "new";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	next.clock.now += ROUTING_AGE;
	next.deps.pricingKey = async () => "newer";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	expect(remembered(env)).toEqual([]);
});

test("a heartbeat names a session once, not again for its repricing", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const s = session("s1", "quest/m0/a", { files: [transcript()] });
	const first = sender(env, 200, [unpriced(s)]);
	await sendPass(first.deps);
	await heartbeat(first.deps);
	expect(first.beats[0]!.body.ended.map((e) => e.session)).toEqual(["s1"]);
	const upgraded = sender(env, 200, [repriced(s)]);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(upgraded.uploads).toHaveLength(1);
	upgraded.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(upgraded.deps);
	expect(upgraded.beats[0]!.body.ended).toEqual([]);
});

test("a session an older quest kept only until its PR opened is forgotten, not resent or reported", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const s = unpriced(session("s1", "quest/m0/a", { files: [transcript()] }));
	await sendPass(sender(env, 200, [s]).deps);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	const [path] = readdirSync(dir).flatMap((group) =>
		readdirSync(join(dir, group)).map((name) => join(dir, group, name)),
	);
	const { incomplete: _, ...older } = JSON.parse(readFileSync(path!, "utf8"));
	writeFileSync(path!, JSON.stringify({ ...older, waiting: [] }));
	const next = sender(env, 200, [s]);
	next.deps.pricingKey = async () => "0.2.0";
	expect(await sendPass(next.deps)).toEqual([]);
	expect([next.uploads, pending(env), remembered(env)]).toEqual([[], [], []]);
});

test("a broken pricing index or version probe reports failure without blocking queued uploads", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	queue(stopped(root), env);
	await sendPass(sent.deps);
	const stray = join(env.XDG_STATE_HOME!, "quest", "records", "remembered", "bad");
	mkdirSync(stray);
	writeFileSync(join(stray, "bad.json"), "{}");
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("holds no remembered session");
	expect(sent.uploads).toHaveLength(2);
	rmSync(stray, { recursive: true });
	sent.deps.pricingKey = async () => {
		throw new Error("version failed");
	};
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("version failed");
	expect(sent.uploads).toHaveLength(3);
	expect(pending(env)).toEqual([]);
});

test("an incomplete session whose transcript is gone is forgotten, not queued, on a token-max upgrade", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const file = transcript();
	await sendPass(sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [file] }))]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	rmSync(file);
	const upgraded = sender(env, 200, []);
	upgraded.deps.pricingKey = async () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(upgraded.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual([]);
});
