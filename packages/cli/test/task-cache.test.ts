// The task cache's inputs: the files Git would store, and each Cargo crate's closure.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { readJunit, splitJunit } from "@kixel-ai/quest-core/ci-reports";
import {
	type ManifestTask,
	parseQuestManifest,
	WORKSPACE_LOCKS,
	WORKSPACE_SHARED,
	workspaceRoot,
} from "@kixel-ai/quest-core/manifest";
import { matches } from "@kixel-ai/quest-core/paths";
import {
	parseTaskLookup,
	parseTaskLookupAnswer,
	parseTaskUpload,
	TASK_ANONYMOUS_LOOKUP_LIMIT,
	TASK_LOOKUP_LIMIT,
} from "@kixel-ai/quest-protocol/task-cache";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import {
	applyShellEnvironmentDelta,
	type CargoCrate,
	type CargoWorkspace,
	cachedDevShell,
	cachedShellDelta,
	cargoConfigs,
	cargoIncludePaths,
	cargoWorkspace,
	DEV_SHELL_ENV_SCHEMA_VERSION,
	DIRTY,
	devShellEnvCache,
	devShellEnvKey,
	diffShellEnvironment,
	digest,
	fileKey,
	hookReadsPath,
	inputFiles,
	isSensitiveOrEphemeralEnv,
	nixSystem,
	parseDevShellEnvEntry,
	sanitizeShellBase,
	treeFiles,
	unitSelected,
	usesCargo,
	type WorkspaceUnit,
} from "../src/ci/task-cache";
import { remoteTaskCache, taskCacheHttpAllowed } from "../src/ci/task-cache-remote";
import { initRepository, tempDir } from "./fixture";

const cargoUnit = (crate: CargoCrate, workspace: Pick<CargoWorkspace, "dirs">): WorkspaceUnit => ({
	kind: "cargo",
	member: crate,
	dirs: workspace.dirs,
});

const posix = process.platform !== "win32";

test("plain HTTP is allowed only to loopback and Tailscale addresses", () => {
	const allowed = (url: string) => taskCacheHttpAllowed(new URL(url));
	for (const url of [
		"http://127.0.0.1:8123",
		"http://[::1]/",
		"http://100.64.0.1",
		"http://100.127.255.255:9",
		"http://[fd7a:115c:a1e0::1]",
		"http://[fd7a:115c:a1e0:ab12::]",
	])
		expect(allowed(url), url).toBe(true);
	for (const url of [
		"http://localhost",
		"http://127.0.0.2",
		"http://100.63.255.255",
		"http://100.128.0.1",
		"http://100.64.0.1.example.com",
		"http://[fd7a:115c:a1e1::1]",
		"http://[::ffff:127.0.0.1]",
		"http://10.0.0.1",
	])
		expect(allowed(url), url).toBe(false);
});

test("lookup hits name HTTP(S) URLs or server-relative pass paths", () => {
	const units = [{ task: "t", crate: null, digest: "a".repeat(64) }];
	const answer = (url: string) => ({ results: [{ seconds: 1, url }] });
	for (const url of [
		"https://storage.example/x",
		"http://127.0.0.1:8123/x",
		"/tasks/pass/public/x",
		"/tasks/pass/private/x",
	])
		expect(parseTaskLookupAnswer(answer(url), units).results[0]?.url).toBe(url);
	for (const url of [
		"ftp://storage.example/x",
		"file:///x",
		"//evil.example/tasks/pass/x",
		"/other/x",
		"tasks/pass/x",
		"/tasks/pass/",
	])
		expect(() => parseTaskLookupAnswer(answer(url), units), url).toThrow("url");
});

test.if(posix)(
	"a run without a credential looks up in the Worker's smaller batches, and misses the rest once limited",
	async () => {
		const dir = initRepository(tempDir());
		execFileSync("git", ["remote", "add", "origin", "https://github.com/moq-dev/moq.git"], { cwd: dir });
		const units = Array.from({ length: TASK_LOOKUP_LIMIT + 1 }, (_, i) => ({
			task: `t${i}`,
			crate: null,
			digest: "a".repeat(64),
		}));
		const run = async (env: NodeJS.ProcessEnv, limitedAfter = Number.POSITIVE_INFINITY) => {
			const sizes: number[] = [];
			const warnings: string[] = [];
			const cache = await remoteTaskCache(
				dir,
				"public",
				{
					env: { XDG_CONFIG_HOME: tempDir(), ...env },
					now: Date.now,
					stderr: (text) => void warnings.push(text),
					fetch: (async (_, init) => {
						if (sizes.length === limitedAfter) return Response.json({ error: "slow down" }, { status: 429 });
						sizes.push(parseTaskLookup(JSON.parse(String(init?.body))).units.length);
						return Response.json({ results: Array(sizes.at(-1)).fill(null) });
					}) as typeof fetch,
				},
				true,
			);
			expect(await cache!.lookup(units)).toEqual(units.map(() => null));
			return { sizes, warnings };
		};
		const cap = TASK_ANONYMOUS_LOOKUP_LIMIT;
		expect(await run({})).toEqual({ sizes: [cap, cap, cap, cap, 1], warnings: [] });
		expect((await run({ QUEST_TASK_CACHE_TOKEN: "org" })).sizes).toEqual([TASK_LOOKUP_LIMIT, 1]);
		const limited = await run({}, 2);
		expect(limited.sizes).toEqual([cap, cap]);
		expect(limited.warnings).toEqual([expect.stringContaining("lookup failed (HTTP 429)")]);
	},
);

test("the task cache wire carries Cargo and npm unit names in crate on lookup and upload", () => {
	const scope = { repository: "moq-dev/moq", os: "linux", arch: "x86_64" };
	const digest = "a".repeat(64);
	const lookup = (crate: string | null) => ({ ...scope, units: [{ task: "check", crate, digest }] });
	const upload = (crate: string | null) => ({
		...scope,
		visibility: "public",
		digest,
		result: { task: "check", crate, seconds: 0, reports: [] },
	});
	for (const name of [null, "_Cargo_Crate-1", "one.js", "@moq/lite", "@kixel-ai/quest-core", `@a/${"b".repeat(197)}`]) {
		expect(parseTaskLookup(lookup(name))).toEqual(lookup(name));
		expect(parseTaskUpload(upload(name))).toEqual(upload(name));
	}
	for (const name of [
		"-",
		"../x",
		"/x",
		"@a/b/c",
		"@/x",
		"@a/",
		"@a//x",
		"@../x",
		"@a/b..c",
		"@a/x/",
		"@a\\x",
		"@a/x%2Fy",
		"@a/x y",
		"@a/x\n",
		"@a/\u0000x",
		`@a/${"b".repeat(198)}`,
	]) {
		expect(() => parseTaskLookup(lookup(name))).toThrow(/crate/);
		expect(() => parseTaskUpload(upload(name))).toThrow(/crate/);
	}
});

/** A repository holding a file, an executable, and a symlink, uncommitted. */
function files(): string {
	const dir = initRepository(tempDir());
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "a.rs"), "fn a() {}\n");
	writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
	chmodSync(join(dir, "run.sh"), 0o755);
	symlinkSync("src/a.rs", join(dir, "link"));
	writeFileSync(join(dir, ".gitignore"), "target/\n");
	mkdirSync(join(dir, "target"));
	writeFileSync(join(dir, "target", "out"), "built");
	return dir;
}

