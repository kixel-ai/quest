import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import { fromBase64 } from "../src/crypto";
import * as fanout from "../src/fanout";
import { ARCHIVES, FILES, type Logged, parse, reports, STORED, Unreadable, unzip } from "../src/metrics";
import { RETRY } from "../src/repository";
import { rebuild } from "../src/views";
import { Browser, ORIGIN } from "./browser";
import { type FakeArtifact, FakeGitHub, type FakeRun } from "./fake-github";
import { behindTheLog, expectRebuilt, OBJECT_VIEWS, resetRaw, stored, viewRows } from "./raw";
import { alarm, reread, setDefaultBranch } from "./runs";
import { zip } from "./zip";

const EXAMPLE = 100;
/** Jobs in a wide matrix, each uploading an artifact of its own. */
const MATRIX = 124;
/** The metrics listing of the repository the tests measure. */
const LISTING = "/factory/metrics?repo=moq-dev/example";
/** Its folder holding the paired series most tests store. */
const NET = `${LISTING}&prefix=rust/net/`;
const INSTALLATION = 7;
const ALICE = 1;
const TREE = { "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
const NOW = Date.parse("2030-03-04T12:00:00Z");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `metrics-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

const object = () => env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

/** Delivers the completion of run `id`'s check suite, and lets the repository read what it ran. */
async function suiteDone(id: number): Promise<void> {
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(id)),
	});
	await alarm(EXAMPLE);
}

/** The repository's own database, in its object, which holds its measurements and test results. */
const index = () => fanout.index(env, EXAMPLE);

function indexed<T>(query: string, ...binds: unknown[]): Promise<T[]> {
	return index()
		.prepare(query)
		.bind(...binds)
		.all<T>()
		.then((r) => r.results);
}

/** A paired comparison's file: each round measures the base, then the head, so both commits get observations. */
const PAIRED = {
	units: { latency: "ns", instructions: "instructions" },
	samples: [
		{ commit: BASE, metrics: { "rust/net/session": { latency: { value: 100, lower_value: 95, upper_value: 105 } } } },
		{ metrics: { "rust/net/session": { latency: { value: 110 } }, "rust/mux": { instructions: { value: 4200 } } } },
		{ commit: BASE, metrics: { "rust/net/session": { latency: { value: 101 } } } },
		{ metrics: { "rust/net/session": { latency: { value: 111 } } } },
	],
};

let artifactIds = 5000;

async function artifact(name: string, created: string, files: Record<string, string>): Promise<FakeArtifact> {
	return { id: ++artifactIds, name, created, zip: await zip(files) };
}

/** A finished run on `branch` at HEAD, started a minute in, uploading `artifacts`. */
function run(id: number, artifacts: FakeArtifact[], fields: Partial<FakeRun> = {}): FakeRun {
	return {
		id,
		sha: HEAD,
		status: "completed",
		event: "schedule",
		branch: "main",
		started: at(1),
		jobs: [{ name: "bench", runner: "fedora", started: at(1), completed: at(10), conclusion: "success" }],
		artifacts,
		...fields,
	};
}

interface PointRow {
	benchmark: string;
	measure: string;
	unit: string;
	branch: string;
	run_id: number;
	attempt: number;
	artifact: string;
	sample: number;
	commit_sha: string;
	value: number;
	lower: number | null;
	upper: number | null;
}

const points = () =>
	indexed<PointRow>(
		`SELECT s.benchmark, s.measure, s.unit, s.branch, p.run_id, p.attempt, p.artifact, p.sample, p.commit_sha, p.value,
			p.lower, p.upper
		FROM metric_points p JOIN metric_series s ON s.id = p.series_id
		ORDER BY p.run_id, p.attempt, p.artifact, p.sample, s.benchmark, s.measure`,
	);

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await object().remove(EXAMPLE, INSTALLATION);
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"runs",
			"run_pulls",
			// The rows from before the move a test writes itself, which a fresh log's seed would carry into the next.
			"metric_series",
			"metric_points",
			"metric_runs",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	// The previous test's logs, which the setup's reads would otherwise replay into the views it just emptied.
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
	await auth.join(env, { id: ALICE, login: "alice" }, NOW);
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	await deliver("installation", {
		action: "created",
		installation: { id: INSTALLATION, account: { login: "moq-dev" } },
	});
	await alarm(EXAMPLE);
	alice = new Browser();
	await alice.signIn(github, "alice");
	// The setup's own daily quest counts, so each test's log holds only the reads it makes.
	await env.DB.prepare("DELETE FROM quest_days").run();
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

test("a finished run's artifacts add a point per measurement, at its commit, run, attempt, and sample", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const plain = { units: { throughput: "MB/s" }, samples: [{ metrics: { relay: { throughput: { value: 512.5 } } } }] };
	repo.runs.push(
		run(900, [
			await artifact("kixel-metrics-rust", at(5), { "metrics.json": JSON.stringify(PAIRED), "report.html": "<p>" }),
			await artifact("kixel-metrics", at(6), { "metrics.json": JSON.stringify(plain) }),
			await artifact("bench-rust", at(6), { "report.json": "{}" }),
		]),
	);
	await suiteDone(900);

	// Independently of the reader: every measure of every sample, flattened, at its sample's commit or the head.
	const expected = [
		...[plain, PAIRED].flatMap((file, f) =>
			file.samples.flatMap((sample, i) =>
				Object.entries(sample.metrics).flatMap(([benchmark, measures]) =>
					Object.entries(measures as Record<string, { value: number; lower_value?: number; upper_value?: number }>).map(
						([measure, m]) => ({
							benchmark,
							measure,
							unit: (file.units as Record<string, string>)[measure],
							branch: "main",
							run_id: 900,
							attempt: 1,
							artifact: f === 0 ? "kixel-metrics" : "kixel-metrics-rust",
							sample: i,
							commit_sha: (sample as { commit?: string }).commit ?? HEAD,
							value: m.value,
							lower: m.lower_value ?? null,
							upper: m.upper_value ?? null,
						}),
					),
				),
			),
		),
	];
	const sort = (rows: PointRow[]) =>
		[...rows].sort((a, b) =>
			JSON.stringify([a.artifact, a.sample, a.benchmark]).localeCompare(
				JSON.stringify([b.artifact, b.sample, b.benchmark]),
			),
		);
	expect(sort(await points())).toEqual(sort(expected));
	expect(await indexed("SELECT run_id, attempt, branch, points, error FROM metric_runs")).toEqual([
		{ run_id: 900, attempt: 1, branch: "main", points: 6, error: null },
	]);
	// The token stays with GitHub: storage is fetched with the signed URL alone, and only the metrics artifacts are.
	expect(github.storage).toHaveLength(2);
	expect(github.storage.every((s) => !s.authorized)).toBe(true);

	// A later read of the finished attempt, as its last job's delivery arriving late, adds nothing.
	await suiteDone(900);
	expect(await points()).toHaveLength(6);
	expect(github.storage).toHaveLength(2);

	// The top of the listing holds a folder and the series named outside any, and a search finds a series by its whole
	// name, in any case.
	const top = await alice.page(LISTING);
	expect(top).toContain("rust/");
	expect(top).toContain("512.5");
	const page = await alice.page(`${LISTING}&q=net/SESSION`);
	expect(page).toContain("rust/net/session");
	expect(page).not.toContain("512.5");
	expect(page).toContain(HEAD.slice(0, 9));
	const [series] = await indexed<{ id: number }>("SELECT id FROM metric_series WHERE benchmark = 'rust/net/session'");
	// The listing links the repository that holds it, which alone answers; a link without it, as findings filed before
	// links named it, asks every repository the person can read.
	const link = `/factory/series/${series?.id}?repository=${EXAMPLE}`;
	expect(page).toContain(link);
	for (const path of [link, `/factory/series/${series?.id}`]) {
		const history = await alice.page(path);
		expect(history).toContain(BASE.slice(0, 9));
		expect(history).toContain("95..105");
	}
	expect((await alice.fetch(`/factory/series/${series?.id}?repository=${EXAMPLE + 1}`)).status).toBe(404);
	expect((await alice.fetch("/factory/series/999999")).status).toBe(404);
});

test("each metrics archive read is kept in the raw store as GitHub served it, one that cannot be read included", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const uploads = [
		await artifact("kixel-metrics-rust", at(5), { "metrics.json": JSON.stringify(PAIRED) }),
		await artifact("kixel-metrics", at(6), { "report.json": "{}" }),
		// One expired, which sorts before another still served: that one is kept all the same.
		{ ...(await artifact("kixel-metrics-a", at(6), { "metrics.json": JSON.stringify(PAIRED) })), expired: true },
	];
	repo.runs.push(run(900, uploads));
	await suiteDone(900);
	const logged = [...(await stored(`log/repository/${EXAMPLE}/`)).values()]
		.map((text) => JSON.parse(text) as Logged)
		.filter((entry) => entry.kind === "metrics");
	expect(logged.map((entry) => entry.body.artifacts.map((a) => [a.name, fromBase64(a.zip)]))).toEqual([
		[
			["kixel-metrics", uploads[1]?.zip],
			["kixel-metrics-rust", uploads[0]?.zip],
		],
	]);
	expect(logged.map((entry) => entry.body.unreadable)).toEqual(["kixel-metrics-a expired before it was read"]);
	expect(await indexed("SELECT run_id, points, error FROM metric_runs")).toEqual([
		{ run_id: 900, points: 0, error: "kixel-metrics holds no metrics.json or junit.xml" },
	]);
});

test("a log seeded before metrics joined it copies their rows in ahead of its entries, which a rebuild then keeps", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(899, []));
	await suiteDone(899);
	// Run 899 answered missing once, which the previous Worker logged without forgetting its metrics, then served again.
	const gone = repo.runs.pop() as FakeRun;
	await reread(EXAMPLE, 899, 1);
	const [goneKey, goneText] =
		[...(await stored(`log/repository/${EXAMPLE}/`))].find(([, text]) => JSON.parse(text).kind === "run-gone") ?? [];
	if (goneKey === undefined || goneText === undefined) throw new Error("no run-gone entry");
	await env.RAW.put(goneKey, JSON.stringify({ ...JSON.parse(goneText), context: null }));
	repo.runs.push(gone);
	await suiteDone(899);
	// As the previous Worker left it: its log seeded before metrics joined it, the metrics it stored itself in D1, and
	// the repository's object not yet following the log.
	await runInDurableObject(env.LOG.get(env.LOG.idFromName(`repository/${EXAMPLE}`)), (_, state) =>
		state.storage.delete("tables"),
	);
	const db = index();
	await db.batch([db.prepare("DELETE FROM raw_cursors"), db.prepare("DELETE FROM raw_skipped")]);
	const { id } = (await env.DB.prepare(
		`INSERT INTO metric_series (repository_id, branch, benchmark, measure, unit, main)
		VALUES (?, 'main', 'rust/net/session', 'latency', 'ns', 1) RETURNING id`,
	)
		.bind(EXAMPLE)
		.first<{ id: number }>()) ?? { id: 0 };
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO metric_points (series_id, run_id, attempt, artifact, sample, commit_sha, at, value)
			VALUES (?, 899, 1, 'kixel-metrics', 0, ?, ?, 90)`,
		).bind(id, HEAD, NOW),
		env.DB.prepare(
			`INSERT INTO metric_runs (repository_id, run_id, attempt, branch, workflow_id, workflow, head_sha, at, points, main)
			VALUES (?, 899, 1, 'main', 1, 'check', ?, ?, 1, 1)`,
		).bind(EXAMPLE, HEAD, NOW),
	]);
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(65), { "metrics.json": JSON.stringify(PAIRED) })], {
			started: at(61),
		}),
	);
	await suiteDone(900);
	const logged = [...(await stored(`log/repository/${EXAMPLE}/`)).values()].map(
		(text) => JSON.parse(text) as { kind: string; context: unknown },
	);
	expect(logged.map((entry) => [entry.kind, entry.kind === "rows" ? entry.context : null])).toEqual([
		["rows", { table: "metric_points" }],
		["rows", { table: "metric_runs" }],
		["rows", { table: "metric_series" }],
		["run", null],
		["run-gone", null],
		["run", null],
		["run", null],
		["metrics", null],
	]);
	// The series the previous Worker named keeps its id.
	expect(await indexed("SELECT id FROM metric_series WHERE benchmark = 'rust/net/session'")).toEqual([{ id }]);
	expect(await points()).toHaveLength(6);
	const rows = await viewRows();
	// A seed written before 0030_drop_series_marks.sql holds judging's columns, which a rebuild leaves out.
	const [seedKey, seedText] =
		[...(await stored(`log/repository/${EXAMPLE}/`))].find(
			([, text]) => JSON.parse(text).context?.table === "metric_series",
		) ?? [];
	if (seedKey === undefined || seedText === undefined) throw new Error("no metric_series seed");
	const seed = JSON.parse(seedText) as { body: Record<string, unknown>[] };
	seed.body = seed.body.map((row) => ({ ...row, noisy_at: NOW, level_at: NOW, level_sha: HEAD }));
	await env.RAW.put(seedKey, JSON.stringify(seed));
	await db.batch(["metric_points", "metric_series", "metric_runs"].map((table) => db.prepare(`DELETE FROM ${table}`)));
	for await (const done of rebuild(env)) expect(done.skipped, done.stream).toBe(0);
	expect(await viewRows()).toEqual(rows);

	// The object restored from a copy taken after the log held run 899 but before the previous Worker stored its
	// metrics: only the seed holds them, which sorts before the restored cursor, so the next read rebuilds.
	const [firstRun] =
		[...(await stored(`log/repository/${EXAMPLE}/`))].find(([, text]) => JSON.parse(text).kind === "run") ?? [];
	await db.batch([
		...["metric_points", "metric_series", "metric_runs"].map((table) => db.prepare(`DELETE FROM ${table}`)),
		db.prepare("DELETE FROM raw_cursors WHERE stream = ?").bind(`joined/repository/${EXAMPLE}`),
		db.prepare("UPDATE raw_cursors SET key = ? WHERE stream = ?").bind(firstRun, `repository/${EXAMPLE}`),
	]);
	repo.runs.push(run(901, [], { started: at(121) }));
	await suiteDone(901);
	expect(await points()).toHaveLength(6);
});

