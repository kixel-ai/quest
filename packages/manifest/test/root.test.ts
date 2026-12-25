import { expect, test } from "bun:test";
import { manifestProblems } from "../src/root";
import { CACHED_FLAKE } from "./flake";

/** A test named `name` running `run` without Nix. */
const task = (name: string, run: string) => `[tests.${name}]\ntier = "pr"\nnix = false\nrun = ${JSON.stringify(run)}\n`;

/** The public key of Kixel Quest's cache. */
const KEY = "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=";

/** What `quest check` reports for this quest.toml beside this flake.nix, or none. */
const manifestProblemsOf = (manifest: string, flake: string | null) =>
	manifestProblems((path) => {
		if (path === "quest.toml") return { kind: "file", text: manifest };
		return path === "flake.nix" && flake !== null ? { kind: "file", text: flake } : null;
	});

test("quest.toml needs flake.nix and Kixel Quest's cache only for the features it declares", () => {
	const nixTask = '[tests.a]\ntier = "pr"\nrun = "x"\n';
	const nixFmt = '[fmt]\nrun = "x"\n';
	const shell = '[repo]\nshell = ["nix/"]\n';
	const cache = '[repo]\ncache = ["packages.default"]\n';
	const taskCache = '[repo]\ntask_cache = "public"\n';
	for (const manifest of [
		"[repo]\nauto_merge = false\n",
		`${nixFmt}nix = false\n`,
		task("a", "true"),
		`${taskCache}${task("a", "true")}`,
	])
		expect(manifestProblemsOf(manifest, null), manifest).toEqual([]);

	const off = (names: string) => `; set nix = false on ${names} to run without Nix`;
	for (const [manifest, features, fix] of [
		[nixTask, "a", off("a")],
		[nixFmt, "[fmt]", off("[fmt]")],
		[shell, "[repo] shell", ""],
		[cache, "[repo] cache", ""],
		[`${shell}${nixTask}${task("b", "true")}${nixFmt}`, "a, [fmt], [repo] shell", off("a, [fmt]")],
	] as const)
		expect(manifestProblemsOf(manifest, null), manifest).toEqual([
			`quest.toml: Nix is needed by ${features}, but there is no flake.nix at its root${fix}`,
		]);

	for (const manifest of [nixTask, nixFmt, shell, task("a", "true")])
		expect(manifestProblemsOf(manifest, "{ }"), manifest).toEqual([]);
	for (const [manifest, feature] of [
		[cache, "[repo] cache"],
		[`${taskCache}${nixTask}`, "[repo] task_cache"],
		[`${taskCache}${nixFmt}`, "[repo] task_cache"],
		[`${taskCache}shell = ["nix/"]\n`, "[repo] task_cache"],
	] as const) {
		expect(manifestProblemsOf(manifest, "{ }"), manifest).toEqual([
			`quest.toml: ${feature} uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters`,
		]);
		expect(manifestProblemsOf(manifest, CACHED_FLAKE), manifest).toEqual([]);
	}
});

test("a repository with [repo] cache substitutes from Kixel Quest's cache in nixConfig", () => {
	const problems = (flake: string) => manifestProblemsOf('[repo]\ncache = ["packages.default"]\n', flake);
	const missing = [
		"quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters",
	];
	const untrusted = [
		`quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list ${KEY} in extra-trusted-public-keys`,
	];
	expect(problems(CACHED_FLAKE)).toEqual([]);
	// Each lists the cache, and none trusts its key.
	for (const flake of [
		'{ nixConfig.extra-substituters = [ "https://cache.nixos.org" "https://nix.kixel.quest/" ]; }',
		'{ nixConfig = { substituters = [\n # the shared cache\n "https://nix.kixel.quest"\n ]; }; }',
		'{ nixConfig = { "extra-substituters" = [ "https://nix.kixel.quest" ]; extra-trusted-public-keys = [ "k:v" ]; }; }',
		// A space-separated string, as Nix also reads a list setting.
		'{ nixConfig.extra-substituters = "https://cache.nixos.org https://nix.kixel.quest"; }',
		// Strings holding comment and brace characters, and values with their own `;`, before and after it.
		[
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
			'{ inputs.a.url = "github:o/r#x"; excludes = [ "vendor/*" ]; hook = \'\'echo "${pkgs.x}" }\'\';',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
			'  outputs = inputs: with inputs; let a = 1; in { b = "${a}"; };',
			'  nixConfig = { extra-substituters = [ "https://nix.kixel.quest" ]; };',
			'  other = [ "*/generated" ]; }',
		].join("\n"),
		// A `with` whose `;` is inside a bracket, before it.
		'{ outputs = p: { devShells.x = with p; mkShell { }; }; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; }',
	])
		expect(problems(flake), flake).toEqual(untrusted);
	const listed = 'nixConfig.extra-substituters = [ "https://nix.kixel.quest" ];';
	for (const keys of [
		`nixConfig.trusted-public-keys = [ "cache.nixos.org-1:x" "${KEY}" ];`,
		`nixConfig = { "extra-trusted-public-keys" = "cache.nixos.org-1:x ${KEY}"; };`,
	])
		expect(problems(`{ ${listed} ${keys} }`), keys).toEqual([]);
	for (const keys of [
		`# nixConfig.extra-trusted-public-keys = [ "${KEY}" ];`,
		'nixConfig.extra-trusted-public-keys = [ "nix.kixel.quest-1:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];',
		`outputs = _: { nixConfig.extra-trusted-public-keys = [ "${KEY}" ]; };`,
		`nixConfig.extra-substituters2 = [ "${KEY}" ];`,
	])
		expect(problems(`{ ${listed} ${keys} }`), keys).toEqual(untrusted);
	// Nix applies the base setting after extra-<setting>, replacing what it added.
	expect(
		problems(
			`{ ${listed} nixConfig.extra-trusted-public-keys = [ "${KEY}" ]; nixConfig.trusted-public-keys = [ "cache.nixos.org-1:x" ]; }`,
		),
	).toEqual([
		`quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list ${KEY} in trusted-public-keys`,
	]);
	expect(
		problems(
			'{ nixConfig = { substituters = [ "https://cache.nixos.org" ]; extra-substituters = [ "https://nix.kixel.quest" ]; }; }',
		),
	).toEqual([
		"quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in substituters",
	]);
	for (const flake of [
		"{ outputs = _: { }; }",
		'{\n  # nixConfig.extra-substituters = [ "https://nix.kixel.quest" ];\n}',
		'{ nixConfig = { extra-substituters = [ "https://cache.nixos.org" ]; }; shellHook = "https://nix.kixel.quest"; }',
		'{ nixConfig = { extra-trusted-public-keys = [ "https://nix.kixel.quest" ]; }; }',
		'{ nixConfig.extra-substituters = [ "https://nix.kixel.quest.example" ]; }',
		'{ /* nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; */ }',
		// Nix reads only the top-level nixConfig, not one in outputs or a let.
		'{ outputs = _: { nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; }; }',
		'{ outputs = _: let a = 1; nixConfig = { extra-substituters = [ "https://nix.kixel.quest" ]; }; in { }; }',
		// A path whose component reads as `in`.
		'{ outputs = _: let dir = ./in/default.nix; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
		// An interpolated path whose text after an interpolation reads as `in`.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		'{ outputs = _: let dir = ./profiles/${"local"}-in; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		'{ outputs = _: let dir = ./${"x"}/in; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
	])
		expect(problems(flake), flake).toEqual(missing);
});