test.if(posix)("only untracked files get a tag alongside their working-tree blob in task digests", () => {
	const untracked = files();
	const committed = files();
	execFileSync("git", ["-C", committed, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", committed, "commit", "-q", "-m", "files"], { stdio: "ignore" });
	const clean = treeFiles(committed).files;
	expect(clean.map(({ path, mode }) => `${mode} ${path}`)).toEqual([
		"100644 .gitignore",
		"120000 link",
		"100755 run.sh",
		"100644 src/a.rs",
	]);
	expect(clean.map(fileKey)).toEqual(clean.map(({ path, mode, oid }) => [path, mode, oid]));
	expect(treeFiles(untracked).files.map(fileKey)).toEqual(
		clean.map(({ path, mode, oid }) => [path, mode, oid, "untracked"]),
	);

	// A modification counts as it is, and a deleted file is gone.
	writeFileSync(join(committed, "src", "a.rs"), "fn b() {}\n");
	rmSync(join(committed, "run.sh"));
	writeFileSync(join(untracked, "src", "a.rs"), "fn b() {}\n");
	rmSync(join(untracked, "run.sh"));
	const modified = treeFiles(committed).files;
	expect(modified.map(({ path }) => path)).toEqual([".gitignore", "link", "src/a.rs"]);
	expect(modified.find(({ path }) => path === "src/a.rs")!.oid).not.toBe(
		clean.find(({ path }) => path === "src/a.rs")!.oid,
	);
	expect(treeFiles(untracked).files).toEqual(modified.map((file) => ({ ...file, untracked: true })));
});

test("a crate's closure takes every kind of its own dependencies, and only what its dependencies build with", () => {
	const top = "/repo";
	const id = (name: string) => `path+file:///repo/${name}#${name}@0.1.0`;
	const serde = "registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0";
	const output = JSON.stringify({
		workspace_root: top,
		workspace_members: [id("app"), id("lib"), id("fixtures")],
		packages: [
			{ id: id("app"), name: "app", version: "0.1.0", source: null, manifest_path: "/repo/app/Cargo.toml" },
			{ id: id("lib"), name: "lib", version: "0.1.0", source: null, manifest_path: "/repo/lib/Cargo.toml" },
			{
				id: id("fixtures"),
				name: "fixtures",
				version: "0.1.0",
				source: null,
				manifest_path: "/repo/lib/fixtures/Cargo.toml",
			},
			{
				id: serde,
				name: "serde",
				version: "1.0.0",
				source: "registry+https://github.com/rust-lang/crates.io-index",
				manifest_path: "/registry/serde/Cargo.toml",
			},
		],
		resolve: {
			nodes: [
				{ id: id("app"), features: [], deps: [{ pkg: id("lib"), dep_kinds: [{ kind: null }] }] },
				{
					id: id("lib"),
					features: [],
					deps: [
						{ pkg: serde, dep_kinds: [{ kind: "build" }] },
						{ pkg: id("fixtures"), dep_kinds: [{ kind: "dev" }] },
					],
				},
				{ id: id("fixtures"), features: [], deps: [] },
				{ id: serde, features: ["std", "derive"], deps: [] },
			],
		},
	});
	const workspace = cargoWorkspace(output, top);
	expect(workspace.manifests).toEqual(["Cargo.toml", "app/Cargo.toml", "lib/Cargo.toml", "lib/fixtures/Cargo.toml"]);
	expect(workspace.dirs).toEqual(["app", "app/benches", "lib", "lib/benches", "lib/fixtures", "lib/fixtures/benches"]);
	expect(workspace.crates).toEqual([
		// lib's dev-dependency builds only lib's tests.
		{
			name: "app",
			id: id("app"),
			units: ["app", "lib"],
			dirs: ["app", "lib"],
			local: ["app/benches"],
			testsIn: null,
			packages: ["serde 1.0.0 registry+https://github.com/rust-lang/crates.io-index [derive,std]"],
			reads: [],
			unlisted: [],
		},
		{
			name: "fixtures",
			id: id("fixtures"),
			units: ["fixtures"],
			dirs: ["lib/fixtures"],
			local: ["lib/fixtures/benches"],
			testsIn: null,
			packages: [],
			reads: [],
			unlisted: [],
		},
		{
			name: "lib",
			id: id("lib"),
			units: ["lib", "fixtures"],
			dirs: ["lib", "lib/fixtures"],
			local: ["lib/benches"],
			testsIn: null,
			packages: ["serde 1.0.0 registry+https://github.com/rust-lang/crates.io-index [derive,std]"],
			reads: [],
			unlisted: [],
		},
	]);

	expect(() => cargoWorkspace(output, "/elsewhere")).toThrow(
		'workspace = "cargo" needs the Cargo workspace at the repository root',
	);
	const outside = output.replace("/repo/lib/fixtures/Cargo.toml", "/vendor/fixtures/Cargo.toml");
	expect(() => cargoWorkspace(outside, top)).toThrow("crate fixtures is a path dependency outside the repository");
});

test("a declared path dependency the resolve graph has no edge to still joins the closure", () => {
	const top = "/repo";
	const id = (name: string) => `path+file:///repo/${name}#${name}@0.1.0`;
	const crate = (name: string, dependencies: unknown[] = []) => ({
		id: id(name),
		name,
		version: "0.1.0",
		source: null,
		manifest_path: `/repo/${name}/Cargo.toml`,
		dependencies,
	});
	// b, outside the workspace, has an optional c that only a task's --features b/extra enables on b, and that
	// d's own dependency on it resolves.
	const output = JSON.stringify({
		workspace_root: top,
		workspace_members: [id("a"), id("d")],
		packages: [
			crate("a", [{ kind: null, path: "/repo/b" }]),
			crate("b", [{ kind: null, path: "/repo/c" }]),
			crate("c"),
			crate("d", [{ kind: null, path: "/repo/c" }]),
		],
		resolve: {
			nodes: [
				{ id: id("a"), features: [], deps: [{ pkg: id("b"), dep_kinds: [{ kind: null }] }] },
				{ id: id("b"), features: [], deps: [] },
				{ id: id("c"), features: [], deps: [] },
				{ id: id("d"), features: [], deps: [{ pkg: id("c"), dep_kinds: [{ kind: null }] }] },
			],
		},
	});
	expect(cargoWorkspace(output, top).crates[0]).toMatchObject({ dirs: ["a", "b", "c"], unlisted: [] });

	// With nothing else needing c, Cargo lists it nowhere, as it does b's dev-dependency e, which b builds only for
	// its own tests.
	const alone = JSON.stringify({
		workspace_root: top,
		workspace_members: [id("a")],
		packages: [
			crate("a", [{ kind: null, path: "/repo/b" }]),
			crate("b", [
				{ kind: null, path: "/repo/c" },
				{ kind: "dev", path: "/repo/e" },
			]),
		],
		resolve: {
			nodes: [
				{ id: id("a"), features: [], deps: [{ pkg: id("b"), dep_kinds: [{ kind: null }] }] },
				{ id: id("b"), features: [], deps: [] },
			],
		},
	});
	const workspace = cargoWorkspace(alone, top);
	expect(workspace.crates[0]).toMatchObject({ dirs: ["a", "b"], unlisted: ["c"] });
	// An edit to the unlisted crate still selects the crate that may build it.
	const task = {
		paths: null,
		inputs: [],
		unitInputs: {},
		unitAfter: {},
		exclude: ["c/README.md"],
	} as unknown as ManifestTask;
	expect(unitSelected(task, [], cargoUnit(workspace.crates[0]!, workspace), ["c/src/lib.rs"])).toBe(true);
	expect(unitSelected(task, [], cargoUnit(workspace.crates[0]!, workspace), ["c/README.md"])).toBe(false);
});

/** A crate of a hand-written workspace, as `cargoWorkspace` would read it. */
const crateOf = (name: string, dirs: string[], local: string[] = []) => ({
	name,
	units: [name],
	id: `path+file:///repo/${name}#0.1.0`,
	dirs,
	local,
	testsIn: null,
	reads: [],
	packages: [],
	unlisted: [],
});

test("a target outside its crate's directory belongs to it, and only the crate's own tests read its benches or examples", () => {
	const top = "/repo";
	const id = (name: string) => `path+file:///repo/${name}#0.1.0`;
	const crate = (name: string, targets: { kind: string[]; name: string; src_path: string }[]) => ({
		id: id(name),
		name,
		version: "0.1.0",
		source: null,
		manifest_path: `/repo/rs/${name}/Cargo.toml`,
		targets,
	});
	const output = JSON.stringify({
		workspace_root: top,
		workspace_members: [id("base"), id("app")],
		packages: [
			crate("base", [
				{ kind: ["lib"], name: "base", src_path: "/repo/shared/base/lib.rs" },
				{ kind: ["example"], name: "interop", src_path: "/repo/test/interop/clients/rust/main.rs" },
				{ kind: ["bench"], name: "speed", src_path: "/repo/rs/base/benches/speed.rs" },
			]),
			crate("app", [{ kind: ["lib"], name: "app", src_path: "/repo/rs/app/src/lib.rs" }]),
		],
		resolve: {
			nodes: [
				{ id: id("app"), features: [], deps: [{ pkg: id("base"), dep_kinds: [{ kind: null }] }] },
				{ id: id("base"), features: [], deps: [] },
			],
		},
	});
	const workspace = cargoWorkspace(output, top);
	const [app, base] = workspace.crates;
	expect(app).toMatchObject({ name: "app", dirs: ["rs/app", "rs/base", "shared/base"], local: ["rs/app/benches"] });
	expect(base).toMatchObject({
		name: "base",
		dirs: ["rs/base", "shared/base"],
		local: ["rs/base/benches", "test/interop/clients/rust"],
	});
	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const selects = (path: string) =>
		workspace.crates
			.filter((crate) => unitSelected(task, [], cargoUnit(crate, workspace), [path]))
			.map(({ name }) => name);
	// A leaf crate's edit selects it alone; a base crate's, its reverse dependencies too.
	expect(selects("rs/app/src/lib.rs")).toEqual(["app"]);
	expect(selects("rs/base/src/x.rs")).toEqual(["app", "base"]);
	expect(selects("shared/base/lib.rs")).toEqual(["app", "base"]);
	// A benchmark or an outside example builds only for the crate's own tests.
	expect(selects("rs/base/benches/speed.rs")).toEqual(["base"]);
	expect(selects("test/interop/clients/rust/main.rs")).toEqual(["base"]);
	// The root manifest and lockfile reach every crate, which its digest then tells apart.
	expect(selects("Cargo.lock")).toEqual(["app", "base"]);
	expect(selects("docs/readme.md")).toEqual([]);
	// The digest reads what selection does.
	const files = ["rs/base/benches/speed.rs", "rs/base/src/x.rs", "test/interop/clients/rust/main.rs"].map((path) => ({
		path,
		mode: "100644",
		oid: path,
	}));
	expect(inputFiles(task, files, [], cargoUnit(app!, workspace)).map(({ path }) => path)).toEqual(["rs/base/src/x.rs"]);

	const outside = output.replace("/repo/test/interop", "/elsewhere/interop");
	expect(() => cargoWorkspace(outside, top)).toThrow(
		"crate base has the source of its target interop outside the repository",
	);
});

test("a target inside another crate's directory leaves that crate its own files", () => {
	const id = (name: string) => `path+file:///repo/${name}#0.1.0`;
	const crate = (name: string, src: string) => ({
		id: id(name),
		name,
		version: "0.1.0",
		source: null,
		manifest_path: `/repo/rs/${name}/Cargo.toml`,
		targets: [{ kind: ["lib"], name, src_path: `/repo/rs/${src}` }],
	});
	const workspace = cargoWorkspace(
		JSON.stringify({
			workspace_root: "/repo",
			workspace_members: [id("base"), id("wasm")],
			packages: [crate("base", "base/src/lib.rs"), crate("wasm", "base/src/lib.rs")],
			resolve: { nodes: [id("base"), id("wasm")].map((each) => ({ id: each, features: [], deps: [] })) },
		}),
		"/repo",
	);
	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const selects = (path: string) =>
		workspace.crates
			.filter((crate) => unitSelected(task, [], cargoUnit(crate, workspace), [path]))
			.map(({ name }) => name);
	expect(selects("rs/base/src/lib.rs")).toEqual(["base", "wasm"]);
	expect(selects("rs/base/Cargo.toml")).toEqual(["base"]);
	const [base] = workspace.crates;
	const files = [{ path: "rs/base/src/lib.rs", mode: "100644", oid: "1" }];
	expect(inputFiles(task, files, [], cargoUnit(base!, workspace))).toEqual(files);
});

test("a batch's JUnit report splits into each crate's testsuites", () => {
	const report = `<?xml version="1.0"?>
<testsuites name="nextest-run" tests="3">
	<testsuite name="a" tests="1"><testcase name="t" classname="a"/></testsuite>
	<testsuite name="b::it" tests="1"><testcase name="u &amp; v" classname="b::it"><system-out><![CDATA[<out>]]></system-out></testcase></testsuite>
	<testsuite name="b" tests="1"><testcase name="w" classname="b"><failure message="x"/></testcase></testsuite>
</testsuites>`;
	const groups = splitJunit(report, (suite) => suite.split("::")[0]!);
	expect([...groups.keys()]).toEqual(["a", "b"]);
	expect(readJunit(groups.get("a")!).map(({ name }) => name)).toEqual(["t"]);
	const b = readJunit(groups.get("b")!);
	expect(b).toEqual([
		{ suite: "b::it", name: "u & v", status: "passed" },
		{ suite: "b", name: "w", status: "failed" },
	]);
	expect(groups.get("b")).toContain("&lt;out&gt;");
	expect(() => splitJunit("<testsuites><testsuite>", () => "")).toThrow();
});

test("a crate inside a submodule reads the submodule's commit", () => {
	const crate = crateOf("a", ["a", "vendor/lib"]);
	const workspace = { dirs: ["a", "vendor/lib"] };
	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const files = [
		{ path: "a/src/lib.rs", mode: "100644", oid: "1" },
		{ path: "other", mode: "160000", oid: "2" },
		{ path: "vendor", mode: "160000", oid: DIRTY },
		{ path: "vendor-lib", mode: "160000", oid: "3" },
	];
	expect(inputFiles(task, files, [], cargoUnit(crate, workspace)).map(({ path }) => path)).toEqual([
		"a/src/lib.rs",
		"vendor",
	]); // A diff lists the bumped submodule by its path alone.
	expect(unitSelected(task, [], cargoUnit(crate, workspace), ["vendor"])).toBe(true);
	expect(unitSelected(task, [], cargoUnit(crate, workspace), ["vendor-lib"])).toBe(false);
});

test("a crate reads shared Cargo files and the task's selected files even where a root package owns them", () => {
	const crate = crateOf("a", ["a"]);
	const workspace = { dirs: ["", "a"] };
	const task = {
		paths: ["rs/", "Cargo.*", "tests/"],
		inputs: [],
		unitInputs: {},
		unitAfter: {},
		exclude: [],
	} as unknown as ManifestTask;
	const files = [
		"Cargo.lock",
		"Cargo.toml",
		".cargo/config.toml",
		".config/nextest.toml",
		"a/src/lib.rs",
		"src/main.rs",
		"tests/vectors",
	].map((path) => ({ path, mode: "100644", oid: path }));
	expect(inputFiles(task, files, [], cargoUnit(crate, workspace)).map(({ path }) => path)).toEqual([
		".cargo/config.toml",
		".config/nextest.toml",
		"a/src/lib.rs",
		"tests/vectors",
	]);
});

test.if(posix)("a file whose bytes differ from its commit's only by Git's filters still changes its id", () => {
	const dir = initRepository(tempDir());
	writeFileSync(join(dir, ".gitattributes"), "*.sh text eol=lf\n");
	writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "lf"], { stdio: "ignore" });
	const clean = treeFiles(dir).files.find(({ path }) => path === "run.sh")!.oid;
	writeFileSync(join(dir, "run.sh"), "#!/bin/sh\r\n");
	expect(treeFiles(dir).files.find(({ path }) => path === "run.sh")!.oid).not.toBe(clean);
});