test("a malformed or oversized artifact stores nothing from its run, which the page shows unread", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const good = { "metrics.json": JSON.stringify(PAIRED) };
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), good)]));
	await suiteDone(900);
	expect(await points()).toHaveLength(5);

	// One good artifact beside a bad one stores neither.
	const bad = JSON.stringify({ ...PAIRED, extra: 1 });
	repo.runs.push(
		run(
			901,
			[
				await artifact("kixel-metrics-a", at(65), good),
				await artifact("kixel-metrics-b", at(65), { "metrics.json": bad }),
			],
			{ started: at(61) },
		),
	);
	await suiteDone(901);
	expect(await points()).toHaveLength(5);
	expect(await indexed("SELECT run_id, points, error FROM metric_runs ORDER BY run_id")).toEqual([
		{ run_id: 900, points: 5, error: null },
		{ run_id: 901, points: 0, error: 'malformed metrics.json: the file has an unknown field "extra"' },
	]);
	const page = await alice.page(NET);
	expect(page).toContain("went unread: malformed metrics.json");
	expect(page).toContain("Its workflow&#39;s latest run went unread");

	// Oversized, as listed and as inflated past what the archive declares, and a ZIP64 archive.
	const huge: FakeArtifact = { ...(await artifact("kixel-metrics", at(125), good)), size: ARCHIVES + 1 };
	const bomb = await artifact("kixel-metrics", at(185), good);
	bomb.zip = await zip(good, { size: 10 });
	// A small archive may declare a file past the inflated budget, which its own error names.
	const wide = await artifact("kixel-metrics", at(95), good);
	wide.zip = await zip(good, { size: FILES + 1 });
	repo.runs.push(
		run(902, [huge], { started: at(121) }),
		run(903, [bomb], { started: at(181) }),
		run(905, [wide], { started: at(91) }),
	);
	await suiteDone(902);
	await suiteDone(903);
	await suiteDone(905);
	expect(await points()).toHaveLength(5);
	expect(await indexed("SELECT run_id, error FROM metric_runs WHERE run_id > 901 ORDER BY run_id")).toEqual([
		{
			run_id: 902,
			error: `kixel-metrics is ${ARCHIVES + 1} bytes, over the ${ARCHIVES} compressed bytes left to read`,
		},
		{ run_id: 903, error: "not a zip archive: metrics.json inflates past its declared size" },
		{
			run_id: 905,
			error: `metrics.json is ${FILES + 1} bytes inflated, over the ${FILES} inflated bytes left to read`,
		},
	]);

	// A good run after them reads again, and the series no longer shows unread.
	repo.runs.push(run(904, [await artifact("kixel-metrics", at(245), good)], { started: at(241) }));
	await suiteDone(904);
	expect(await points()).toHaveLength(10);
	expect(await alice.page(LISTING)).not.toContain("went unread");
});

