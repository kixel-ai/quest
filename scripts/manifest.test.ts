// This repository's gate, checked against its real manifest and workspace by quest-check.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { jsWorkspace } from "../packages/cli/src/ci/js-workspace";
import { readManifest } from "../packages/cli/src/ci/manifest";
import { reads, unitSelected } from "../packages/cli/src/ci/task-cache";
import { git } from "../packages/cli/src/sys/git";
import { chosenTasks, unitMatches } from "../packages/core/src/manifest-plan";
import { ignoredPaths } from "./test";

const root = resolve(import.meta.dirname, "..");
const manifest = readManifest(root);
const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
const workspace = jsWorkspace(root, listed);

const selected = (path: string) =>
	chosenTasks(manifest, {
		platform: manifest.repo.primary,
		tier: "gate",
		only: null,
		tags: null,
		changed: [path],
		base: manifest,
	});

const unitOf = (taskName: string, memberName: string) => {
	const task = manifest.tasks.find((t) => t.name === taskName)!;
	const member = workspace.forTask(task).find((m) => m.name === memberName)!;
	const unit = { kind: "js" as const, member, dirs: workspace.dirs };
	return {
		task,
		member,
		unit,
		keyed: reads(task, manifest.repo.invalidateAll, unit),
		picked: (path: string) => unitSelected(task, manifest.repo.invalidateAll, unit, [path]),
	};
};

test("each test belongs to exactly one of just check and just test", () => {
	for (const { name, kind, tags } of manifest.tasks) {
		if (kind === "test") expect(tags.includes("check"), name).not.toBe(tags.includes("test"));
	}
});

test("each workspace member runs in exactly one package test task", () => {
	const tasks = ["test-packages", "test-server-packages"].map((name) => manifest.tasks.find((t) => t.name === name)!);
	for (const { name } of workspace.packages) {
		const included = tasks.filter((task) => !task.excludeUnits.some((pattern) => unitMatches(pattern, name)));
		expect(included, name).toHaveLength(1);
	}
});

test("scoped scripts/test.ts invocations skip scanning packages/server/test", () => {
	const fail = () => {
		throw new Error("should not scan packages/server/test");
	};
	for (const args of [
		["packages/cli/"],
		["packages/land/"],
		["packages/cli/test/cli.test.ts", "-t", "help"],
		["--parallel=4", "packages/core/"],
	]) {
		const ignored = ignoredPaths(args, "linux", fail);
		expect(ignored, args.join(" ")).toContain("packages/server");
	}
	for (const args of [
		[],
		["-t", "migrations"],
		["packages/"],
		["packages/server/"],
		["."],
		["packages/cli/../server/"],
	]) {
		let scanned = false;
		const ignored = ignoredPaths(args, "linux", () => {
			scanned = true;
			return ["alerts.test.ts", "server-migrations.test.ts"];
		});
		expect(scanned, args.join(" ")).toBe(true);
		expect(ignored, args.join(" ")).toContain("packages/server/test/alerts.test.ts");
		expect(ignored, args.join(" ")).not.toContain("packages/server/test/server-migrations.test.ts");
	}
});

test("the CLI and land gates key their real external inputs and skip server tests, docs, quests and the install hook", () => {
	const cli = unitOf("test-packages", "@kixel-ai/quest-cli");
	const land = unitOf("test-packages", "@kixel-ai/quest-land");
	expect(cli.task.unitInputs["@kixel-ai/quest-land"]).toContain("scripts/test.ts");
	for (const path of [
		"justfile",
		"quest.toml",
		"mise.toml",
		"mise.lock",
		"nix/mk-flake.nix",
		"nix/mbx-shell-hook.sh",
		"scripts/test.ts",
		".agents/skills/quest-start/SKILL.md",
		".claude/skills/quest-start/SKILL.md",
		"VISION.md",
	]) {
		expect(selected(path).has("test-packages"), path).toBe(true);
		expect(cli.keyed(path, "100644"), path).toBe(true);
		expect(cli.picked(path), path).toBe(true);
	}
	for (const path of ["scripts/test.ts", "packages/cli/src/bin.ts", "packages/cli/test/resolve-entry.ts"]) {
		expect(land.keyed(path, "100644"), path).toBe(true);
		expect(land.picked(path), path).toBe(true);
	}
	// Editing server tests must not select or invalidate CLI or land (#3139).
	for (const path of ["packages/server/test/alerts.test.ts", "packages/server/test/server-migrations.test.ts"]) {
		expect(cli.keyed(path, "100644"), path).toBe(false);
		expect(cli.picked(path), path).toBe(false);
		expect(land.keyed(path, "100644"), path).toBe(false);
		expect(land.picked(path), path).toBe(false);
	}
	for (const path of ["docs/context.md", "docs/vision.md", "quest/README.md", "nix/node-modules-hook.sh"]) {
		const tasks = selected(path);
		expect(tasks.has("test-packages"), path).toBe(false);
		expect(cli.keyed(path, "100644"), path).toBe(false);
		expect(tasks.has("docs") && tasks.has("quest-check"), path).toBe(true);
		if (path.endsWith(".sh")) expect(tasks.has("test-scripts")).toBe(true);
	}
});