test.if(posix)("a clean file that checkout writes with CRLF endings counts as its own bytes", () => {
	const dir = initRepository(tempDir());
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	writeFileSync(join(dir, ".gitattributes"), "*.sh text\n*.lf text eol=lf\n*.bin -text\n");
	for (const name of ["run.sh", "keep.lf", "data.bin", "plain"]) writeFileSync(join(dir, name), "#!/bin/sh\n");
	git("add", "-A");
	git("commit", "-q", "-m", "lf");
	const oids = () => Object.fromEntries(treeFiles(dir).files.map(({ path, oid }) => [path, oid]));
	const lf = oids();
	const crlf = execFileSync("git", ["hash-object", "--stdin"], { input: "#!/bin/sh\r\n" }).toString().trim();
	const checkout = (...config: string[]) => {
		for (const [key, value] of config.map((each) => each.split("="))) git("config", key!, value!);
		for (const name of ["run.sh", "keep.lf", "data.bin", "plain"]) rmSync(join(dir, name));
		git("checkout", "--", ".");
	};
	// Git calls each checkout clean, yet a CRLF shebang runs differently.
	checkout("core.eol=crlf");
	expect(oids()).toEqual({ ...lf, "run.sh": crlf });
	checkout("core.eol=lf", "core.autocrlf=true");
	expect(oids()).toEqual({ ...lf, "run.sh": crlf, plain: crlf });
	checkout("core.autocrlf=input");
	expect(oids()).toEqual(lf);
});

test.if(!posix)("Windows, whose files have no execute bit, keeps the mode Git tracks for each", () => {
	const dir = initRepository(tempDir());
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	for (const name of ["converted.sh", "edited.sh", "plain"]) writeFileSync(join(dir, name), "#!/bin/sh\n");
	git("add", "-A");
	git("update-index", "--chmod=+x", "converted.sh", "edited.sh");
	git("commit", "-q", "-m", "scripts");
	// Every checkout may convert line endings, so none takes its entry from the index.
	git("config", "core.autocrlf", "true");
	writeFileSync(join(dir, "edited.sh"), "#!/bin/sh\necho\n");
	writeFileSync(join(dir, "new.sh"), "#!/bin/sh\n");
	expect(treeFiles(dir).files.map(({ path, mode }) => `${mode} ${path}`)).toEqual([
		"100755 converted.sh",
		"100755 edited.sh",
		"100644 new.sh",
		"100644 plain",
	]);
});