/** A JUnit file of `cases`, each a class, a name, and whether it failed. */
const suite = (...cases: [string, string, boolean?][]) =>
	`<testsuite>${cases.map(([c, n, fail]) => `<testcase classname="${c}" name="${n}">${fail ? "<failure/>" : ""}</testcase>`).join("")}</testsuite>`;

test("an artifact of per-task reports reads each as its own unit, beside a root report", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const one = (value: number) =>
		JSON.stringify({ units: { latency: "ns" }, samples: [{ metrics: { b: { latency: { value } } } }] });
	// `quest run --report`'s directory: a plain task, and a Cargo task with two crates.
	const files = {
		"lint/junit.xml": suite(["t", "same", true]),
		"lint/metrics.json": one(1),
		"test/net/junit.xml": suite(["t", "same", true], ["t", "other"]),
		"test/net/metrics.json": one(2),
		"test/mux/junit.xml": suite(["t", "same"]),
		"junit.xml": suite(["t", "unrelated", true]),
	};
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), files)]));
	await suiteDone(900);
	expect(await indexed("SELECT run_id, points, error FROM metric_runs")).toEqual([
		{ run_id: 900, points: 2, error: null },
	]);
	expect((await points()).map((p) => [p.artifact, p.value])).toEqual([
		["kixel-metrics/lint", 1],
		["kixel-metrics/test/net", 2],
	]);
	// The same test name in two reports is two tests, each failing or passing in its own.
	expect(await indexed("SELECT artifact, test FROM test_results ORDER BY artifact")).toEqual([
		{ artifact: "kixel-metrics", test: "t::unrelated" },
		{ artifact: "kixel-metrics/lint", test: "t::same" },
		{ artifact: "kixel-metrics/test/net", test: "t::same" },
	]);
	expect(await indexed("SELECT artifact, length(hashes) / 16 AS passed FROM test_passes ORDER BY artifact")).toEqual([
		{ artifact: "kixel-metrics", passed: 0 },
		{ artifact: "kixel-metrics/lint", passed: 0 },
		{ artifact: "kixel-metrics/test/mux", passed: 1 },
		{ artifact: "kixel-metrics/test/net", passed: 1 },
	]);
	const [series] = await indexed<{ id: number }>("SELECT id FROM metric_series");
	const history = await alice.page(`/factory/series/${series?.id}?repository=${EXAMPLE}`);
	expect(history).toContain("Test failures for these points (2)");
	expect(history).toContain("t::same");
	expect(history).not.toContain("t::unrelated");
	const requests = vi.spyOn(github, "fetch");
	await suiteDone(900);
	expect(requests.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/artifacts"))).toEqual([]);
	expect(await indexed("SELECT id, attempt FROM judged_runs")).toEqual([{ id: 900, attempt: 1 }]);
});

