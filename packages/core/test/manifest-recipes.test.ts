import { expect, test } from "bun:test";
import { loadQuestManifest, parseQuestManifest, redeclaredTasks } from "../src/manifest";

const manifest = (text: string, facts = {}) => {
	const parsed = parseQuestManifest(text, facts);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	return parsed.manifest;
};

test("interactive tasks parse with descriptions and do not enter test selection", () => {
	const parsed = manifest('[tasks.dev]\ndesc = "Development server"\nnix = false\nrun = "bun dev"\n');
	expect(parsed.tasks[0]).toMatchObject({
		name: "dev",
		kind: "task",
		tier: null,
		interactive: true,
		description: "Development server",
	});
});

test("task descriptions and quest checks accept only their canonical keys", () => {
	const description = parseQuestManifest('[tasks.dev]\ndescription = "Development server"\nrun = "bun dev"\n');
	expect(description.ok).toBe(false);
	if (!description.ok) expect(description.problems.join("\n")).toContain("unknown key `description`");
	const questCheck = parseQuestManifest("[recipes]\nlint = { quest-check = false }", { hasQuest: true });
	expect(questCheck.ok).toBe(false);
	if (!questCheck.ok) expect(questCheck.problems.join("\n")).toContain("unknown key `quest-check`");
});

test("recipes expand opt-in checks and explicit tests override generated names", () => {
	const parsed = manifest(
		`[recipes]\nlint = { shellcheck = false }\nts = { biome = false }\n[tests.tsc]\ntier = "gate"\nrun = "custom tsc"\n`,
		{ hasGithub: true, hasQuest: true, hasBiome: true },
	);
	const names = parsed.tasks.map((task) => task.name);
	expect(names).toContain("format");
	expect(names).toContain("actionlint");
	expect(parsed.tasks.find((task) => task.name === "quest-check")).toMatchObject({ cache: false });
	const disabled = manifest("[recipes]\nlint = { quest_check = false }", { hasQuest: true });
	expect(disabled.tasks.map(({ name }) => name)).not.toContain("quest-check");
	expect(names).not.toContain("shellcheck");
	expect(names).not.toContain("biome");
	expect(parsed.tasks.find((task) => task.name === "tsc")?.run).toBe("custom tsc");
});

/** A formatter that runs on Windows, without which no recipe checks formatting there. */
const WINDOWS_FMT = '[fmt]\nrun = "x"\nnix = false\nos = ["linux", "windows"]\n';

test("Nix recipes normalize Windows targets into host tasks", () => {
	const implicit = manifest(`[recipes]\nlint = true`, { hasQuest: true });
	expect(implicit.tasks.map(({ name }) => name)).toEqual(["format", "shellcheck", "quest-check"]);
	expect(implicit.tasks.every((task) => !task.os.includes("windows") && !task.scoped)).toBe(true);
	const parsed = manifest(`${WINDOWS_FMT}[recipes]\nlint = { platforms = ["linux/x86_64", "windows/x86_64"] }`, {
		hasQuest: true,
	});
	const windows = parsed.tasks.find((task) => task.name === "windows-format");
	expect(windows).toMatchObject({
		toolchain: "host",
		platforms: ["windows/x86_64"],
		tier: "nightly",
	});
	expect(parsed.tasks.find((task) => task.name === "format")?.platforms).toEqual(["linux/x86_64"]);
});

test("Windows variants keep a non-Nix toolchain and nightly default", () => {
	const parsed = manifest(
		`[recipes]\nts = { toolchain = "mise", platforms = ["linux/x86_64", "windows/x86_64"], biome = false, test = false }`,
	);
	expect(parsed.tasks.map(({ name }) => name)).toEqual(["tsc", "windows-tsc"]);
	expect(parsed.tasks.find((task) => task.name === "windows-tsc")).toMatchObject({
		toolchain: "mise",
		tier: "nightly",
		platforms: ["windows/x86_64"],
	});
	const shared = manifest('[recipes]\nts = { toolchain = "mise", cache = "remote", biome = false, test = false }');
	expect(shared.tasks.map(({ cache }) => cache)).toEqual(["remote"]);
});

test("only the recipe's own Windows selectors opt in and an explicit tier wins", () => {
	const parsed = manifest(`${WINDOWS_FMT}[repo]
platforms = ["linux/aarch64", "windows/x86_64"]
[recipes]
ts = { toolchain = "mise", arch = ["x86_64"] }
lint = { os = ["windows"], tier = "gate", nix = true, shellcheck = false }`);
	expect(parsed.tasks.map(({ name }) => name)).toEqual(["windows-format", "biome", "tsc", "test-packages"]);
	expect(parsed.tasks[0]).toMatchObject({
		platforms: ["windows/x86_64", "windows/aarch64"],
		tier: "gate",
		toolchain: "host",
		cache: false,
	});
	for (const task of parsed.tasks.slice(1)) expect(task.platforms).toEqual(["linux/x86_64"]);
});