test.if(posix)("a submodule with uncommitted changes has no id, and an untracked nested repository is left out", () => {
	const inner = initRepository(tempDir());
	writeFileSync(join(inner, "file"), "1");
	execFileSync("git", ["-C", inner, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", inner, "commit", "-q", "-m", "inner"], { stdio: "ignore" });
	const outer = initRepository(tempDir());
	execFileSync("git", ["-C", outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub"], {
		stdio: "ignore",
	});
	execFileSync("git", ["-C", outer, "commit", "-q", "-m", "outer"], { stdio: "ignore" });
	expect(treeFiles(outer).files.map(({ path, mode }) => `${mode} ${path}`)).toEqual([
		"100644 .gitmodules",
		"160000 sub",
	]);
	writeFileSync(join(outer, "sub", "file"), "2");
	initRepository(join(outer, "agent"));
	writeFileSync(join(outer, "agent", "file"), "");
	expect(treeFiles(outer).files.map(({ path, oid }) => (path === "sub" ? oid : path))).toEqual([".gitmodules", DIRTY]);
});

test("a run reads each Cargo home's configuration once, and a check without its memo reads it again", () => {
	const top = tempDir();
	const [a, b] = [tempDir(), tempDir()];
	writeFileSync(join(a, "config.toml"), "[build]\njobs = 1\n");
	writeFileSync(join(b, "config.toml"), "[build]\njobs = 2\n");
	const memo = new Map();
	const first = cargoConfigs(top, { CARGO_HOME: a }, memo);
	expect(first).toEqual([["home:config.toml", "[build]\njobs = 1\n", null]]);
	// Each task's own Cargo home is its own.
	expect(cargoConfigs(top, { CARGO_HOME: b }, memo)).toEqual([["home:config.toml", "[build]\njobs = 2\n", null]]);
	writeFileSync(join(a, "config.toml"), "[build]\njobs = 3\n");
	expect(cargoConfigs(top, { CARGO_HOME: a }, memo)).toEqual(first);
	expect(cargoConfigs(top, { CARGO_HOME: a })).toEqual([["home:config.toml", "[build]\njobs = 3\n", null]]);
	// A lockfile override is the task's own, whatever its home found, or any config's.
	expect(cargoConfigs(top, { CARGO_HOME: a, CARGO_RESOLVER_LOCKFILE_PATH: "other.lock" }, memo)).toEqual({
		uncached: "it uses a Cargo lockfile override",
	});
});

test("a Cargo config keys on its location only where it may name a relative path", () => {
	const top = realpathSync(tempDir());
	const home = realpathSync(tempDir());
	mkdirSync(join(top, ".cargo"));
	const file = join(top, ".cargo", "config.toml");
	const location = (text: string) => {
		writeFileSync(file, text);
		const configs = cargoConfigs(top, { CARGO_HOME: home });
		if ("uncached" in configs) throw new Error(configs.uncached);
		expect(configs.map(([provenance]) => provenance)).toEqual(["repo:config.toml"]);
		return configs[0]![2];
	};
	for (const portable of [
		'[build]\nrustflags = ["-D", "warnings"]\n',
		// moq-dev/moq's Android flags: library names and operand-free linker switches name no file.
		`[target.'cfg(target_os = "android")']\nrustflags = ["-C", "link-arg=-lc++abi", "-C", "link-arg=-Wl,--no-undefined"]\n`,
	])
		expect(location(portable), portable).toBeNull();
	for (const relative of [
		'[target.x86_64-unknown-linux-gnu]\nlinker = "../toolchain/cc"\n',
		'[build]\nrustflags = ["-C", "link-arg=-Tmemory.x"]\n',
		'[build]\nrustflags = ["-C", "link-arg=-Wl,--version-script=exports.map"]\n',
		'[build]\nrustflags = ["-Clink-arg=-l:libfoo.a"]\n',
		'[build]\nrustflags = ["--cfg", "@flags"]\n',
		'[alias]\ndocs = ["rustdoc", "--lib", "--", "--html-in-header", "header.html"]\n',
		'[alias]\ndocs = "rustdoc --lib -- --html-in-header header.html"\n',
		'[source.local]\ndirectory = "vendor"\n',
		'[env]\nSDK = { value = "sdk", relative = true }\n',
	])
		expect(location(relative), relative).toEqual([top, join(top, ".cargo"), join(top, ".cargo")]);
	// The Cargo home's own config names paths from there.
	rmSync(file);
	writeFileSync(join(home, "config.toml"), '[source.local]\ndirectory = "vendor"\n');
	expect(cargoConfigs(top, { CARGO_HOME: home })).toEqual([
		["home:config.toml", '[source.local]\ndirectory = "vendor"\n', [top, home, home]],
	]);
	writeFileSync(file, '[resolver]\nlockfile-path = "generated/Cargo.lock"\n');
	expect(cargoConfigs(top, { CARGO_HOME: home })).toEqual({ uncached: "it uses a Cargo lockfile override" });
});

function cargoFixture() {
	const top = realpathSync(tempDir());
	const dir = join(top, ".cargo");
	mkdirSync(dir);
	const home = realpathSync(tempDir());
	const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
	const read = () => cargoConfigs(top, { CARGO_HOME: home });
	const keyed = () => {
		const result = read();
		if ("uncached" in result) throw new Error(result.uncached);
		return result;
	};
	return { top, dir, home, put, read, keyed };
}

test("Cargo includes have portable, ordered keys and distinguish missing from empty", () => {
	const { top, dir, put, keyed } = cargoFixture();
	const config = (text: string) => put("config.toml", text);
	const plain = "[net]\nretry = 3\n";
	config(plain);
	expect(digest(keyed())).toBe(digest([["repo:config.toml", plain, null]]));
	config("include = []");
	expect(keyed()).toEqual([["repo:config.toml", "include = []", null]]);
	const optional = 'include = [{ path = "host.toml", optional = true }]';
	config(optional);
	const absent = keyed();
	expect(absent).toEqual([
		["repo:config.toml", optional, null],
		["repo:config.toml:include:.cargo/host.toml", null, null],
	]);
	put("host.toml", "");
	expect(keyed()[1]).toEqual(["repo:config.toml:include:.cargo/host.toml", "", null]);
	expect(digest(keyed())).not.toBe(digest(absent));

	mkdirSync(join(dir, "sub"));
	put("sub/first.toml", 'include = ["nested.toml"]');
	put("sub/nested.toml", '[source.local]\ndirectory = "vendor"');
	config('include = ["sub/first.toml", { path = "host.toml" }]');
	const first = keyed();
	expect(first.map(([key]) => key)).toEqual([
		"repo:config.toml",
		"repo:config.toml:include:.cargo/sub/first.toml",
		"repo:config.toml:include:.cargo/sub/nested.toml",
		"repo:config.toml:include:.cargo/host.toml",
	]);
	expect(first.map(([, , location]) => location)).toEqual([
		null,
		null,
		[top, join(dir, "sub"), join(dir, "sub")],
		null,
	]);
	config('include = ["host.toml", "sub/first.toml"]');
	expect(digest(keyed())).not.toBe(digest(first));
	expect(keyed().slice(1)).toEqual([first[3]!, first[1]!, first[2]!]);
});

test("Cargo normalizes dot-dot before probing an optional include", () => {
	const { put, keyed } = cargoFixture();
	const config = 'include = [{ path = "gen/../host.toml", optional = true }]';
	put("config.toml", config);
	const absent = keyed();
	expect(absent).toEqual([
		["repo:config.toml", config, null],
		["repo:config.toml:include:.cargo/host.toml", null, null],
	]);
	put("host.toml", "[net]\nretry = 2\n");
	const present = keyed();
	expect(present[1]?.[1]).toBe("[net]\nretry = 2\n");
	expect(digest(present)).not.toBe(digest(absent));
});

test("Cargo rejects malformed include entries, escapes, and lockfile overrides at any depth", () => {
	const { put, read } = cargoFixture();
	put("host.toml", "");
	for (const include of [
		'"host.toml"',
		'["host.toml", 1]',
		'[["host.toml"]]',
		"[{}]",
		"[{ path = 1 }]",
		'[{ path = "host.toml", optional = 1 }]',
		'[{ path = "host.toml", extra = true }]',
		'["host\\u0000.toml"]',
		...[
			"",
			"host.txt",
			".toml",
			"sub/.toml",
			"/host.toml",
			"C:/host.toml",
			"C:\\host.toml",
			"\\host.toml",
			"\\\\server\\share.toml",
			"../../outside.toml",
		].map((path) => `[{ path = ${JSON.stringify(path)}, optional = true }]`),
	]) {
		put("config.toml", `include = ${include}`);
		expect(read(), include).toHaveProperty("uncached");
	}
	put("config.toml", 'include = ["host.toml"]');
	put("host.toml", "invalid [");
	expect(read()).toHaveProperty("uncached");
	put("host.toml", '[resolver]\nlockfile-path = "other.lock"');
	expect(read()).toEqual({ uncached: "it uses a Cargo lockfile override" });
});

test.if(posix)("Cargo follows a link from its logical parent and keys both directories for relative settings", () => {
	const { top, dir, put, keyed } = cargoFixture();
	put("config.toml", 'include = ["host.toml"]');
	symlinkSync("../macos.toml", join(dir, "host.toml"));
	put("../macos.toml", 'include = ["other.toml"]\n[source.local]\ndirectory = "vendor"');
	put("other.toml", "[net]\nretry = 2");
	expect(keyed()[1]?.[2]).toEqual([top, dir, dir, top]);
	expect(keyed()[2]).toEqual(["repo:config.toml:include:.cargo/other.toml", "[net]\nretry = 2", null]);
	expect(cargoIncludePaths(top)).toContain("macos.toml");
});

test.if(posix)("Cargo selection records the physical remainder after a missing linked directory", () => {
	const { top, put } = cargoFixture();
	const paths = join(top, ".cargo", "current");
	put("config.toml", 'include = ["current/local.toml", "later.toml"]');
	symlinkSync("../first", paths);
	put("later.toml", "");
	expect(cargoIncludePaths(top)).toEqual([
		".cargo/config",
		".cargo/config.toml",
		".cargo/current",
		".cargo/current/local.toml",
		".cargo/later.toml",
		"first",
		"first/local.toml",
	]);
});

test.if(posix)("Cargo selection continues after a linked dot-dot include", () => {
	const top = realpathSync(tempDir());
	const config = join(top, "config", "cargo");
	mkdirSync(config, { recursive: true });
	symlinkSync("config/cargo", join(top, ".cargo"));
	writeFileSync(join(config, "config.toml"), 'include = ["../host.toml", "local.toml"]');
	writeFileSync(join(config, "local.toml"), "");
	expect(cargoIncludePaths(top)).toContain("config/cargo/local.toml");
});

test.if(posix)("Cargo selection continues after an escaping include", () => {
	const { top, put } = cargoFixture();
	put("config.toml", 'include = ["../../shared.toml", "ci.toml"]');
	put("ci.toml", "");
	expect(cargoIncludePaths(top)).toContain(".cargo/ci.toml");
});

test.if(posix)("even optional Cargo includes reject dangling links, escapes, loops and non-regular files", () => {
	const { top, dir, put, read } = cargoFixture();
	const outside = tempDir();
	writeFileSync(join(outside, "external.toml"), 'include = ["other.toml"]');
	symlinkSync(outside, join(dir, "ext"));
	symlinkSync(join(outside, "external.toml"), join(dir, "outside.toml"));
	symlinkSync("missing.toml", join(dir, "dangling.toml"));
	symlinkSync("loop.toml", join(dir, "loop.toml"));
	mkdirSync(join(dir, "directory.toml"));
	execFileSync("mkfifo", [join(dir, "pipe.toml")]);
	put("private.toml", "");
	chmodSync(join(dir, "private.toml"), 0);
	for (const path of [
		"ext/absent.toml",
		"outside.toml",
		"dangling.toml",
		"loop.toml",
		"directory.toml",
		"pipe.toml",
		...(process.getuid?.() === 0 ? [] : ["private.toml"]),
	]) {
		for (const optional of [true, false]) {
			put("config.toml", `include = [{ path = "${path}", optional = ${optional} }]`);
			expect(read(), path).toHaveProperty("uncached");
			expect(cargoIncludePaths(top)).not.toContain(".cargo/other.toml");
		}
	}
});

test.if(posix)("Cargo includes reject cycles, repeated targets, diamonds and duplicate missing files", () => {
	const { dir, put, read } = cargoFixture();
	symlinkSync("config.toml", join(dir, "link.toml"));
	put("one.toml", 'include = ["two.toml"]');
	put("two.toml", 'include = ["config.toml"]');
	for (const path of ["config.toml", "link.toml", "one.toml", "two.toml"]) {
		put("config.toml", `include = ["${path}"]`);
		expect(read(), path).toHaveProperty("uncached");
	}
	put("two.toml", "");
	put("three.toml", 'include = ["two.toml"]');
	for (const items of [
		'"one.toml","three.toml"',
		'"one.toml","one.toml"',
		'{ path = "a.toml", optional = true }, { path = "./a.toml", optional = true }',
	]) {
		put("config.toml", `include = [${items}]`);
		expect(read(), items).toHaveProperty("uncached");
	}
});

test("Cargo bounds deep and wide include trees and selects conservatively past either bound", () => {
	const { top, put, read, keyed } = cargoFixture();
	put("config.toml", 'include = ["1.toml"]');
	for (let i = 1; i < 64; i++) put(`${i}.toml`, `include = ["${i + 1}.toml"]`);
	put("64.toml", "");
	expect(keyed()).toHaveLength(65);
	put("64.toml", 'include = ["65.toml"]');
	put("65.toml", "");
	expect(read()).toEqual({ uncached: expect.stringContaining("limit") });
	expect(cargoIncludePaths(top)).toBeNull();
	const wide = (count: number) =>
		put(
			"config.toml",
			`include = [${Array.from({ length: count }, (_, i) => `{ path = "absent${i}.toml", optional = true }`).join(",")}]`,
		);
	wide(256);
	expect(keyed()).toHaveLength(257);
	wide(257);
	expect(read()).toEqual({ uncached: expect.stringContaining("limit") });
	expect(cargoIncludePaths(top)).toBeNull();
});

test("ancestor and home includes inherit normalized origins and are confined to their config directory", () => {
	const { top, dir, put } = cargoFixture();
	const nested = join(top, "repo");
	mkdirSync(nested);
	const outside = tempDir();
	put("config", 'include = ["config.toml"]');
	put("config.toml", 'include = ["host.toml"]');
	put("host.toml", "");
	const under = cargoConfigs(nested, { CARGO_HOME: dir });
	expect(under).toEqual(cargoConfigs(outside, { CARGO_HOME: dir }));
	if ("uncached" in under) throw new Error(under.uncached);
	expect(under.map(([label]) => label)).toEqual([
		"home:config",
		"home:config:include:config.toml",
		"home:config:include:host.toml",
		"home:config.toml",
		"home:config.toml:include:host.toml",
	]);
	expect(cargoConfigs(nested, {})).toEqual(
		under.map(([label, ...rest]) => [label.replace("home:", "parent:1:"), ...rest]),
	);
	put("host.toml", 'include = [{ path = "../outside.toml", optional = true }]');
	expect(cargoConfigs(nested, {})).toHaveProperty("uncached");
	expect(cargoConfigs(outside, { CARGO_HOME: dir })).toHaveProperty("uncached");
});

test.if(posix)("a managed Cargo home config keeps its original key but cannot include outside its home", () => {
	const { top, home, put, read } = cargoFixture();
	const config = join(home, "config.toml");
	symlinkSync(join(top, ".cargo", "managed.toml"), config);
	const settings = '[source.local]\ndirectory = "vendor"';
	put("managed.toml", settings);
	expect(read()).toEqual([["home:config.toml", settings, [top, home, home]]]);
	put("managed.toml", 'include = ["other.toml"]');
	symlinkSync(join(top, ".cargo", "external.toml"), join(home, "other.toml"));
	put("external.toml", settings);
	expect(read()).toHaveProperty("uncached");
});

test("the Cargo home config keys alike for checkouts at any depth under it or outside it", () => {
	const home = realpathSync(tempDir());
	mkdirSync(join(home, ".cargo"));
	writeFileSync(join(home, ".cargo", "config.toml"), "[net]\nretry = 2\n");
	const shallow = join(home, "repo");
	const deep = join(home, "worktrees", "repo", "t3-x");
	const outside = join(tempDir(), "repo");
	for (const top of [shallow, deep, outside]) mkdirSync(top, { recursive: true });
	const user = { [process.platform === "win32" ? "USERPROFILE" : "HOME"]: home };
	const keys = [shallow, deep, outside].map((top) => cargoConfigs(top, user));
	expect(keys[0]).toEqual([["home:config.toml", "[net]\nretry = 2\n", null]]);
	expect(keys[1]).toEqual(keys[0]);
	expect(keys[2]).toEqual(keys[0]);
	// A home reached through a symlink still labels the ancestor it resolves to.
	const alias = join(tempDir(), "cargo");
	symlinkSync(join(home, ".cargo"), alias);
	expect(cargoConfigs(deep, { CARGO_HOME: alias })).toEqual([
		["home:config.toml", "[net]\nretry = 2\n", null],
		["home:ancestor-link:config.toml", "[net]\nretry = 2\n", null],
	]);
	// An ancestor config between the checkout and the home keeps its own place ahead of the home.
	mkdirSync(join(home, "worktrees", ".cargo"));
	writeFileSync(join(home, "worktrees", ".cargo", "config.toml"), "[net]\nretry = 3\n");
	expect(cargoConfigs(deep, user)).toEqual([
		["parent:2:config.toml", "[net]\nretry = 3\n", null],
		["home:config.toml", "[net]\nretry = 2\n", null],
	]);
});

test("the Nix system names the host's CPU and OS as flakes do", () => {
	expect(nixSystem("linux", "x64")).toBe("x86_64-linux");
	expect(nixSystem("darwin", "arm64")).toBe("aarch64-darwin");
	expect(() => nixSystem("win32", "x64")).toThrow("not x64 win32");
});

test.if(posix)("dev-shell lookup follows tracked membership, working bytes, and executable modes", async () => {
	const top = initRepository(tempDir());
	const git = (...args: string[]) => execFileSync("git", ["-C", top, ...args], { stdio: "ignore" });
	const bin = tempDir();
	const nix = join(bin, "nix");
	writeFileSync(nix, '#!/bin/sh\necho "$DRV"\n', { mode: 0o755 });
	const patterns = ["flake.nix", "flake.lock", "nix/"];
	let previous = "";
	let generation = 0;
	const lookup = async (miss: boolean, path: string) => {
		// A live evaluation returns a distinct store path. A hit must still return the previous one.
		const drv = join(bin, `${++generation}.drv`);
		writeFileSync(drv, "");
		const env = { XDG_CACHE_HOME: bin, DRV: drv };
		expect(await cachedDevShell({ top, nix, name: "default", env, patterns, useCache: true }), path).toBe(
			miss ? drv : previous,
		);
		if (miss) previous = drv;
	};
	mkdirSync(join(top, "nix"));
	mkdirSync(join(top, ".github"));
	for (const path of ["flake.nix", "flake.lock", "nix/tool.nix"]) writeFileSync(join(top, path), "{}");
	git("add", "-A");
	await lookup(true, "initial");
	for (const path of ["rust-toolchain.toml", "pyproject.toml", ".github/test", "nix/extra.nix"]) {
		writeFileSync(join(top, path), "added");
		await lookup(false, path);
		git("add", path);
		await lookup(true, path);
	}
	for (const path of ["flake.nix", "flake.lock", "nix/tool.nix", "rust-toolchain.toml"]) {
		writeFileSync(join(top, path), "edited");
		await lookup(true, path);
	}
	chmodSync(join(top, "nix/tool.nix"), 0o755);
	await lookup(true, "executable");
	git("rm", "--cached", "nix/extra.nix");
	await lookup(true, "untracked again");
	rmSync(previous);
	await lookup(true, "collected");
	await lookup(false, "refreshed");
});

/** A checkout whose flake locks `sub`, a submodule holding a flake, a data file, and an in-tree link, as `path:./sub`. */
function submoduleCheckout() {
	const child = initRepository(tempDir());
	const git = (dir: string, ...args: string[]) =>
		execFileSync(
			"git",
			[
				"-C",
				dir,
				"-c",
				"protocol.file.allow=always",
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				...args,
			],
			{ stdio: "ignore" },
		);
	writeFileSync(join(child, "flake.nix"), "{}");
	writeFileSync(join(child, "data"), "1");
	symlinkSync("data", join(child, "link"));
	git(child, "add", "-A");
	git(child, "commit", "-q", "-m", "child");
	const top = initRepository(tempDir());
	git(top, "submodule", "add", "-q", child, "sub");
	const locked = { type: "path", path: "./sub" };
	const nodes = { root: { inputs: { sub: "sub" } }, sub: { locked, original: locked, parent: [] } };
	writeFileSync(join(top, "flake.nix"), "{}");
	writeFileSync(join(top, "flake.lock"), JSON.stringify({ nodes, root: "root", version: 7 }));
	writeFileSync(join(top, "README"), "0");
	git(top, "add", "-A");
	git(top, "commit", "-q", "-m", "parent");
	return { top, child, git };
}

/**
 * A stand-in for Nix that answers each lookup with `$DRV`, logs each call, and lists the tree a filtered lookup copied,
 * so a test sees whether a lookup hit, evaluated live alone, or also checked a snapshot.
 */
function fakeNix() {
	const bin = tempDir();
	const nix = join(bin, "nix");
	const [calls, copied] = [join(bin, "calls"), join(bin, "copied")];
	writeFileSync(
		nix,
		`#!/bin/sh
echo x >> ${calls}
for arg; do
  case "$arg" in path:*) dir=\${arg#path:};; *) continue;; esac
  dir=\${dir%%#*}
  cd "$dir" || exit 1
  [ "$dir" = "$(pwd -P)" ] || { echo "symlink in $dir" >&2; exit 1; }
  find . ! -name . | LC_ALL=C sort > ${copied}
done
[ -n "$EDIT" ] && [ ! -e ${copied} ] && printf raced > "$EDIT"
echo "$DRV"
`,
		{ mode: 0o755 },
	);
	let generation = 0;
	return async (top: string, extra: NodeJS.ProcessEnv = {}) => {
		for (const path of [calls, copied]) rmSync(path, { force: true });
		const drv = join(bin, `${++generation}.drv`);
		writeFileSync(drv, "");
		const env = { PATH: process.env.PATH, XDG_CACHE_HOME: bin, DRV: drv, ...extra };
		const result = await cachedDevShell({
			top,
			nix,
			name: "default",
			env,
			patterns: ["flake.nix", "flake.lock"],
			useCache: true,
		});
		const count = existsSync(calls) ? readFileSync(calls, "utf8").length / 2 : 0;
		const copy = existsSync(copied) ? readFileSync(copied, "utf8").split("\n").filter(Boolean) : null;
		const outcome = result !== drv ? "hit" : count === 1 ? "live" : count === 2 && copy ? "checked" : `${count} calls`;
		return { outcome, copy };
	};
}

test.if(posix)("a cold dev-shell lookup resolves symlinked TMPDIR ancestors for Nix", async () => {
	const top = initRepository(tempDir());
	for (const path of ["flake.nix", "flake.lock"]) writeFileSync(join(top, path), "{}");
	execFileSync("git", ["-C", top, "add", "-A"]);
	const lookup = fakeNix();
	const alias = join(tempDir(), "tmp");
	symlinkSync(tempDir(), alias);
	stubEnv("TMPDIR", alias);
	expect((await lookup(top)).outcome).toBe("checked");
	stubEnv("TMPDIR", realpathSync(alias));
	expect((await lookup(top)).outcome).toBe("hit");
});

test.if(posix)("dev-shell lookup reuses an in-tree submodule path input while the checkout is dirty", async () => {
	const { top, git } = submoduleCheckout();
	const sub = join(top, "sub");
	const lookup = fakeNix();
	const expectOutcome = async (outcome: string, why: string) => expect((await lookup(top)).outcome, why).toBe(outcome);
	// A clean checkout makes Nix fetch the gitlink's commit, and its own evaluation cache serves the lookup.
	await expectOutcome("live", "clean");
	writeFileSync(join(sub, "data"), "dirty");
	await expectOutcome("live", "clean with a dirty submodule");
	writeFileSync(join(top, "README"), "1");
	const first = await lookup(top);
	expect(first.outcome).toBe("checked");
	// The copy holds the submodule's whole tracked tree with its link, and of the checkout only the declared files.
	expect(first.copy).toEqual(["./flake.lock", "./flake.nix", "./sub", "./sub/data", "./sub/flake.nix", "./sub/link"]);
	writeFileSync(join(top, "README"), "2");
	await expectOutcome("hit", "an undeclared edit in the checkout");
	writeFileSync(join(sub, "extra"), "");
	await expectOutcome("hit", "an untracked submodule file");
	git(sub, "add", "extra");
	await expectOutcome("checked", "a tracked submodule file, which an existence check may see");
	git(sub, "commit", "-q", "-m", "extra");
	await expectOutcome("hit", "a submodule commit of the same bytes");
	git(top, "add", "sub");
	await expectOutcome("hit", "a staged gitlink");
	writeFileSync(join(sub, "data"), "edited");
	await expectOutcome("checked", "an unstaged submodule edit");
	chmodSync(join(sub, "data"), 0o755);
	await expectOutcome("checked", "a mode change");
	rmSync(join(sub, "link"));
	symlinkSync("flake.nix", join(sub, "link"));
	await expectOutcome("checked", "a retargeted link");
	symlinkSync("../../outside", join(sub, "escape"));
	git(sub, "add", "escape");
	await expectOutcome("live", "a link out of the submodule");
	git(sub, "rm", "-q", "--cached", "escape");
	await expectOutcome("hit", "the link untracked again");
	symlinkSync("/go.mod", join(sub, "absolute"));
	git(sub, "add", "absolute");
	await expectOutcome("live", "an absolute link");
	git(sub, "rm", "-q", "--cached", "absolute");
	await expectOutcome("hit", "the absolute link untracked again");
	// An edit between reading the key and copying the snapshot leaves nothing checked or cached.
	writeFileSync(join(sub, "data"), "before");
	expect((await lookup(top, { EDIT: join(sub, "data") })).outcome).toBe("live");
	await expectOutcome("checked", "the edited bytes");
});

test.if(posix)("dev-shell lookup reuses a path input whose probes stay inside it", async () => {
	const { top, git } = submoduleCheckout();
	const sub = join(top, "sub");
	const lookup = fakeNix();
	writeFileSync(join(top, "README"), "1");
	const probe = async (source: string) => {
		writeFileSync(join(sub, "nix.nix"), source);
		git(sub, "add", "nix.nix");
		return [(await lookup(top)).outcome, (await lookup(top)).outcome];
	};
	// The whole tracked tree keys these, so an absent file appearing is a key change.
	expect(await probe("if builtins.pathExists ./crate-config.nix then 1 else 0")).toEqual(["checked", "hit"]);
	expect(await probe("builtins.readDir ../sub/nix")).toEqual(["checked", "hit"]);
	for (const source of [
		'builtins.pathExists (self + "/go.mod")',
		"builtins.pathExists ../toolchain.nix",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: Nix interpolation
		"builtins.pathExists ./${name}.nix",
		"builtins.tryEval 1",
	])
		expect(await probe(source), source).toEqual(["live", "live"]);
});

test.if(posix)("an external input keys the names of every tracked file, which its code may probe", async () => {
	const top = initRepository(tempDir());
	const git = (...args: string[]) => execFileSync("git", ["-C", top, ...args], { stdio: "ignore" });
	const locked = { type: "github", owner: "a", repo: "b" };
	writeFileSync(join(top, "flake.nix"), "{}");
	writeFileSync(join(top, "flake.lock"), JSON.stringify({ nodes: { root: {}, dep: { locked } } }));
	mkdirSync(join(top, "src"));
	writeFileSync(join(top, "src/a"), "1");
	symlinkSync("src/a", join(top, "link"));
	mkdirSync(join(top, ".github"));
	symlinkSync("../src/a", join(top, ".github/link"));
	git("add", "-A");
	const lookup = fakeNix();
	const expectOutcome = async (outcome: string, why: string) => expect((await lookup(top)).outcome, why).toBe(outcome);
	const first = await lookup(top);
	expect(first.outcome).toBe("checked");
	// The copy shows an existence check what the checkout does.
	expect(first.copy).toEqual([
		"./.github",
		"./.github/link",
		"./flake.lock",
		"./flake.nix",
		"./link",
		"./src",
		"./src/a",
	]);
	await expectOutcome("hit", "unchanged");
	writeFileSync(join(top, "src/a"), "2");
	await expectOutcome("hit", "an undeclared edit");
	writeFileSync(join(top, "src/go.mod"), "");
	await expectOutcome("hit", "an untracked file, which Nix leaves out");
	git("add", "src/go.mod");
	await expectOutcome("checked", "a tracked file");
	await expectOutcome("hit", "the same file again");
	rmSync(join(top, "src/go.mod"));
	await expectOutcome("hit", "a deleted file, as before it was added");
	rmSync(join(top, "link"));
	symlinkSync("missing", join(top, "link"));
	await expectOutcome("checked", "a retargeted link");
	const { top: parent, git: run } = submoduleCheckout();
	writeFileSync(join(parent, "flake.lock"), JSON.stringify({ nodes: { root: {}, dep: { locked } } }));
	expect([(await lookup(parent)).outcome, (await lookup(parent)).outcome]).toEqual(["checked", "hit"]);
	// A probe sees into submodules once the flake asks for them, and no key covers their files.
	writeFileSync(join(parent, "flake.nix"), "{ inputs.self.submodules = true; }");
	expect([(await lookup(parent)).outcome, (await lookup(parent)).outcome]).toEqual(["live", "live"]);
	run(parent, "rm", "-q", "--cached", "sub");
	expect((await lookup(parent)).outcome).toBe("checked");
});

test.if(posix)("dev-shell lookup stays live for path inputs no copy of the checkout reproduces", async () => {
	const lookup = fakeNix();
	const twice = async (top: string, why: string) => {
		writeFileSync(join(top, "README"), "edited");
		for (const _ of [0, 1]) expect((await lookup(top)).outcome, why).toBe("live");
	};
	const chained = submoduleCheckout();
	const locked = (sub: object) => {
		const lock = JSON.parse(readFileSync(join(chained.top, "flake.lock"), "utf8"));
		Object.assign(lock.nodes.sub, sub);
		writeFileSync(join(chained.top, "flake.lock"), JSON.stringify(lock));
	};
	locked({ parent: ["other"] });
	await twice(chained.top, "relative to another input");
	locked({ parent: [], locked: { type: "path", path: "./" } });
	await twice(chained.top, "the flake itself");
	const nested = submoduleCheckout();
	chained.git(join(nested.top, "sub"), "submodule", "add", "-q", nested.child, "inner");
	await twice(nested.top, "a submodule inside the submodule");
	const clone = tempDir();
	execFileSync("git", ["clone", "-q", nested.top, clone], { stdio: "ignore" });
	await twice(clone, "an uninitialized submodule");
	const unborn = initRepository(tempDir());
	chained.git(unborn, "submodule", "add", "-q", nested.child, "sub");
	writeFileSync(join(unborn, "flake.nix"), "{}");
	writeFileSync(join(unborn, "flake.lock"), readFileSync(join(nested.top, "flake.lock")));
	chained.git(unborn, "add", "-A");
	await twice(unborn, "a checkout with no commit");
});

/**
 * A checkout, and a stand-in for Nix that logs each call. After `hold()`, the next call blocks from when `held()`
 * resolves until `release()`.
 */
function shellRace(flake = "{}", hook = "") {
	const top = initRepository(tempDir());
	for (const [path, text] of [
		["flake.nix", flake],
		["flake.lock", "{}"],
	] as const)
		writeFileSync(join(top, path), text);
	execFileSync("git", ["-C", top, "add", "-A"]);
	const bin = tempDir();
	const [nix, drvPath, log, hold, held, release] = ["nix", "shell.drv", "log", "hold", "held", "release"].map((name) =>
		join(bin, name),
	) as [string, string, string, string, string, string];
	execFileSync("mkfifo", [held, release]);
	writeFileSync(drvPath, "");
	writeFileSync(
		nix,
		`#!/bin/sh
echo "$1" >> '${log}'
if rm '${hold}' 2>/dev/null; then echo > '${held}'; read -r _ < '${release}'; fi
if [ "$1" = develop ]; then printf '\\0quest-env\\0NIX_GCROOT=${drvPath}\\0TOOL=1\\0shellHook=${hook}\\0PATH=%s\\0' "$PATH"; else echo '${drvPath}'; fi
`,
		{ mode: 0o755 },
	);
	const env = { PATH: process.env.PATH, XDG_CACHE_HOME: join(bin, "cache") };
	const shell = { top, nix, name: "default", env };
	const run = promisify(execFile);
	return {
		drvPath,
		resolve: (lockTimeoutMs?: number) =>
			cachedDevShell({ ...shell, patterns: ["flake.nix", "flake.lock"], useCache: true, lockTimeoutMs }),
		capture: (lockTimeoutMs?: number, PATH = env.PATH) =>
			cachedShellDelta({ ...shell, env: { ...env, PATH }, drvPath, lockTimeoutMs }),
		hold: () => writeFileSync(hold, ""),
		held: () => run("cat", [held]),
		release: () => run("sh", ["-c", 'echo > "$1"', "sh", release]),
		calls: () => readFileSync(log, "utf8").trim().split("\n"),
		clear: () => rmSync(join(bin, "cache"), { recursive: true }),
		lockRoot: join(bin, "cache/quest/dev-shell-lock"),
		locks: () => readdirSync(join(bin, "cache/quest/dev-shell-lock")),
	};
}

test.if(posix)("concurrent misses of one dev shell share an evaluation and a capture", async () => {
	const race = shellRace();
	expect(await Promise.all([1, 2, 3].map(() => race.resolve()))).toEqual(Array(3).fill(race.drvPath));
	// The live flake and its filtered copy.
	expect(race.calls()).toEqual(["path-info", "path-info"]);
	const deltas = await Promise.all([1, 2, 3].map(() => race.capture()));
	expect(deltas.map((delta) => delta?.set.TOOL)).toEqual(["1", "1", "1"]);
	expect(race.calls().slice(2)).toEqual(["develop"]);
	expect(race.locks()).toEqual([]);
});

/** Start `lookups`, and return them once each has said it waits on a live holder. */
async function waitingOnLock<T>(lookups: (() => Promise<T>)[]): Promise<Promise<T>[]> {
	let waiting = 0;
	const write = process.stderr.write;
	const everyone = new Promise<void>((resolve) => {
		process.stderr.write = ((text: string) => {
			if (text.startsWith("quest: waiting: ") && ++waiting === lookups.length) resolve();
			return true;
		}) as typeof write;
	});
	try {
		const started = lookups.map((lookup) => lookup());
		await everyone;
		return started;
	} finally {
		process.stderr.write = write;
	}
}

test.if(posix)("waiters whose PATH the holder's capture does not fit share one of their own", async () => {
	const race = shellRace("{}", "tool");
	race.hold();
	const holder = race.capture();
	await race.held();
	const path = `${tempDir()}:${process.env.PATH}`;
	const waiters = await waitingOnLock([1, 2, 3].map(() => () => race.capture(undefined, path)));
	await race.release();
	expect((await Promise.all([holder, ...waiters])).map((delta) => delta?.set.TOOL)).toEqual(Array(4).fill("1"));
	expect(race.calls()).toEqual(["develop", "develop"]);
});

test.if(posix)("waiters whose holder died share one evaluation", async () => {
	const race = shellRace();
	race.hold();
	const crashed = race.resolve();
	await race.held();
	// Hand the lock to a process that can die while this one waits on it.
	const child = spawn("sleep", ["600"], { stdio: "ignore" });
	const exited = new Promise((resolve) => child.once("exit", resolve));
	try {
		const lock = join(race.lockRoot, race.locks()[0]!);
		const start =
			process.platform === "linux"
				? readFileSync(`/proc/${child.pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19]
				: undefined;
		writeFileSync(join(lock, readdirSync(lock)[0]!), JSON.stringify({ host: hostname(), pid: child.pid, start }));
		const waiters = await waitingOnLock([1, 2, 3].map(() => race.resolve));
		child.kill("SIGKILL");
		await exited;
		expect(await Promise.all(waiters)).toEqual(Array(3).fill(race.drvPath));
		// The dead holder's call, then one live and one filtered evaluation for all three.
		expect(race.calls()).toEqual(Array(3).fill("path-info"));
	} finally {
		child.kill("SIGKILL");
	}
	await race.release();
	expect(await crashed).toBe(race.drvPath);
	expect(race.locks()).toEqual([]);
});

test.if(posix)("a dev shell whose lock stays held is evaluated and captured without it", async () => {
	const race = shellRace();
	for (const lookup of [race.resolve, race.capture]) {
		race.hold();
		const holder = lookup();
		await race.held();
		const waiter = await lookup(1);
		expect(waiter).not.toBeNull();
		expect(race.locks()).toHaveLength(1);
		await race.release();
		expect(await holder).toEqual(waiter);
		expect(race.locks()).toEqual([]);
	}
	expect(race.calls()).toEqual(["path-info", "path-info", "path-info", "path-info", "develop", "develop"]);
});

test.if(posix)("clearing the cache during an evaluation fails nothing", async () => {
	const race = shellRace();
	race.hold();
	const holder = race.resolve();
	await race.held();
	race.clear();
	await race.release();
	expect(await holder).toBe(race.drvPath);
});

test.if(posix)("a dev shell the cache can never keep takes no turns", async () => {
	const race = shellRace("{ x = builtins.pathExists ./x; }");
	race.hold();
	const holder = race.resolve();
	await race.held();
	expect(await race.resolve()).toBe(race.drvPath);
	await race.release();
	expect(await holder).toBe(race.drvPath);
});

/**
 * Captures of one shell whose hook reads `hook`, runs the caller's `tool`, and exports its checkout's `.env`. `tools`
 * makes a directory of programs to put on the caller's `PATH`, and `count` tells how many captures ran.
 */
function hookShell(hook: string) {
	const bin = tempDir();
	const [nix, log, root] = [join(bin, "nix"), join(bin, "log"), join(bin, "root")];
	writeFileSync(root, "");
	writeFileSync(join(bin, "hook"), hook);
	writeFileSync(log, "");
	writeFileSync(
		nix,
		`#!/bin/sh
echo >> '${log}'
printf '\\0quest-env\\0NIX_GCROOT=${root}\\0PATH=/tools:%s\\0TOOL=%s\\0shellHook=' "$PATH" "$(tool 2>/dev/null)"
/bin/sh -c 'PATH=$1; cat "$2"' sh '${process.env.PATH}' '${join(bin, "hook")}'
printf '\\0'
if [ -f .env ]; then read -r line < .env; printf '%s\\0' "$line"; fi
`,
		{ mode: 0o755 },
	);
	const tools = (programs: Record<string, string>) => {
		const dir = tempDir();
		for (const [name, text] of Object.entries(programs))
			writeFileSync(join(dir, name), `#!/bin/sh\necho '${text}'\n`, { mode: 0o755 });
		return dir;
	};
	return {
		tools,
		count: () => readFileSync(log, "utf8").length,
		capture: (top: string, PATH: string) =>
			cachedShellDelta({
				nix,
				top,
				name: "default",
				drvPath: "/nix/store/shell.drv",
				env: { PATH, XDG_CACHE_HOME: join(bin, "cache") },
			}),
	};
}

test.if(posix)("a dev shell whose own hook can read PATH keeps a capture for each PATH", async () => {
	const shell = hookShell("export TOOL=$(tool)");
	const [one, two] = [shell.tools({ tool: "1" }), shell.tools({ tool: "2" })];
	const [a, b] = [tempDir(), tempDir()];
	for (const top of [a, b, a])
		for (const [path, value] of [
			[one, "1"],
			[two, "2"],
		] as const)
			expect((await shell.capture(top, path))?.set.TOOL).toBe(value);
	expect(shell.count()).toBe(2);
});

test.if(posix)("a dev shell with only stock hooks keeps a capture for each mbx, whatever else PATH holds", async () => {
	const source = (path: string) => readFileSync(new URL(`../../../nix/${path}`, import.meta.url), "utf8");
	const indented = /rootHook = ''\n([\s\S]*?)\n {6}'';/.exec(source("mk-flake.nix"))![1]!;
	const stock = `${indented.replace(/^ {8}/gm, "")}\n${source("mbx-shell-hook.sh")}`;
	expect(hookReadsPath({ shellHook: stock })).toBe(false);
	expect(hookReadsPath({ shellHook: `${stock}\ntool` })).toBe(true);
	expect(hookReadsPath({ shellHook: `if command -v mbx >/dev/null; then\n  :\nfi\ntool\n${stock}` })).toBe(true);
	expect(hookReadsPath({})).toBe(false);
	const locations = { NIX_CONF_DIR: "/a", NIX_STORE: "/b", NIX_STORE_DIR: "/c" };
	expect(sanitizeShellBase(locations)).toEqual(locations);

	const shell = hookShell(stock);
	const top = tempDir();
	const shim = join(shell.tools({ cargo: "" }), "cargo");
	const mbx = shell.tools({ mbx: `mbx shim: ${shim}` });
	const plain = () => shell.tools({});
	// Toggling mbx evicts neither capture.
	for (const _ of [0, 1, 2]) {
		expect((await shell.capture(top, plain()))?.mbxShim).toBeNull();
		expect((await shell.capture(top, `${plain()}:${mbx}`))?.mbxShim).toBe(shim);
	}
	expect(shell.count()).toBe(2);
});

test.if(posix)("a secret one checkout's hook exports keeps only that checkout's shell live", async () => {
	const shell = hookShell("");
	const [secret, clean, other] = [tempDir(), tempDir(), tempDir()];
	writeFileSync(join(secret, ".env"), "GH_TOKEN=x\n");
	const path = shell.tools({});
	expect(await shell.capture(secret, path)).toBeNull();
	expect(await shell.capture(clean, path)).not.toBeNull();
	expect(await shell.capture(other, path)).not.toBeNull();
	expect(shell.count()).toBe(2);
	// The other checkouts' capture doesn't replace the verdict either.
	expect(await shell.capture(secret, path)).toBeNull();
	expect(shell.count()).toBe(2);
});

test.if(posix)("worktrees of one clone share a verified dev shell, and other clones do not", async () => {
	const top = initRepository(tempDir());
	const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	const bin = tempDir();
	const nix = join(bin, "nix");
	const log = join(bin, "log");
	// CHECKOUT stands in for a shell that captures its checkout, which the filtered copy cannot reproduce.
	writeFileSync(nix, '#!/bin/sh\necho >> "$LOG"\nif [ -n "$CHECKOUT" ]; then echo "$PWD.drv"; else echo "$DRV"; fi\n', {
		mode: 0o755,
	});
	const drv = join(bin, "shell.drv");
	writeFileSync(drv, "");
	const patterns = ["flake.nix", "flake.lock"];
	const evaluations = async (dir: string, extra: Record<string, string> = {}) => {
		writeFileSync(log, "");
		const env = { XDG_CACHE_HOME: join(bin, "cache"), DRV: drv, LOG: log, ...extra };
		expect(await cachedDevShell({ top: dir, nix, name: "default", env, patterns, useCache: true })).toBe(drv);
		return readFileSync(log, "utf8").length;
	};
	for (const path of ["flake.nix", "flake.lock"]) writeFileSync(join(top, path), "{}");
	git(top, "add", "-A");
	git(top, "commit", "-q", "-m", "flake");
	const worktree = join(tempDir(), "worktree");
	git(top, "worktree", "add", "-q", "--detach", worktree);
	const clone = join(tempDir(), "clone");
	execFileSync("git", ["clone", "-q", top, clone], { stdio: "ignore" });

	expect(await evaluations(top)).toBe(2);
	expect(await evaluations(worktree)).toBe(0);
	expect(await evaluations(top)).toBe(0);
	// NixOS sets NIX_PATH everywhere, so it keys the entry rather than turning the cache off.
	expect(await evaluations(top, { NIX_PATH: "nixpkgs=/a" })).toBe(2);
	expect(await evaluations(worktree, { NIX_PATH: "nixpkgs=/a" })).toBe(0);
	// So do the places Nix reads its configuration from.
	for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "NIX_CONF_DIR", "NIX_STORE", "NIX_STORE_DIR"]) {
		expect(await evaluations(top, { [name]: "/a" }), name).toBe(2);
		expect(await evaluations(worktree, { [name]: "/a" }), name).toBe(0);
		expect(await evaluations(top, { [name]: "/b" }), name).toBe(2);
	}
	expect(await evaluations(top)).toBe(0);
	// Another clone with the same bytes still verifies its own.
	expect(await evaluations(clone)).toBe(2);
	// A declared input edited in one worktree misses there alone.
	writeFileSync(join(worktree, "flake.nix"), "{ }");
	expect(await evaluations(worktree)).toBe(2);
	expect(await evaluations(top)).toBe(0);

	// A shell bound to its checkout is never cached, so none is shared.
	writeFileSync(join(worktree, "flake.lock"), "{ }");
	await expect(evaluations(worktree, { CHECKOUT: "1" })).rejects.toThrow("captures self directly");
});

test.if(posix)("a clean file a checkout filter or encoding converts counts as its own bytes", () => {
	const dir = initRepository(tempDir());
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	const hash = (bytes: Buffer) =>
		execFileSync("git", ["hash-object", "--no-filters", "--stdin"], { input: bytes }).toString().trim();
	// A filter driver standing in for Git LFS: what checkout writes is not the blob.
	git("config", "filter.up.clean", "tr A-Z a-z");
	git("config", "filter.up.smudge", "tr a-z A-Z");
	writeFileSync(join(dir, ".gitattributes"), "*.dat filter=up\n*.txt working-tree-encoding=UTF-16LE\n");
	writeFileSync(join(dir, "fixture.dat"), "abc\n");
	const utf16 = Buffer.from("hi\n", "utf16le");
	writeFileSync(join(dir, "note.txt"), utf16);
	git("add", "-A");
	git("commit", "-q", "-m", "filtered");
	const oid = (path: string) => treeFiles(dir).files.find((file) => file.path === path)!.oid;
	const checkout = () => {
		rmSync(join(dir, "fixture.dat"));
		git("checkout", "--", "fixture.dat");
	};
	checkout();
	expect(oid("fixture.dat")).toBe(hash(Buffer.from("ABC\n")));
	expect(oid("note.txt")).toBe(hash(utf16));
	// A checkout that skips the smudge, as GIT_LFS_SKIP_SMUDGE=1 leaves pointer files, holds the blob's own bytes.
	git("config", "filter.up.smudge", "cat");
	checkout();
	expect(oid("fixture.dat")).toBe(hash(Buffer.from("abc\n")));
});

test("dev-shell env delta excludes secrets and session variables and merges live caller values", () => {
	const rawEnv: NodeJS.ProcessEnv = {
		PATH: ["/shim/mbx", "/usr/local/bin", "/usr/bin"].join(delimiter),
		HOME: "/home/tester",
		USER: "tester",
		XDG_DATA_DIRS: "/usr/share",
		GH_TOKEN: "ghp_secret_1",
		GITHUB_TOKEN: "ghs_secret_2",
		AWS_ACCESS_KEY_ID: "AKIA123",
		AWS_SECRET_ACCESS_KEY: "aws_secret",
		SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
		CLAUDE_CODE_SESSION_ID: "claude-sess-1",
		CODEX_THREAD_ID: "codex-thread-1",
		MBX_CARGO_SHIM_DIR: "/shim/mbx",
		QUEST_GATE_PRIORITY: "1",
		TMPDIR: "/tmp/sess-1",
	};
	const base = sanitizeShellBase(rawEnv);
	expect(base).toEqual({
		PATH: ["/usr/local/bin", "/usr/bin"].join(delimiter),
		HOME: "/home/tester",
		USER: "tester",
		XDG_DATA_DIRS: "/usr/share",
	});
	// Simulate nix develop adding tools to PATH/XDG_DATA_DIRS, setting RUSTFLAGS and CARGO_HOME,
	// unsetting USER, and even a misbehaving hook exporting a token variable.
	const captured: Record<string, string> = {
		PATH: ["/nix/store/dev/bin", base.PATH!].join(delimiter),
		HOME: "/home/tester",
		XDG_DATA_DIRS: ["/nix/store/dev/share", "/usr/share"].join(delimiter),
		RUSTFLAGS: "-D warnings",
		CARGO_HOME: "/repo/.git/cargo-home",
		IN_NIX_SHELL: "impure",
		CUSTOM_API_TOKEN: "should-never-persist",
		AWS_SESSION_TOKEN: "should-never-persist",
		GH_TOKEN: "should-never-persist",
		TMPDIR: "/nix-build-tmp",
	};
	const delta = diffShellEnvironment(base, captured, "/repo");
	expect(delta).toEqual({
		version: DEV_SHELL_ENV_SCHEMA_VERSION,
		kind: "delta",
		set: {
			CARGO_HOME: "/repo/.git/cargo-home",
			IN_NIX_SHELL: "impure",
			RUSTFLAGS: "-D warnings",
		},
		prepend: {
			PATH: "/nix/store/dev/bin",
			XDG_DATA_DIRS: "/nix/store/dev/share",
		},
		unset: ["USER"],
		mbxShim: null,
		rooted: [],
	});
	const serialized = JSON.stringify(delta);
	for (const forbidden of ["should-never-persist", "GH_TOKEN", "AWS_", "TMPDIR", "CUSTOM_API_TOKEN"])
		expect(serialized).not.toContain(forbidden);

	// Merge delta with a second session's live carried variables.
	const liveCarried: Record<string, string> = {
		PATH: ["/other/bin", "/usr/bin"].join(delimiter),
		HOME: "/home/tester",
		USER: "tester",
		XDG_DATA_DIRS: "/custom/share",
		GH_TOKEN: "ghp_live_2",
		AWS_ACCESS_KEY_ID: "AKIA_LIVE_2",
		SSH_AUTH_SOCK: "/tmp/ssh-2.sock",
		CLAUDE_CODE_SESSION_ID: "claude-sess-2",
		TMPDIR: "/tmp/sess-2",
		CARGO_HOME: "/caller/cargo-home",
	};
	const merged = applyShellEnvironmentDelta(liveCarried, delta, "/repo");
	expect(merged).toEqual({
		PATH: ["/nix/store/dev/bin", "/other/bin", "/usr/bin"].join(delimiter),
		HOME: "/home/tester",
		XDG_DATA_DIRS: ["/nix/store/dev/share", "/custom/share"].join(delimiter),
		GH_TOKEN: "ghp_live_2",
		AWS_ACCESS_KEY_ID: "AKIA_LIVE_2",
		SSH_AUTH_SOCK: "/tmp/ssh-2.sock",
		CLAUDE_CODE_SESSION_ID: "claude-sess-2",
		TMPDIR: "/tmp/sess-2",
		CARGO_HOME: "/repo/.git/cargo-home",
		IN_NIX_SHELL: "impure",
		RUSTFLAGS: "-D warnings",
	});
});

test("dev-shell env cache key invalidates on drvPath or stable inputs and parser rejects corrupt or sensitive entries", () => {
	const dir = tempDir();
	const base = { PATH: "/usr/bin", HOME: "/home/a" };
	const k1 = devShellEnvKey("/nix/store/a.drv", dir, base);
	const k2 = devShellEnvKey("/nix/store/b.drv", dir, base);
	const k3 = devShellEnvKey("/nix/store/a.drv", dir, { PATH: "/usr/local/bin", HOME: "/home/a" });
	expect(k1).not.toBe(k2);
	expect(k1).not.toBe(k3);
	expect(isSensitiveOrEphemeralEnv("GH_TOKEN")).toBe(true);
	expect(isSensitiveOrEphemeralEnv("AWS_SECRET_ACCESS_KEY")).toBe(true);
	expect(isSensitiveOrEphemeralEnv("MBX_CARGO_SHIM_DIR")).toBe(true);
	expect(isSensitiveOrEphemeralEnv("IN_NIX_SHELL")).toBe(false);
	expect(isSensitiveOrEphemeralEnv("CARGO_HOME")).toBe(false);

	const valid = {
		version: DEV_SHELL_ENV_SCHEMA_VERSION,
		kind: "delta",
		set: { A: "1" },
		prepend: { PATH: "/nix/bin" },
		unset: [],
		mbxShim: null,
		rooted: ["QUEST_DEV_SHELL", "out"],
	};
	expect(parseDevShellEnvEntry(valid)).toEqual(valid);
	expect(parseDevShellEnvEntry({ ...valid, version: 999 })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, extra: true })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, kind: "live" })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, set: { GH_TOKEN: "x" } })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, prepend: { AWS_FOO: "x" } })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, unset: ["SSH_AUTH_SOCK"] })).toBeUndefined();
	expect(parseDevShellEnvEntry({ ...valid, rooted: ["GH_TOKEN"] })).toBeUndefined();
	const live = { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" };
	expect(parseDevShellEnvEntry(live)).toEqual(live);
	expect(parseDevShellEnvEntry({ ...live, set: {} })).toBeUndefined();
});