// The directory `quest run --all --report out` wrote for a plain task, `lint`, and a Cargo task, `test`, over a two-crate
// workspace, zipped with `zip -r` from inside it (so with directory entries): each junit.xml holds one passing test, and
// lint's metrics.json one point.
const REAL_REPORT =
	"UEsDBAoAAAAAAI22e10AAAAAAAAAAAAAAAAFABwAbGludC9VVAkAAyl6CmsqegprdXgLAAEE6AMAAAToAwAAUEsDBBQAAAAIAI22e105iybOLwAAAD0AAAAOABwAbGludC9qdW5pdC54bWxVVAkAAyl6CmspegprdXgLAAEE6AMAAAToAwAAsylJLS4pLs0sSbWzATGTE4tTFZJzEouL8xJzU22VSpQUIIxiIKmkb2ejj9DABQBQSwMEFAAAAAgAjbZ7XU86DchCAAAAUQAAABEAHABsaW50L21ldHJpY3MuanNvblVUCQADKXoKayl6Cmt1eAsAAQToAwAABOgDAACrVirNyywpVrKqVspJLEnNS65UslLKK1aq1VEqTswtyEkFSkVXK+WmlhRlJoOVJaGorVYqS8wpTVWyMqwFgthaLgBQSwMECgAAAAAAjbZ7XQAAAAAAAAAAAAAAAAUAHAB0ZXN0L1VUCQADKXoKayp6Cmt1eAsAAQToAwAABOgDAABQSwMECgAAAAAAjbZ7XQAAAAAAAAAAAAAAAAcAHAB0ZXN0L2IvVVQJAAMpegprKnoKa3V4CwABBOgDAAAE6AMAAFBLAwQUAAAACACNtntdOYsmzi8AAAA9AAAAEAAcAHRlc3QvYi9qdW5pdC54bWxVVAkAAyl6CmspegprdXgLAAEE6AMAAAToAwAAsylJLS4pLs0sSbWzATGTE4tTFZJzEouL8xJzU22VSpQUIIxiIKmkb2ejj9DABQBQSwMECgAAAAAAjbZ7XQAAAAAAAAAAAAAAAAcAHAB0ZXN0L2EvVVQJAAMpegprKnoKa3V4CwABBOgDAAAE6AMAAFBLAwQUAAAACACNtntdOYsmzi8AAAA9AAAAEAAcAHRlc3QvYS9qdW5pdC54bWxVVAkAAyl6CmspegprdXgLAAEE6AMAAAToAwAAsylJLS4pLs0sSbWzATGTE4tTFZJzEouL8xJzU22VSpQUIIxiIKmkb2ejj9DABQBQSwECHgMKAAAAAACNtntdAAAAAAAAAAAAAAAABQAYAAAAAAAAABAA7UEAAAAAbGludC9VVAUAAyl6Cmt1eAsAAQToAwAABOgDAABQSwECHgMUAAAACACNtntdOYsmzi8AAAA9AAAADgAYAAAAAAABAAAApIE/AAAAbGludC9qdW5pdC54bWxVVAUAAyl6Cmt1eAsAAQToAwAABOgDAABQSwECHgMUAAAACACNtntdTzoNyEIAAABRAAAAEQAYAAAAAAABAAAApIG2AAAAbGludC9tZXRyaWNzLmpzb25VVAUAAyl6Cmt1eAsAAQToAwAABOgDAABQSwECHgMKAAAAAACNtntdAAAAAAAAAAAAAAAABQAYAAAAAAAAABAA7UFDAQAAdGVzdC9VVAUAAyl6Cmt1eAsAAQToAwAABOgDAABQSwECHgMKAAAAAACNtntdAAAAAAAAAAAAAAAABwAYAAAAAAAAABAA7UGCAQAAdGVzdC9iL1VUBQADKXoKa3V4CwABBOgDAAAE6AMAAFBLAQIeAxQAAAAIAI22e105iybOLwAAAD0AAAAQABgAAAAAAAEAAACkgcMBAAB0ZXN0L2IvanVuaXQueG1sVVQFAAMpegprdXgLAAEE6AMAAAToAwAAUEsBAh4DCgAAAAAAjbZ7XQAAAAAAAAAAAAAAAAcAGAAAAAAAAAAQAO1BPAIAAHRlc3QvYS9VVAUAAyl6Cmt1eAsAAQToAwAABOgDAABQSwECHgMUAAAACACNtntdOYsmzi8AAAA9AAAAEAAYAAAAAAABAAAApIF9AgAAdGVzdC9hL2p1bml0LnhtbFVUBQADKXoKa3V4CwABBOgDAAAE6AMAAFBLBQYAAAAACAAIAIcCAAD2AgAAAAA=";

test("a zip of a real quest run --report directory reads one report per task and crate", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const real = await artifact("kixel-metrics-linux", at(5), {});
	real.zip = fromBase64(REAL_REPORT);
	repo.runs.push(run(920, [real]));
	await suiteDone(920);
	expect(await indexed("SELECT points, error FROM metric_runs WHERE run_id = 920")).toEqual([
		{ points: 1, error: null },
	]);
	expect((await points()).map((p) => p.artifact)).toEqual(["kixel-metrics-linux/lint"]);
	expect(await indexed("SELECT artifact, length(hashes) / 16 AS passed FROM test_passes ORDER BY artifact")).toEqual([
		{ artifact: "kixel-metrics-linux/lint", passed: 1 },
		{ artifact: "kixel-metrics-linux/test/a", passed: 1 },
		{ artifact: "kixel-metrics-linux/test/b", passed: 1 },
	]);
});

test("an attempt whose per-task report sits too deep, climbs out, or is too large stays unread, with the reason", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const good = JSON.stringify(PAIRED);
	const cases: [Record<string, string>, string, { size?: number }?][] = [
		[{ "a/b/c/metrics.json": good }, "a/b/c/metrics.json is more than two directories down"],
		[{ "a/../metrics.json": good }, "a/../metrics.json has an empty, . or .. segment in its path"],
		[
			{ "a/metrics.json": good },
			`a/metrics.json is ${FILES + 1} bytes inflated, over the ${FILES} inflated bytes left to read`,
			{ size: FILES + 1 },
		],
	];
	for (const [i, [files, error, opts]] of cases.entries()) {
		const bad = await artifact("kixel-metrics", at(5 + i * 60), {});
		bad.zip = await zip(files, opts);
		repo.runs.push(run(910 + i, [bad], { started: at(1 + i * 60) }));
		await suiteDone(910 + i);
		expect(await indexed("SELECT points, error FROM metric_runs WHERE run_id = ?", 910 + i)).toEqual([
			{ points: 0, error },
		]);
	}
	expect(await points()).toHaveLength(0);
});

/** A file near moq's Nightly in shape, `benchmarks` of four measures in each of `samples` samples, as repetitive as its runs. */
function big(benchmarks: number, samples: number): string {
	const units = { latency: "ns", instructions: "instructions", cycles: "cycles", bytes: "B" };
	const list = Array.from({ length: samples }, (_, s) => ({
		metrics: Object.fromEntries(
			Array.from({ length: benchmarks }, (_, i) => {
				const v = 1000 + ((i * 7919) % 5000) + ((i * 31 + s * 17) % 3);
				return [
					`rust/crate${i % 40}/group_${i % 97}/bench_function_${i}`,
					{
						latency: { value: v, lower_value: v - 1.5, upper_value: v + 2.5 },
						instructions: { value: Math.round(v * 3.7) },
						cycles: { value: Math.round(v * 5.1) },
						bytes: { value: Math.round(v / 3) },
					},
				];
			}),
		),
	}));
	return JSON.stringify({ units, samples: list });
}

test("a run near the files budget is stored whole, judged against its history, and shown", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// Over 140,000 points: more than a call may take as arguments, and 12,000 series to match against its own.
	const file = big(3000, 12);
	expect(file.length).toBeGreaterThan(FILES / 2);
	expect(file.length).toBeLessThan(FILES);
	for (const [id, minutes] of [
		[900, 5],
		[901, 65],
	] as const) {
		const upload = await artifact("kixel-metrics", at(minutes), { "metrics.json": file });
		repo.runs.push(run(id, [upload], { started: at(minutes - 4) }));
		await suiteDone(id);
	}
	expect(await indexed("SELECT run_id, points, error FROM metric_runs ORDER BY run_id")).toEqual([
		{ run_id: 900, points: 144_000, error: null },
		{ run_id: 901, points: 144_000, error: null },
	]);
	expect(await indexed("SELECT count(*) AS n FROM metric_series")).toEqual([{ n: 12_000 }]);
	expect(await indexed("SELECT count(*) AS n FROM metric_points")).toEqual([{ n: 288_000 }]);
	expect(await alice.page(`${LISTING}&prefix=rust/crate39/group_89/`)).toContain(">bench_function_2999</a>");
});