test("test-server-packages skips quest and docs edits while selecting every file server and e2e read", () => {
	const server = unitOf("test-server-packages", "@kixel-ai/quest-server");
	const e2e = unitOf("test-server-packages", "@kixel-ai/quest-e2e");
	for (const path of [
		"quest/README.md",
		"quest/m0/ci/quest-stable-release-cutover.md",
		"docs/context.md",
		"README.md",
		"packages/cache/src/index.ts",
	]) {
		expect(selected(path).has("test-server-packages"), path).toBe(false);
		expect(server.picked(path), path).toBe(false);
		expect(server.keyed(path, "100644"), path).toBe(false);
		expect(e2e.picked(path), path).toBe(false);
		expect(e2e.keyed(path, "100644"), path).toBe(false);
	}
	for (const path of [
		"design/theme/logo.svg",
		"justfile",
		"packages/server/src/main.ts",
		"packages/server/test/alerts.test.ts",
		"packages/server/migrations/001.sql",
		"packages/core/src/doc.ts",
		"packages/protocol/src/ingest.ts",
		"packages/github/src/client.ts",
		"packages/test-support/src/teardown.ts",
		"bun.lock",
		"bunfig.toml",
	]) {
		expect(selected(path).has("test-server-packages"), path).toBe(true);
		expect(server.picked(path), path).toBe(true);
		expect(server.keyed(path, "100644"), path).toBe(true);
	}
	for (const path of [
		"tests/e2e/schema.test.ts",
		"packages/server/src/main.ts",
		"packages/server/test/run.ts",
		"packages/server/test/clickhouse.ts",
		"packages/server/migrations/001.sql",
		"packages/cli/src/bin.ts",
		"packages/cli/assets/CONTEXT.md",
		"packages/land/src/land-events.ts",
		"design/theme/logo.svg",
		"justfile",
		"bun.lock",
		"bunfig.toml",
	]) {
		expect(selected(path).has("test-server-packages"), path).toBe(true);
		expect(e2e.picked(path), path).toBe(true);
		expect(e2e.keyed(path, "100644"), path).toBe(true);
	}
	// Editing a server or CLI unit test does not select e2e; editing a CLI source does not select server.
	expect(server.picked("packages/cli/src/bin.ts")).toBe(false);
	expect(e2e.picked("packages/server/test/alerts.test.ts")).toBe(false);
	expect(e2e.picked("packages/cli/test/cli.test.ts")).toBe(false);
});

/**
 * Dynamic repo-root and escaping-template readers explicitly audited in `unit_scope = "package"` tests, with the
 * concrete repository paths each dynamic expression reads (every one verified to be keyed below). Adding a new
 * dynamic root read or escaping template anywhere else fails closed.
 */
const AUDITED_DYNAMIC_ROOT_READERS: Record<string, readonly string[]> = {
	"packages/cli/test/skills.test.ts": [
		".claude/skills/quest-start/SKILL.md",
		".agents/skills/quest-start/SKILL.md",
		"VISION.md",
	],
	"packages/cli/test/test-mise.test.ts": ["mise.toml", "mise.lock"],
	"packages/cli/test/task-cache.test.ts": ["nix/mk-flake.nix", "nix/mbx-shell-hook.sh"],
	"packages/cli/test/review-record.test.ts": ["packages/cli/assets/CONTEXT.md"],
	"packages/server/scripts/check-skew.ts": ["packages/server/src/wire.ts", "packages/server/test/wire/shared.ts"],
	"packages/server/test/prices.test.ts": ["justfile"],
	"packages/server/test/skew.test.ts": ["packages/server/src/wire.ts", "packages/server/test/wire/shared.ts"],
	"packages/server/test/http-skew.test.ts": ["packages/server/src/wire.ts", "packages/server/test/wire/shared.ts"],
	"tests/e2e/schema.test.ts": ["bunfig.toml"],
};