test.if(posix)("devShellEnvCache enforces 0700/0600 permissions and recovers from corrupt entries", async () => {
	const cacheHome = tempDir();
	const cache = devShellEnvCache({ XDG_CACHE_HOME: cacheHome });
	const dir = join(cacheHome, "quest");
	const databasePath = join(dir, "dev-shell-env.sqlite");
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	const key = "a".repeat(64);
	const delta = {
		version: DEV_SHELL_ENV_SCHEMA_VERSION,
		kind: "delta" as const,
		set: { IN_NIX_SHELL: "impure" },
		prepend: {},
		unset: [],
		mbxShim: null,
		rooted: [],
	};
	await cache.set(key, delta);
	expect(statSync(databasePath).mode & 0o777).toBe(0o600);
	expect(await cache.get(key)).toEqual(delta);
	const corrupt = new Database(databasePath);
	// Corrupt entry is deleted and returned as a miss.
	corrupt.query("UPDATE entries SET value = ? WHERE key = ?").run("{not-json", key);
	corrupt.close();
	expect(await cache.get(key)).toBeUndefined();
	// Tampered file holding a secret variable name is also rejected and unlinked.
	const tampered = new Database(databasePath);
	tampered
		.query("INSERT INTO entries (key, value, accessed_at, size_bytes) VALUES (?, ?, ?, ?)")
		.run(key, JSON.stringify({ ...delta, set: { GH_TOKEN: "leaked" } }), Date.now(), 1);
	tampered.close();
	expect(await cache.get(key)).toBeUndefined();
	// Group/world-writable directory is refused.
	chmodSync(dir, 0o777);
	expect(() => devShellEnvCache({ XDG_CACHE_HOME: cacheHome })).toThrow(
		"must belong to this user and be writable by no one else",
	);
	// Sanity-check no file leaked.
	chmodSync(dir, 0o700);
	expect(existsSync(databasePath)).toBe(true);
});