test("an attempt whose points fill the files budget is read whole", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// The most points the budget holds: short names, each measure the least JSON a point takes, so the estimate the
	// writes are batched by is the most it can be for the bytes read.
	const names = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"];
	const sample = {
		metrics: Object.fromEntries(names.map((b) => [b, Object.fromEntries(names.map((m) => [m, { value: 1 }]))])),
	};
	const units = Object.fromEntries(names.map((m) => [m, "u"]));
	const per = JSON.stringify(sample).length + 1;
	const file = JSON.stringify({
		units,
		samples: Array.from({ length: Math.floor((FILES - 4096) / per) }, () => sample),
	});
	expect(file.length).toBeLessThan(FILES);
	expect(file.length).toBeGreaterThan(FILES - per - 4096);
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": file })]));
	await suiteDone(900);
	expect(await indexed("SELECT run_id, error FROM metric_runs")).toEqual([{ run_id: 900, error: null }]);
});

test("an attempt whose long benchmark names, shared by many measures, would bind too much to store is unreadable", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// Under `FILES`, but each point spells out its 1,024-character benchmark when written: about 30 times its bytes.
	const names = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"];
	const units = Object.fromEntries(names.map((m) => [m, "u"]));
	const benchmark = "b".repeat(1024);
	const sample = { metrics: { [benchmark]: Object.fromEntries(names.map((m) => [m, { value: 1 }])) } };
	const per = JSON.stringify(sample).length + 1;
	const file = JSON.stringify({
		units,
		samples: Array.from({ length: Math.floor((FILES - 4096) / per) }, () => sample),
	});
	expect(file.length).toBeLessThan(FILES);
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": file })]));
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await alarm(EXAMPLE);
	expect(await indexed("SELECT run_id, points, error FROM metric_runs")).toEqual([
		{ run_id: 900, points: 0, error: `its points and test results take over the ${STORED} bytes an attempt may store` },
	]);
});

test("an attempt with an artifact per job of a wide matrix is read whole", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = JSON.stringify(PAIRED);
	const uploads = [];
	for (let job = 0; job < MATRIX; job++)
		uploads.push(await artifact(`kixel-metrics-${job}`, at(5), { "metrics.json": file }));
	repo.runs.push(run(900, uploads));
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await alarm(EXAMPLE);
	expect(await indexed("SELECT count(DISTINCT artifact) AS n FROM metric_points")).toEqual([{ n: MATRIX }]);
});