function auditExternalReads(
	label: string,
	file: string,
	text: string,
	memberDir: string,
	memberDirs: readonly string[],
	keyed: (path: string, mode: string) => boolean,
): string[] {
	const missing: string[] = [];
	const fileDir = dirname(join(root, file));
	const audited = AUDITED_DYNAMIC_ROOT_READERS[file];
	let sawDynamicRoot = false;
	const checkTarget = (raw: string, baseDir = fileDir) => {
		const full = resolve(baseDir, raw);
		const rel = relative(root, full).split(sep).join("/");
		if (rel.startsWith("../") || rel === ".." || rel === ".tmp" || rel.startsWith(".tmp/")) return;
		if (rel === "") {
			sawDynamicRoot = true;
			if (audited === undefined) missing.push(`${label} (${file}) resolves the repo root without an audited entry`);
			return;
		}
		if (rel === memberDir || rel.startsWith(`${memberDir}/`)) return;
		if (!existsSync(full)) return;
		if (statSync(full).isDirectory()) {
			if (memberDirs.some((dir) => dir === rel || dir.startsWith(`${rel}/`))) return;
			const probe = listed.find((each) => each.startsWith(`${rel}/`));
			if (probe && !keyed(probe, "100644")) missing.push(`${label} (${file}) references ${rel}/, which is not keyed`);
			return;
		}
		if (!keyed(rel, "100644")) missing.push(`${label} (${file}) references ${rel}, which is not keyed`);
	};

	// Track variables initialized to the repository root so `join(ROOT, "foo")` is checked even in audited files.
	const rootVars = new Set<string>();
	for (const match of text.matchAll(
		/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:fileURLToPath\(\s*new URL\(\s*["'`]([^"'`${}]+)["'`]\s*,\s*import\.meta\.url\s*\)\s*\)|(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\s*,\s*["'`]([^"'`${}]+)["'`]\s*\))/g,
	)) {
		const raw = match[2] ?? match[3]!;
		const rel = relative(root, resolve(fileDir, raw)).split(sep).join("/");
		if (rel === "") rootVars.add(match[1]!);
	}
	for (const varName of rootVars) {
		const call = new RegExp(`\\b(?:join|resolve)\\(\\s*${varName}\\s*,\\s*([^\\n)]+)\\)`, "g");
		for (const match of text.matchAll(call)) {
			const rest = match[1]!.trim();
			const literal = /^["'`]([^"'`${}]+)["'`]$/.exec(rest);
			if (literal !== null) checkTarget(literal[1]!, root);
			else {
				sawDynamicRoot = true;
				if (audited === undefined)
					missing.push(`${label} (${file}) joins dynamic path onto ${varName} without an audited entry`);
			}
		}
	}

	// Literal `new URL("...", import.meta.url)` and `join/resolve(import.meta.dir[name], "...")`.
	for (const match of text.matchAll(/new URL\(\s*["'`]([^"'`${}]+)["'`]\s*,\s*import\.meta\.url\s*\)/g))
		checkTarget(match[1]!);
	for (const match of text.matchAll(
		/(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\s*,\s*["'`]([^"'`${}]+)["'`]\s*(?:,\s*([^)\n]+))?\)/g,
	)) {
		const base = match[1]!;
		const tail = match[2]?.trim();
		if (tail === undefined) {
			checkTarget(base);
			continue;
		}
		const literal = /^["'`]([^"'`${}]+)["'`]$/.exec(tail);
		if (literal !== null) {
			checkTarget(posix.join(base, literal[1]!));
			continue;
		}
		const resolvedBase = relative(root, resolve(fileDir, base)).split(sep).join("/");
		if (resolvedBase === memberDir || resolvedBase.startsWith(`${memberDir}/`)) continue;
		sawDynamicRoot = true;
		if (audited === undefined)
			missing.push(`${label} (${file}) joins dynamic path onto ${base} without an audited entry`);
	}

	// Interpolated template literals escaping the package directory fail closed unless explicitly audited.
	for (const match of text.matchAll(
		/(?:new URL\(\s*`([^`]*\$\{[^`]*?)`\s*,\s*import\.meta\.url\s*\)|(?:join|resolve)\(\s*import\.meta\.(?:dir|dirname)\s*,\s*`([^`]*\$\{[^`]*?)`)/g,
	)) {
		const template = match[1] ?? match[2]!;
		const prefix = template.slice(0, template.indexOf("${"));
		const resolvedPrefix = relative(root, resolve(fileDir, prefix || "."))
			.split(sep)
			.join("/");
		if (resolvedPrefix === memberDir || resolvedPrefix.startsWith(`${memberDir}/`)) continue;
		sawDynamicRoot = true;
		if (audited === undefined)
			missing.push(`${label} (${file}) uses escaping template \`${template}\` without an audited entry`);
	}

	if (sawDynamicRoot && audited !== undefined) {
		for (const path of audited)
			if (!keyed(path, "100644")) missing.push(`${label} (${file}) audited root read ${path} is not keyed`);
	}
	if (/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*["']just["']/.test(text) && !keyed("justfile", "100644"))
		missing.push(`${label} (${file}) runs just, but justfile is not keyed`);
	return missing;
}

test("every repo file referenced outside its package by a unit_scope = package test is keyed", () => {
	const missing: string[] = [];
	for (const task of manifest.tasks) {
		if (task.workspace !== "js" || task.unitScope !== "package") continue;
		for (const member of workspace.forTask(task)) {
			if (task.excludeUnits.some((pattern) => unitMatches(pattern, member.name))) continue;
			const unit = { kind: "js" as const, member, dirs: workspace.dirs };
			const keyed = reads(task, manifest.repo.invalidateAll, unit);
			const pkgJson = JSON.parse(readFileSync(join(root, member.dir, "package.json"), "utf8")) as {
				scripts?: { test?: string };
			};
			const runner = /\bbun\s+([^\s]+\.ts)\b/.exec(pkgJson.scripts?.test ?? "")?.[1];
			if (runner && !runner.startsWith(`${member.dir}/`) && !keyed(runner, "100644"))
				missing.push(`${task.name}:${member.name} test script runs ${runner}, which is not keyed`);
			const files = listed.filter(
				(path) => path.startsWith(`${member.dir}/`) && /\.(?:ts|js|mjs)$/.test(path) && existsSync(join(root, path)),
			);
			for (const file of files) {
				const text = readFileSync(join(root, file), "utf8");
				missing.push(...auditExternalReads(`${task.name}:${member.name}`, file, text, member.dir, member.dirs, keyed));
			}
		}
	}
	expect(missing).toEqual([]);
});

test("the repo-root read guard catches undeclared ROOT joins, new root variables, and escaping templates", () => {
	const cli = unitOf("test-packages", "@kixel-ai/quest-cli");
	const skills = readFileSync(join(root, "packages/cli/test/skills.test.ts"), "utf8");
	// Adding an undeclared literal root read inside an audited file fails immediately.
	expect(
		auditExternalReads(
			"cli",
			"packages/cli/test/skills.test.ts",
			`${skills}\nreadFileSync(join(ROOT, "SETUP.md"), "utf8");\n`,
			cli.member.dir,
			cli.member.dirs,
			cli.keyed,
		),
	).toContain("cli (packages/cli/test/skills.test.ts) references SETUP.md, which is not keyed");
	expect(
		auditExternalReads(
			"cli",
			"packages/cli/test/skills.test.ts",
			`${skills}\nreadFileSync(join(ROOT, "README.md"), "utf8");\n`,
			cli.member.dir,
			cli.member.dirs,
			cli.keyed,
		),
	).toContain("cli (packages/cli/test/skills.test.ts) references README.md, which is not keyed");
	// A new unreviewed repo-root variable or escaping template fails closed.
	expect(
		auditExternalReads(
			"cli",
			"packages/cli/test/new.test.ts",
			'const ROOT = join(import.meta.dirname, "../../..");\nreadFileSync(join(ROOT, x));\n',
			cli.member.dir,
			cli.member.dirs,
			cli.keyed,
		).length,
	).toBeGreaterThan(0);
	expect(
		auditExternalReads(
			"cli",
			"packages/cli/test/new.test.ts",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: synthetic source code passed to the static guard
			"readFileSync(new URL(`../../../docs/${name}`, import.meta.url));\n",
			cli.member.dir,
			cli.member.dirs,
			cli.keyed,
		).length,
	).toBeGreaterThan(0);
	expect(
		auditExternalReads(
			"cli",
			"packages/cli/test/new.test.ts",
			'readFileSync(join(import.meta.dirname, "../../..", name));\n',
			cli.member.dir,
			cli.member.dirs,
			cli.keyed,
		).length,
	).toBeGreaterThan(0);
});

test("packages/cli/src/ci/test-*.ts forms an acyclic import graph (including type-only imports)", () => {
	const dir = join(root, "packages/cli/src/ci");
	const files = readdirSync(dir)
		.filter((name) => /^test-.*\.ts$/.test(name))
		.sort();
	const edges = new Map<string, string[]>();
	for (const file of files) {
		const text = readFileSync(join(dir, file), "utf8");
		const deps = [...text.matchAll(/\bfrom\s+["']\.\/(test-[^"']+)["']/g)].map((m) => `${m[1]!}.ts`);
		edges.set(file, [...new Set(deps)]);
	}
	const state = new Map<string, "visiting" | "visited">();
	const cycles: string[] = [];
	const visit = (node: string, stack: string[]) => {
		state.set(node, "visiting");
		for (const next of edges.get(node) ?? []) {
			if (state.get(next) === "visiting") cycles.push([...stack.slice(stack.indexOf(next)), next].join(" -> "));
			else if (!state.has(next)) visit(next, [...stack, next]);
		}
		state.set(node, "visited");
	};
	for (const file of files) if (!state.has(file)) visit(file, [file]);
	expect(cycles).toEqual([]);
});