/** `reads` without memoizing the task's patterns, which the memoized one must agree with everywhere. */
function readsReference(task: ManifestTask, invalidateAll: string[], unit: WorkspaceUnit | null) {
	const inputs =
		unit === null ? task.inputs : [...task.inputs, ...unit.member.units.flatMap((name) => task.unitInputs[name] ?? [])];
	const owner = (path: string): string | undefined => {
		let found: string | undefined;
		for (const dir of unit!.dirs)
			if ((dir === "" || path.startsWith(`${dir}/`)) && (found === undefined || dir.length > found.length)) found = dir;
		return found;
	};
	const own = (path: string, mode: string): boolean => {
		if (inputs.some((pattern) => matches(pattern, path))) return true;
		if (unit === null) return task.paths === null || task.paths.some((pattern) => matches(pattern, path));
		if (WORKSPACE_SHARED[unit.kind].includes(path)) return true;
		const { dirs, local, testsIn, reads } = unit.member;
		const dir = owner(path);
		if (testsIn !== null && dir !== undefined && ![testsIn, ...local].includes(dir) && matches("**/*.test.*", path))
			return false;
		if (mode === "160000" && [...dirs, ...local, ...reads].some((dir) => dir === path || dir.startsWith(`${path}/`)))
			return true;
		if (dir !== undefined && (dirs.includes(dir) || local.includes(dir))) return true;
		const stem = path.replace(/\.[^./]*$/, "");
		if (reads.some((each) => path === each || path.startsWith(`${each}/`) || stem === each)) return true;
		return (
			(dir === undefined || dir === "") &&
			!(WORKSPACE_LOCKS[unit.kind] as readonly string[]).includes(path) &&
			(task.paths?.some((pattern) => matches(pattern, path)) ?? false)
		);
	};
	return (path: string, mode: string) =>
		invalidateAll.some((pattern) => matches(pattern, path)) ||
		(own(path, mode) && !task.exclude.some((pattern) => matches(pattern, path)));
}