test("an attempt with a JUnit artifact per job of a wide matrix is read whole", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="relay"><testcase classname="relay" name="send"/><testcase classname="relay" name="reconnect"><failure/></testcase></testsuite></testsuites>`;
	const uploads = [];
	for (let job = 0; job < MATRIX; job++)
		uploads.push(await artifact(`kixel-metrics-${job}`, at(5), { "junit.xml": file }));
	repo.runs.push(run(900, uploads));
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await alarm(EXAMPLE);
	expect(await indexed("SELECT count(*) AS n FROM test_passes")).toEqual([{ n: MATRIX }]);
	expect(await indexed("SELECT count(*) AS n FROM test_results")).toEqual([{ n: MATRIX }]);
});

test("an attempt whose JUnit file repeats a long suite name in every failing test would bind too much to store and is unreadable", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// Under `FILES`, but each failing test's stored name spells out its 1,000-character suite: about 25 times its bytes.
	const suite = "s".repeat(1000);
	const cases: string[] = [];
	for (let i = 0; i < 150_000; i++) cases.push(`<testcase name="t${i}"><failure/></testcase>`);
	const file = `<testsuites><testsuite name="${suite}">${cases.join("")}</testsuite></testsuites>`;
	expect(file.length).toBeLessThan(FILES);
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "junit.xml": file })]));
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await alarm(EXAMPLE);
	expect(await indexed("SELECT run_id, error FROM metric_runs")).toEqual([
		{ run_id: 900, error: `its points and test results take over the ${STORED} bytes an attempt may store` },
	]);
	expect(await indexed("SELECT count(*) AS n FROM test_results")).toEqual([{ n: 0 }]);
});

test("a repository object whose views were never built builds them before anything reads them", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(PAIRED) })]));
	await suiteDone(900);
	const before = await points();
	expect(before.length).toBeGreaterThan(0);
	// As the deploy that moved them left it: views and cursor still to build, and this object never having derived them.
	await index().batch(
		[...OBJECT_VIEWS, "raw_cursors", "raw_skipped"].map((table) => index().prepare(`DELETE FROM ${table}`)),
	);
	await runInDurableObject(object(), (_, state) => state.storage.delete(["raw:at:object", "raw:derived"]));
	expect(await points()).toEqual(before);
});

test("a rerun of the same commit adds a second observation, and one that uploads nothing adds none", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	const first = await artifact("kixel-metrics", at(5), file);
	repo.runs.push(run(900, [first]));
	await suiteDone(900);

	// The rerun overwrites the artifact, as `overwrite: true` does: the first attempt's points stay.
	const second = await artifact("kixel-metrics", at(65), file);
	const latest = repo.runs[0] as FakeRun;
	Object.assign(latest, {
		attempt: 2,
		started: at(61),
		earlier: [latest.jobs ?? []],
		earlierStarted: [at(1)],
		artifacts: [second],
	});
	await suiteDone(900);
	const rows = await points();
	expect(rows).toHaveLength(10);
	expect(rows.filter((r) => r.attempt === 2).map(({ attempt: _, ...r }) => r)).toEqual(
		rows.filter((r) => r.attempt === 1).map(({ attempt: _, ...r }) => r),
	);

	// A third attempt that reran only a job that uploads no metrics keeps the second's artifact, which it did not make.
	Object.assign(latest, {
		attempt: 3,
		started: at(121),
		earlier: [latest.jobs ?? [], latest.jobs ?? []],
		earlierStarted: [at(1), at(61)],
	});
	await suiteDone(900);
	expect(await points()).toHaveLength(10);
	expect(await indexed("SELECT attempt FROM metric_runs ORDER BY attempt")).toEqual([{ attempt: 1 }, { attempt: 2 }]);
});

test("an attempt read late, after a rerun uploaded, takes only its own artifacts", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	// Both attempts' artifacts, under names carrying the attempt, before either attempt was read.
	repo.runs.push(
		run(900, [await artifact("kixel-metrics-1", at(5), file), await artifact("kixel-metrics-2", at(65), file)], {
			attempt: 2,
			started: at(61),
			earlier: [[]],
			earlierStarted: [at(1)],
		}),
	);
	await suiteDone(900);
	expect(await indexed("SELECT DISTINCT attempt, artifact FROM metric_points ORDER BY attempt")).toEqual([
		{ attempt: 1, artifact: "kixel-metrics-1" },
		{ attempt: 2, artifact: "kixel-metrics-2" },
	]);
});

test("a run without a metrics artifact changes nothing, and a fork's branch never feeds the repository's", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(900, [await artifact("bench-rust", at(5), { "metrics.json": JSON.stringify(PAIRED) })]));
	await suiteDone(900);
	expect(await indexed("SELECT * FROM metric_runs")).toEqual([]);
	expect(await indexed("SELECT * FROM metric_series")).toEqual([]);
	expect(github.storage).toEqual([]);

	repo.runs.push(
		run(901, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(PAIRED) })], {
			event: "pull_request",
			fork: "mallory",
		}),
	);
	await suiteDone(901);
	expect(await indexed("SELECT DISTINCT branch FROM metric_series")).toEqual([{ branch: "mallory:main" }]);
});

test("a failed download leaves the attempt unread until a read succeeds, then stores it once", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(PAIRED) })]));
	github.lose = (method, path) => method === "GET" && path.endsWith("/zip");
	await suiteDone(900);
	// Its row says what GitHub answered, that it finished; that nothing of it is judged yet is noted apart.
	expect(await indexed("SELECT conclusion FROM runs")).toEqual([{ conclusion: "success" }]);
	expect(await indexed("SELECT * FROM judged_runs")).toEqual([]);
	expect(await indexed("SELECT * FROM metric_runs")).toEqual([]);
	// Not before its wait ends.
	await alarm(EXAMPLE);
	expect(await indexed("SELECT * FROM judged_runs")).toEqual([]);
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(EXAMPLE);
	expect(await indexed("SELECT id, attempt FROM judged_runs")).toEqual([{ id: 900, attempt: 1 }]);
	expect(await points()).toHaveLength(5);
});

test("a run GitHub no longer has loses its points", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(PAIRED) })]));
	await suiteDone(900);
	expect(await points()).toHaveLength(5);
	repo.runs.length = 0;
	await reread(EXAMPLE, 900, 1);
	expect(await points()).toEqual([]);
	expect(await indexed("SELECT * FROM metric_runs")).toEqual([]);
	expect(await indexed("SELECT * FROM metric_series")).toEqual([]);
});

test("a series' latest point is its run's head, even when a base sample is listed after it", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = {
		units: { latency: "ns" },
		samples: [
			{ metrics: { session: { latency: { value: 111 } } } },
			{ commit: BASE, metrics: { session: { latency: { value: 101 } } } },
		],
	};
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(file) })]));
	await suiteDone(900);
	const page = await alice.page(LISTING);
	expect(page).toContain(
		`111</span> <span class="text-xs whitespace-nowrap">at <a href="https://github.com/moq-dev/example/actions/runs/900/attempts/1">${HEAD.slice(0, 9)}`,
	);
	expect(page).not.toContain(BASE.slice(0, 9));
	// Its page and sparkline order the same way: the head's sample is the newest.
	const [series] = await indexed<{ id: number }>("SELECT id FROM metric_series");
	const history = await alice.page(`/factory/series/${series?.id}`);
	expect(history.indexOf(HEAD.slice(0, 9))).toBeGreaterThan(-1);
	expect(history.indexOf(HEAD.slice(0, 9))).toBeLessThan(history.indexOf(BASE.slice(0, 9)));
});

test("points of an attempt whose run is not recorded yet are not shown, and the last recorded stay", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { units: { latency: "ns" }, samples: [{ metrics: { session: { latency: { value: 111 } } } }] };
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(file) })]));
	await suiteDone(900);
	// A later replay still writing, or one cut short: newer points, no run recorded.
	behindTheLog();
	await index()
		.prepare(
			`INSERT INTO metric_points (series_id, run_id, attempt, artifact, sample, commit_sha, at, value)
		SELECT id, 950, 1, 'kixel-metrics', 0, ?, ?, 7777 FROM metric_series`,
		)
		.bind(HEAD, NOW + 60 * 60 * 1000)
		.run();
	const page = await alice.page(LISTING);
	expect(page).toContain(
		`111</span> <span class="text-xs whitespace-nowrap">at <a href="https://github.com/moq-dev/example/actions/runs/900/attempts/1">${HEAD.slice(0, 9)}`,
	);
	expect(page).not.toContain("7777");
	const [series] = await indexed<{ id: number }>("SELECT id FROM metric_series");
	const history = await alice.page(`/factory/series/${series?.id}`);
	expect(history).toContain("111");
	expect(history).not.toContain("7777");
});

test("the reader takes a stored or deflated file and refuses what it cannot read whole", async () => {
	const text = JSON.stringify(PAIRED);
	const read = async (bytes: Uint8Array, limit = FILES) =>
		new TextDecoder().decode(await unzip(bytes).read("metrics.json", limit));
	expect(await read(await zip({ "metrics.json": text }))).toBe(text);
	expect(await read(await zip({ "a/metrics.json": "x", "metrics.json": text }, { stored: true }))).toBe(text);
	const refuses = (bytes: Uint8Array | Promise<Uint8Array>, limit = FILES) =>
		expect(Promise.resolve(bytes).then((b) => read(b, limit))).rejects.toThrow(Unreadable);
	await refuses(new TextEncoder().encode("not a zip"));
	expect(unzip(await zip({ "a/other.json": text, "metrics.json": text })).names).toEqual([
		"a/other.json",
		"metrics.json",
	]);
	await refuses(zip({ "other.json": text }));
	await refuses(zip({ "metrics.json": text }), text.length - 1);
	await refuses(zip({ "metrics.json": text }, { size: text.length + 1 }));
	const truncated = await zip({ "metrics.json": text });
	await refuses(truncated.subarray(0, truncated.length - 30));
	const encrypted = await zip({ "metrics.json": text });
	const end = encrypted.length - 22;
	const central = new DataView(encrypted.buffer).getUint32(end + 16, true);
	encrypted[central + 8] = 9;
	await refuses(encrypted);
	const zip64 = await zip({ "metrics.json": text });
	new DataView(zip64.buffer).setUint32(zip64.length - 22 + 16, 0xffffffff, true);
	await refuses(zip64);
});

test("reports sit at the root, or one or two directories down, and nowhere else", () => {
	expect(
		reports([
			"metrics.json",
			"build/",
			"build/junit.xml",
			"test/metrics.json",
			"test/junit.xml",
			"test/a/junit.xml",
			"x.txt",
		]),
	).toEqual([
		{ dir: "", metrics: "metrics.json", junit: null },
		{ dir: "build", metrics: null, junit: "build/junit.xml" },
		{ dir: "test", metrics: "test/metrics.json", junit: "test/junit.xml" },
		{ dir: "test/a", metrics: null, junit: "test/a/junit.xml" },
	]);
	expect(reports(["notes/deep/er/than/it.txt"])).toEqual([]);
	for (const name of [
		"a/b/c/junit.xml",
		"a/../metrics.json",
		"./junit.xml",
		"a//junit.xml",
		"/junit.xml",
		"a/./b/junit.xml",
		"test\\net\\junit.xml",
		"a\n1/junit.xml",
	])
		expect(() => reports([name]), name).toThrow(Unreadable);
});

test("the parser refuses any missing, extra, or ill-typed field", () => {
	const file = (samples: unknown, units: unknown = { latency: "ns" }) => JSON.stringify({ units, samples });
	const ok = { metrics: { a: { latency: { value: 1 } } } };
	expect([...parse(file([ok]), HEAD)]).toEqual([
		{ benchmark: "a", measure: "latency", unit: "ns", sample: 0, commit: HEAD, value: 1, lower: null, upper: null },
	]);
	const cases: [string, string][] = [
		["[]", "not an object"],
		[file([]), "samples is not a non-empty list"],
		[file([ok], { latency: 1 }), "unit is not a string"],
		[file([{ ...ok, extra: 1 }]), 'sample 0 has an unknown field "extra"'],
		[file([{ ...ok, commit: "abc" }]), "not a full commit ID"],
		[file([{ metrics: {} }]), "metrics is not a non-empty object"],
		[file([{ metrics: { a: {} } }]), "a is not a non-empty object"],
		[file([{ metrics: { a: { throughput: { value: 1 } } } }]), "throughput has no unit"],
		[file([{ metrics: { a: { latency: { value: "1" } } } }]), "value is not a finite number"],
		[file([{ metrics: { a: { latency: { value: 1, lower_value: 2 } } } }]), "outside its bounds"],
		[file([{ metrics: { a: { latency: { value: 1, mean: 2 } } } }]), 'unknown field "mean"'],
		[file([{ metrics: { "a\nb": { latency: { value: 1 } } } }]), "bad benchmark name"],
		[file([{ metrics: { ["x".repeat(1025)]: { latency: { value: 1 } } } }]), "bad benchmark name"],
		[`${file([ok])}x`, "not JSON"],
	];
	for (const [text, why] of cases) expect(() => parse(text, HEAD), text.slice(0, 80)).toThrow(why);
});

test("a point's stored size counts its names' UTF-8 bytes, not their characters", () => {
	// "é" is 2 bytes and "€" 3: each point binds 2 + 3 + 2 + 80 bytes, twice as many points as names.
	const text = JSON.stringify({
		units: { "€": "ns" },
		samples: [{ metrics: { é: { "€": { value: 1 } } } }, { metrics: { é: { "€": { value: 2 } } } }],
	});
	expect(parse(text, HEAD).size).toBe(2 * (2 + 3 + 2 + 80));
});

test("a run whose fork GitHub no longer has is unread, never the repository's own branch", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), file)], { event: "pull_request", fork: null }));
	await suiteDone(900);
	expect(await indexed("SELECT * FROM metric_series")).toEqual([]);
	expect(await indexed("SELECT branch, error FROM metric_runs")).toEqual([
		{ branch: "", error: "its run names no branch of a repository GitHub still has" },
	]);
});

test("a workflow's unread metrics stay shown when another of the same name reads", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const good = { "metrics.json": JSON.stringify(PAIRED) };
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": "{}" })], { workflow: 2 }),
		run(901, [await artifact("kixel-metrics", at(65), good)], { started: at(61) }),
	);
	await suiteDone(900);
	await suiteDone(901);
	expect(await points()).toHaveLength(5);
	expect(await alice.page(LISTING)).toContain("went unread: malformed metrics.json: units is not an object");
});

test("the branch menu offers a branch that only went unread, and a sole branch beside an empty default", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const menu = (page: string) => {
		const start = page.indexOf(">Branch:</span>");
		return start < 0 ? "" : page.slice(start, page.indexOf("</details>", start));
	};
	expect(await alice.page(LISTING)).not.toContain(">Branch:</span>");

	// Its first upload is malformed, so it holds no series, only the unread run.
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": "{}" })], { event: "push", branch: "topic" }),
	);
	await suiteDone(900);
	expect(await indexed("SELECT * FROM metric_series")).toEqual([]);
	const offered = menu(await alice.page(LISTING));
	expect(offered).toContain('href="/factory/metrics?repo=moq-dev%2Fexample&amp;branch=topic"');
	expect(offered).toMatch(/topic<span[^>]*> 1 unread<\/span>/);
	expect(await alice.page(`${LISTING}&branch=topic`)).toContain("went unread: malformed metrics.json");

	// Once it reads, it is offered by its series though the default branch has none.
	repo.runs.push(
		run(901, [await artifact("kixel-metrics", at(65), { "metrics.json": JSON.stringify(PAIRED) })], {
			event: "push",
			branch: "topic",
			started: at(61),
		}),
	);
	await suiteDone(901);
	expect(menu(await alice.page(LISTING))).toMatch(
		/>Default branch<\/span><span[^>]*>0<\/span>[\s\S]*>topic<\/span><span[^>]*>2</,
	);
});

test("an unread run ages out of the page with the series, and its reason is capped", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const key = "k".repeat(100_000);
	const bad = { "metrics.json": JSON.stringify({ ...PAIRED, [key]: 1 }) };
	const old = -31 * 24 * 60;
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(old + 5), bad)], { started: at(old + 1) }));
	repo.runs.push(run(901, [await artifact("kixel-metrics", at(5), bad)], { branch: "live" }));
	await suiteDone(900);
	await suiteDone(901);
	const [first, second] = await indexed<{ run_id: number; error: string }>(
		"SELECT run_id, error FROM metric_runs ORDER BY run_id",
	);
	expect([first?.error.length, second?.error.length]).toEqual([1000, 1000]);
	// A branch's unread run is shown on that branch's listing.
	const page = await alice.page(`${LISTING}&branch=live`);
	expect(page).toContain("/actions/runs/901/");
	expect(page).not.toContain("/actions/runs/900/");
	expect(await alice.page(LISTING)).not.toContain("/actions/runs/90");
});

test("storage refusing an artifact leaves it unread, but an outage retries", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(PAIRED) })]));
	const stored = (status: number) =>
		vi.mocked(fetch).mockImplementation((input, init) => {
			const req = new Request(input, init);
			return new URL(req.url).host === "storage.fake"
				? Promise.resolve(new Response("no", { status }))
				: github.fetch(input, init);
		});
	// A first refusal alone, as an expired signed URL, is retried with a fresh one.
	let refused = 1;
	vi.mocked(fetch).mockImplementation((input, init) => {
		const req = new Request(input, init);
		return new URL(req.url).host === "storage.fake" && refused-- > 0
			? Promise.resolve(new Response("expired", { status: 403 }))
			: github.fetch(input, init);
	});
	await suiteDone(900);
	expect(await points()).toHaveLength(5);
	repo.runs.push(
		run(901, [await artifact("kixel-metrics", at(65), { "metrics.json": JSON.stringify(PAIRED) })], {
			started: at(61),
		}),
	);
	stored(503);
	await suiteDone(901);
	expect(await indexed("SELECT run_id FROM metric_runs")).toEqual([{ run_id: 900 }]);
	stored(403);
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(EXAMPLE);
	expect(await indexed("SELECT run_id, points, error FROM metric_runs ORDER BY run_id")).toEqual([
		{ run_id: 900, points: 5, error: null },
		{ run_id: 901, points: 0, error: "kixel-metrics was refused by storage with 403" },
	]);
	expect(await indexed("SELECT conclusion FROM runs")).toEqual([{ conclusion: "success" }, { conclusion: "success" }]);
});

test("only the default branch keeps its history past the window", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	const day = 24 * 60;
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(-40 * day + 5), file)], { started: at(-40 * day + 1) }),
		run(901, [await artifact("kixel-metrics", at(-20 * day + 5), file)], {
			started: at(-20 * day + 1),
			branch: "topic",
		}),
	);
	await suiteDone(900);
	await suiteDone(901);
	// Within the window on its own day, the topic's run stays.
	expect(await indexed("SELECT DISTINCT branch FROM metric_series ORDER BY branch")).toEqual([
		{ branch: "main" },
		{ branch: "topic" },
	]);
	expect(await indexed("SELECT run_id FROM metric_runs ORDER BY run_id")).toEqual([{ run_id: 900 }, { run_id: 901 }]);
	vi.setSystemTime(NOW + 20 * day * 60_000);
	repo.runs.push(run(902, [await artifact("kixel-metrics", at(20 * day + 5), file)], { started: at(20 * day + 1) }));
	await suiteDone(902);
	expect(await indexed("SELECT DISTINCT branch FROM metric_series")).toEqual([{ branch: "main" }]);
	expect(await indexed("SELECT run_id FROM metric_runs ORDER BY run_id")).toEqual([{ run_id: 900 }, { run_id: 902 }]);
});

test("a tiny value is shown to four significant digits, never as zero", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { units: { energy: "J" }, samples: [{ metrics: { tiny: { energy: { value: 1.23456e-25 } } } }] };
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(file) })]));
	await suiteDone(900);
	expect(await alice.page(LISTING)).toContain("0.0000000000000000000000001235");
});

test("renaming the default branch keeps what was written as the default, and lets its later writes expire", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	const day = 24 * 60;
	await setDefaultBranch(EXAMPLE, "master");
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(-40 * day + 5), file)], {
			started: at(-40 * day + 1),
			branch: "master",
		}),
		run(899, [await artifact("kixel-metrics", at(-10 * day + 5), file)], {
			started: at(-10 * day + 1),
			branch: "master",
		}),
	);
	await suiteDone(900);
	await suiteDone(899);
	await setDefaultBranch(EXAMPLE, "main");
	repo.runs.push(
		run(901, [await artifact("kixel-metrics", at(5), file)]),
		run(902, [await artifact("kixel-metrics", at(65), file)], { started: at(61), branch: "master" }),
	);
	await suiteDone(901);
	await suiteDone(902);
	// The old default's later run is a series of its own, apart from what it wrote as the default.
	expect(await indexed("SELECT DISTINCT branch, main FROM metric_series ORDER BY branch, main")).toEqual([
		{ branch: "main", main: 1 },
		{ branch: "master", main: 0 },
		{ branch: "master", main: 1 },
	]);
	// Until the old default's points leave the window, the table names each branch.
	const page = await alice.page(NET);
	expect(page).toContain("on master");
	expect(page).toContain("on main");
	expect(new Set((await page.match(/id="series-\d+"/g)) ?? []).size).toBe(
		(page.match(/id="series-\d+"/g) ?? []).length,
	);

	vi.setSystemTime(NOW + 31 * day * 60_000);
	repo.runs.push(run(903, [await artifact("kixel-metrics", at(31 * day + 5), file)], { started: at(31 * day + 1) }));
	await suiteDone(903);
	const kept = (await points()).filter((p) => p.branch === "master");
	expect(kept.map((p) => p.run_id)).toEqual([899, 899, 899, 899, 899, 900, 900, 900, 900, 900].sort());
	expect(await indexed("SELECT run_id FROM metric_runs WHERE branch = 'master' ORDER BY run_id")).toEqual([
		{ run_id: 899 },
		{ run_id: 900 },
	]);
});

test("a branch that becomes the default keeps only what it wrote as the default", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	const day = 24 * 60;
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(-20 * day + 5), file)], {
			started: at(-20 * day + 1),
			branch: "topic",
		}),
	);
	await suiteDone(900);
	vi.setSystemTime(NOW + 15 * day * 60_000);
	await setDefaultBranch(EXAMPLE, "topic");
	repo.runs.push(
		run(901, [await artifact("kixel-metrics", at(15 * day + 5), file)], { started: at(15 * day + 1), branch: "topic" }),
	);
	await suiteDone(901);
	expect(await indexed("SELECT run_id FROM metric_runs ORDER BY run_id")).toEqual([{ run_id: 901 }]);
	expect((await points()).map((p) => p.run_id)).toEqual([901, 901, 901, 901, 901]);
	expect(await indexed("SELECT main FROM metric_series")).toEqual([{ main: 1 }, { main: 1 }]);
});

test("a series' id names its key: retention deletes it, and only the same series takes it again", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = { "metrics.json": JSON.stringify(PAIRED) };
	const day = 24 * 60;
	const ids = async (branch: string) =>
		(await indexed<{ id: number }>("SELECT id FROM metric_series WHERE branch = ? ORDER BY benchmark", branch)).map(
			(row) => row.id,
		);
	repo.runs.push(
		run(900, [await artifact("kixel-metrics", at(-20 * day + 5), file)], {
			started: at(-20 * day + 1),
			branch: "topic",
		}),
	);
	await suiteDone(900);
	const topic = await ids("topic");
	expect(topic).toHaveLength(2);
	vi.setSystemTime(NOW + 15 * day * 60_000);
	repo.runs.push(run(901, [await artifact("kixel-metrics", at(15 * day + 5), file)], { started: at(15 * day + 1) }));
	await suiteDone(901);
	expect(await ids("topic")).toEqual([]);
	const main = await ids("main");
	expect(main).toHaveLength(2);
	expect(main.filter((id) => topic.includes(id))).toEqual([]);
	expect((await alice.fetch(`/factory/series/${topic[0]}`)).status).toBe(404);
	// The branch measured again names the same series, as a link to it saved before expects.
	repo.runs.push(
		run(902, [await artifact("kixel-metrics", at(15 * day + 65), file)], {
			started: at(15 * day + 61),
			branch: "topic",
		}),
	);
	await suiteDone(902);
	expect(await ids("topic")).toEqual(topic);
});

test("a sparkline over the largest measurements draws finite coordinates", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const file = {
		units: { x: "u" },
		samples: [{ metrics: { big: { x: { value: -1e308 } } } }, { metrics: { big: { x: { value: 1e308 } } } }],
	};
	repo.runs.push(run(900, [await artifact("kixel-metrics", at(5), { "metrics.json": JSON.stringify(file) })]));
	await suiteDone(900);
	const page = await alice.page(LISTING);
	expect(page).toContain("<polyline");
	expect(page).not.toContain("NaN");
});