test("recipes run as Windows host tasks in a repository that targets only Windows", () => {
	const parsed = manifest(`${WINDOWS_FMT}[repo]
platforms = ["windows/x86_64"]
primary = "windows/x86_64"
[recipes]
lint = { shellcheck = false }
ts = { toolchain = "mise", biome = false, test = false, tier = "gate" }`);
	expect(parsed.tasks.map(({ name }) => name)).toEqual(["windows-format", "windows-tsc"]);
	// Their platforms are the repository's, not their own.
	for (const task of parsed.tasks) expect(task).toMatchObject({ platforms: ["windows/x86_64"], scoped: false });
	expect(parsed.tasks[0]).toMatchObject({ toolchain: "host", tier: "nightly", cache: false });
	expect(parsed.tasks[1]).toMatchObject({ toolchain: "mise", tier: "gate", cache: "local" });
});

test("formatting is checked on Windows only by a [fmt] that runs there", () => {
	const names = (fmt: string) =>
		manifest(`${fmt}[recipes]\nlint = { platforms = ["linux/x86_64", "windows/x86_64"] }`).tasks.map(
			({ name }) => name,
		);
	const without = ["format", "shellcheck", "windows-shellcheck"];
	expect(names("")).toEqual(without);
	expect(names('[fmt]\nrun = "x"\n')).toEqual(without);
	expect(names('[fmt]\nrun = "x"\nnix = false\nos = ["linux"]\n')).toEqual(without);
	expect(names(WINDOWS_FMT)).toEqual(["format", "windows-format", "shellcheck", "windows-shellcheck"]);
});

test("a recipe reports each bad platform selector once", () => {
	const problems = (config: string) => {
		const parsed = parseQuestManifest(
			`[recipes]\nrust = false\nts = { biome = true, tsc = false, test = false, ${config} }`,
		);
		return parsed.ok ? [] : parsed.problems;
	};
	expect(problems('os = ["macos"], arch = ["armv7"]')).toEqual([
		"quest.toml: [tests.biome]: unsupported platform macos/armv7",
	]);
	expect(problems('os = ["linux", "windows"], arch = ["x86_64", "armv7"]')).toEqual([
		"quest.toml: [tests.biome]: unsupported platform windows/armv7",
	]);
	expect(problems('os = ["bogus"]')).toEqual([
		"quest.toml: [tests.biome] os: `bogus`: expected one of linux, macos, windows",
	]);
	expect(problems('platforms = ["linux/x86_64"], os = ["linux"]')).toEqual([
		"quest.toml: [tests.biome]: cannot mix platforms with os or arch",
	]);
});

test("Rust documentation is enabled by default and can be opted out", () => {
	const enabled = manifest("[recipes]\nrust = true");
	expect(enabled.tasks.find((task) => task.name === "doc")?.run).toBe("cargo doc --locked --workspace --no-deps");
	expect(enabled.tasks.find((task) => task.name === "clippy")?.run).toContain("-- -D warnings");
	expect(enabled.tasks.find((task) => task.name === "clippy")?.inputs).toContain(".cargo/config.toml");
	expect(enabled.tasks.find((task) => task.name === "nextest")?.inputs).not.toContain("Cargo.lock");
	const disabled = manifest("[recipes]\nrust = { doc = false }");
	expect(disabled.tasks.some((task) => task.name === "doc")).toBe(false);
});

test("invalid platform selectors are not lost while normalizing Windows recipes", () => {
	const parsed = parseQuestManifest(`[recipes]\nlint = { os = ["windows", "bogus"] }`);
	expect(parsed.ok).toBe(false);
	if (parsed.ok) return;
	expect(parsed.problems.join("\n")).toContain("bogus");
});

test("editing an interactive task does not invalidate test declarations", () => {
	const before = manifest('[tasks.dev]\nrun = "echo one"\n[tests.check]\ntier = "gate"\nrun = "check"\n');
	const after = manifest('[tasks.dev]\nrun = "echo two"\n[tests.check]\ntier = "gate"\nrun = "check"\n');
	expect(redeclaredTasks(after, ["quest.toml"], before)).toEqual(new Set());
});

test("included interactive tasks are namespaced by their manifest directory", () => {
	const files = new Map([
		["quest.toml", '[repo]\ninclude = ["a/ci/quest.toml", "b/ci/quest.toml"]\n'],
		["a/ci/quest.toml", '[tasks.build]\nrun = "build"\n[tasks.dev]\nafter = ["build"]\nrun = "echo dev"\n'],
		["b/ci/quest.toml", '[tasks.dev]\nrun = "echo dev"\n'],
	]);
	const parsed = loadQuestManifest((path) => (files.has(path) ? { kind: "file", text: files.get(path)! } : null));
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	expect(parsed.manifest.tasks.map(({ name, after }) => [name, after])).toEqual([
		["a:ci:build", []],
		["a:ci:dev", ["a:ci:build"]],
		["b:ci:dev", []],
	]);
});