test("every unit reads exactly the files it reads without memoizing the task's patterns", () => {
	// A deterministic generator, so a failure reproduces from its seed.
	let state = 0x9e3779b9;
	const next = (n: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
	const pick = <T>(from: readonly T[]): T => from[next(from.length)]!;
	const some = <T>(from: readonly T[], most: number): T[] => [
		...new Set(Array.from({ length: from.length === 0 ? 0 : next(most + 1) }, () => pick(from))),
	];
	const DIRS = ["", "a", "a/b", "ab", "js/x", "js/x/bench", "js/y", "vendor", "lib"];
	const NAMES = ["index.ts", "util.js", "README.md", "package.json", "bun.lock", "Cargo.toml", "fixture", "x.test.ts"];
	const PATTERNS = ["*.md", "a/", "**/*.ts", "js/**", "lib/util*", "bun.lock", "package.json", "js/x/bench/", "vendor"];
	const READS = ["lib/util", "lib", "a/b/fixture", "js/y/index.ts", "vendor/deep", "ab"];
	for (let round = 0; round < 200; round++) {
		const files = [...new Set(Array.from({ length: 40 }, () => [pick(DIRS), pick(NAMES)].filter(Boolean).join("/")))]
			.sort()
			.map((path) => ({
				path,
				mode: next(10) === 0 ? "160000" : "100644",
				oid: path,
			}));
		const unitNames = ["p", "q", "r"];
		const task = {
			paths: next(3) === 0 ? null : some(PATTERNS, 3),
			inputs: some(PATTERNS, 2),
			unitInputs: Object.fromEntries(unitNames.filter(() => next(3) === 0).map((name) => [name, some(PATTERNS, 2)])),
			exclude: some(PATTERNS, 2),
		} as unknown as ManifestTask;
		const all = some(DIRS, 6);
		// One task asked of many units and two invalidate_all lists, as a run's digests and selections ask it.
		for (const invalidateAll of [some(PATTERNS, 1), some(PATTERNS, 1)])
			for (let each = 0; each < 4; each++) {
				const kind = pick(["cargo", "js"] as const);
				const unit: WorkspaceUnit | null =
					each === 0
						? null
						: {
								kind,
								dirs: all,
								member: {
									name: "p",
									units: some(unitNames, 2),
									dirs: some(all, 2),
									local: some(all, 1),
									testsIn: kind === "js" ? pick(DIRS) : null,
									reads: some(READS, 3),
									packages: [],
									unlisted: [],
								},
							};
				const expected = readsReference(task, invalidateAll, unit);
				expect(inputFiles(task, files, invalidateAll, unit)).toEqual(
					files.filter((file) => expected(file.path, file.mode)),
				);
				if (unit !== null)
					for (const { path } of files)
						expect(unitSelected(task, invalidateAll, unit, [path])).toBe(
							workspaceRoot(unit.kind, path) || expected(path, "160000"),
						);
			}
	}
});

test("a task's digest names Cargo's configuration only when the task may run Cargo", () => {
	const uses = (extra: string, files: string[] = [], run = "x", hasCargoRepo = false) => {
		const text = `[tests.a]\ntier = "pr"\nrun = ${JSON.stringify(run)}\n${extra}\n`;
		const parsed = parseQuestManifest(text);
		if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
		return usesCargo(
			parsed.manifest.tasks[0]!,
			files.map((path) => ({ path, mode: "100644", oid: "0" })),
			hasCargoRepo,
		);
	};
	for (const key of ["paths", "inputs"]) {
		for (const path of ["Cargo.lock", "crates/*/Cargo.toml", ".cargo/", ".cargo/config.toml"])
			expect(uses(`${key} = ["${path}"]`), `${key} ${path}`).toBe(true);
		for (const path of ["**/*.rs", "rust-toolchain", "rust-toolchain.toml"]) {
			const extra = `${key} = ["${path}"]`;
			expect(uses(extra), extra).toBe(false);
			expect(uses(extra, [], "just test", true), extra).toBe(true);
		}
	}
	expect(uses('workspace = "cargo"')).toBe(true);
	expect(uses('paths = ["crates/"]\ncaches = ["mbx"]')).toBe(true);
	expect(uses('paths = ["crates/"]\npass = ["CARGO_HOME"]')).toBe(true);
	expect(uses('paths = ["crates/"]\nenvironment = { CARGO_NET_OFFLINE = "1" }')).toBe(true);
	for (const run of ["cargo fmt --check", "env A=1 cargo nextest run", "mbx test"])
		expect(uses('paths = ["crates/"]', [], run), run).toBe(true);
	for (const run of ["rustfmt --check", "rustc src/main.rs"])
		expect(uses('paths = ["**/*.rs"]', [], run), run).toBe(false);
	// A whole-tree task may run Cargo through another script, where there is a root workspace to run it in.
	expect(uses("", ["Cargo.toml", "ci.sh"], "just ci")).toBe(true);
	expect(uses("", [".cargo/config.toml", "ci.sh"], "just ci")).toBe(true);
	expect(uses("", ["rust/Cargo.toml", "rust/Cargo.lock"], "just ci")).toBe(true);
	expect(uses("", ["test/fixtures/rust/Cargo.toml", "ci.sh"], "just ci")).toBe(false);
	// So may a package's own script, for a native addon.
	expect(uses('workspace = "js"', ["js/native/src/lib.rs"], "bun test")).toBe(false);
	expect(uses('workspace = "js"', ["js/native/src/lib.rs"], "bun test", true)).toBe(true);
	expect(uses('workspace = "js"', ["js/a.ts"], "bun test")).toBe(false);
	// So may a task whose declared paths hold Rust sources.
	for (const file of ["crates/a/Cargo.toml", "crates/Cargo.lock", "crates/.cargo/config"])
		expect(uses('paths = ["crates/"]', [file], "just test"), file).toBe(true);
	expect(uses('paths = ["crates/"]', ["crates/a/src/lib.rs"], "just test")).toBe(false);
	expect(uses('paths = ["crates/"]', ["crates/a/src/lib.rs"], "just test", true)).toBe(true);
	expect(uses('paths = ["docs/"]', ["docs/a.md"], "biome check .")).toBe(false);
	expect(uses('workspace = "js"\npaths = ["js/"]', ["js/a.ts"], "bun test")).toBe(false);
	expect(uses('paths = ["src/cargo-notes.rst", "Cargo.toml.md"]')).toBe(false);
});
