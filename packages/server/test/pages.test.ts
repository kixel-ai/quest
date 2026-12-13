import { beforeAll, expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { queries } from "../dashboards/queries";
import { dashboard } from "../dashboards/server";
import { sharedClickHouse, concurrent } from "./clickhouse";
import { populate } from "./fixture";
import { seedIssues, issueEvent } from "../src/shared/issues";
import { repositoryId } from "./seed";
import { rows, type Connection } from "../src/shared/clickhouse";

let db: Connection;
let at = Date.now();
let site: ReturnType<typeof dashboard>;
const repository = "kixel-ai/quest";
const id = repositoryId(repository);
beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	await populate(db, 0.25, 16);
	site = dashboard(
		async () => "user",
		clickhouse.reader,
		{ expectedHosts: ["absent"], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) },
		() => at,
	);
});
async function get(path: string) {
	const res = await site(new Request("http://dashboard" + path));
	expect(res.status, path).toBe(200);
	return (await res.json()) as {
		data: Record<string, unknown[]> & { repositories: { seeded: unknown }[] };
		rows: { cpu_hours: number }[];
	};
}
test("every tab reads a populated store as the restricted reader", async () => {
	for (const name of Object.keys(pages)) {
		const { data } = await get("/dashboard/" + name);
		for (const key of Object.keys(pages[name as keyof typeof pages]))
			expect(Array.isArray(data[key]), key).toBe(true);
		if (name === "models") {
			expect(data.cohorts).toEqual([]);
			const [coverage] = data.assignmentCoverage as { unknown: string; total: string }[];
			expect(Number(coverage!.total)).toBeGreaterThan(0);
			expect(coverage!.unknown).toBe(coverage!.total);
		}
		if (name === "overview") {
			expect(data.releases).toMatchObject([
				{ upstream_repository: repository, tag: "v1", repository: "moq-dev/moq", current: false },
				{ upstream_repository: repository, tag: "v1", repository: "kixel-ai/site", current: true },
			]);
			expect(data.expected).toEqual(["absent"]);
			expect(data.repositories).toHaveLength(4);
			expect(data.quests.length).toBeGreaterThan(0);
			expect(data.prs.length).toBeGreaterThan(0);
			expect(data.polls.length).toBeGreaterThan(0);
			expect(data.prices.length).toBeGreaterThan(0);
			expect(data.repositories.every((r: { seeded: unknown }) => r.seeded === null)).toBe(true);
		}
	}
});
test("every report accepts its named filters and the default window", async () => {
	await concurrent(Object.keys(queries), 3, async (name) => {
		const filter = queries[name as keyof typeof queries].sql.includes("{pr:") ? "?repo=kixel-ai%2Fquest&pr=1" : "";
		const result = await get("/reports/" + name + filter);
		expect(result.rows.length).toBeLessThanOrEqual(100);
	});
	const result = await get("/reports/hostCommands?days=7");
	const source = await rows<{ hours: number }>(
		db,
		"SELECT sum(cpu_ms)/3600000 hours FROM host_gate_runs FINAL WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)",
	);
	expect(source[0]!.hours).toBeGreaterThan(0);
	expect(result.rows.reduce((n: number, x: { cpu_hours: number }) => n + x.cpu_hours, 0)).toBeCloseTo(
		source[0]!.hours,
	);
	expect((await get("/reports/pulls?repo=" + encodeURIComponent("x' OR 1=1 --"))).rows).toEqual([]);
});
test("an empty listing, issue edits, late webhooks and PRs remain distinct across refreshes", async () => {
	const start = new Date(at).toISOString();
	const base = { title: "one", number: 5, labels: [], state: "open", updated_at: start };
	const event = (issue: object) => issueEvent(db, { repository: { id, full_name: repository }, issue });
	await seedIssues(db, id, start, [
		{ ...base, pull_request: {} },
		{ ...base, number: 1 },
	]);
	await event({ ...base, labels: [{ name: "Quest" }], updated_at: new Date(at + 2000).toISOString() });
	await event({ ...base, state: "closed" });
	const current = () => get("/dashboard/overview").then((r) => r.data);
	at += 60_000;
	expect((await current()).issues).toEqual([
		{ r: repository, n: 5, t: "one", imported: true, bug: false },
		{ r: repository, n: 1, t: "one", imported: false, bug: false },
	]);
	await seedIssues(db, id, new Date(at).toISOString(), []);
	expect((await current()).issues.length).toBe(2);
	at += 60_000;
	const refreshed = await current();
	expect(refreshed.issues).toEqual([]);
	expect(refreshed.repositories.filter((r: { seeded: unknown }) => r.seeded)).toHaveLength(1);
});
