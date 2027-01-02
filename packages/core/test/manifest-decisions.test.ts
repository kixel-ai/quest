import { expect, test } from "bun:test";
import {
	orchestratorDecisions,
	PROTECTED_REPO_KEYS,
	repoDecisionsChanged,
	repoDecisionsUnavailable,
	reviewGuard,
} from "../src/manifest-decisions";

test("orchestratorDecisions fails closed and reads only a valid root manifest", () => {
	const read = (text: string | null) => (path: string) =>
		path === "quest.toml" && text !== null ? { kind: "file" as const, text } : null;
	expect(orchestratorDecisions(read('[repo]\ndecisions = "orchestrator"'))).toBe(true);
	expect(orchestratorDecisions(read('[repo]\ndecisions = "maintainer"'))).toBe(false);
	expect(orchestratorDecisions(read("not = ["))).toBe(false);
	expect(orchestratorDecisions(read(null))).toBe(false);
	expect(
		repoDecisionsChanged(
			{ kind: "file", text: '[repo]\ndecisions = "maintainer"' },
			{ kind: "file", text: '[repo]\ndecisions = "orchestrator"' },
		),
	).toContain("[repo] decisions");
	expect(
		repoDecisionsChanged(
			{ kind: "file", text: "[land]\nprune_empty_epics = true" },
			{ kind: "file", text: "[land]\nprune_empty_epics = false" },
		),
	).toBeNull();
	expect(
		repoDecisionsChanged(
			{ kind: "file", text: "invalid = [" },
			{ kind: "file", text: '[repo]\ndecisions = "orchestrator"' },
		),
	).toContain("[repo] decisions");
});

test("PROTECTED_REPO_KEYS strictly widens the previous [repo] key set", () => {
	const PREVIOUS_KEYS = ["decisions", "review"] as const;
	for (const key of PREVIOUS_KEYS) expect(PROTECTED_REPO_KEYS).toContain(key);
	expect([...PROTECTED_REPO_KEYS]).toEqual([
		"decisions",
		"review",
		"auto_merge",
		"merge",
		"stable",
		"conventional_titles",
	]);
	for (const key of PROTECTED_REPO_KEYS) expect(repoDecisionsUnavailable).toContain(key);
});

test("repoDecisionsChanged guards every protected [repo] key and fails closed on unreadable values", () => {
	const file = (text: string) => ({ kind: "file" as const, text });
	const guarded = file('[repo]\ndecisions = "orchestrator"\nreview = "guarded"\n');
	const orchestrator = file('[repo]\ndecisions = "orchestrator"\n');
	// Every way to lose the guard says so, whoever decides on the base.
	const dropped = 'it changes [repo] review from "guarded" to "sized" in quest.toml, which requires a maintainer pick';
	for (const head of [orchestrator, file('[repo]\ndecisions = "orchestrator"\nreview = "sized"\n')])
		expect(repoDecisionsChanged(guarded, head)).toBe(dropped);
	expect(repoDecisionsChanged(orchestrator, guarded)).toContain('[repo] review from "sized" to "guarded"');
	const both = repoDecisionsChanged(guarded, null);
	expect(both).toContain('[repo] decisions from "orchestrator" to "maintainer"');
	expect(both).toContain('[repo] review from "guarded" to "sized"');

	// auto_merge, merge, stable, and conventional_titles each require a pick in every direction.
	expect(repoDecisionsChanged(null, file("[repo]\nauto_merge = false\n"))).toBe(
		"it changes [repo] auto_merge from true to false in quest.toml, which requires a maintainer pick",
	);
	expect(repoDecisionsChanged(file("[repo]\nauto_merge = false\n"), null)).toBe(
		"it changes [repo] auto_merge from false to true in quest.toml, which requires a maintainer pick",
	);
	expect(repoDecisionsChanged(file("[repo]\nauto_merge = false\n"), file("[repo]\nauto_merge = true\n"))).toBe(
		"it changes [repo] auto_merge from false to true in quest.toml, which requires a maintainer pick",
	);
	expect(repoDecisionsChanged(null, file('[repo]\nmerge = "develop"\n'))).toBe(
		'it changes [repo] merge from "main" to "develop" in quest.toml, which requires a maintainer pick',
	);
	expect(repoDecisionsChanged(file('[repo]\nmerge = "develop"\n'), null)).toBe(
		'it changes [repo] merge from "develop" to "main" in quest.toml, which requires a maintainer pick',
	);
	expect(repoDecisionsChanged(null, file('[repo]\nstable = "release"\n'))).toBe(
		'it changes [repo] stable from "stable" to "release" in quest.toml, which requires a maintainer pick',
	);
	expect(repoDecisionsChanged(file('[repo]\nstable = "release"\n'), null)).toBe(
		'it changes [repo] stable from "release" to "stable" in quest.toml, which requires a maintainer pick',
	);
	// conventional_titles has three distinct states: unset (defers to release-plz), true, and false.
	const titleStates = [
		["unset", file("[repo]\n")],
		["true", file("[repo]\nconventional_titles = true\n")],
		["false", file("[repo]\nconventional_titles = false\n")],
	] as const;
	for (const [fromLabel, fromSource] of titleStates) {
		for (const [toLabel, toSource] of titleStates) {
			const changed = repoDecisionsChanged(fromSource, toSource);
			if (fromLabel === toLabel) expect(changed).toBeNull();
			else
				expect(changed).toBe(
					`it changes [repo] conventional_titles from ${fromLabel} to ${toLabel} in quest.toml, which requires a maintainer pick`,
				);
		}
	}

	// Malformed/unreadable values for each protected key fail closed without blaming valid unchanged keys.
	const invalidByKey: readonly [string, string][] = [
		["decisions", '[repo]\ndecisions = "bot"\n'],
		["review", '[repo]\nreview = "strict"\n'],
		["auto_merge", '[repo]\nauto_merge = "false"\n'],
		["merge", '[repo]\nmerge = ""\n'],
		["merge", '[repo]\nmerge = "   "\n'],
		["stable", "[repo]\nstable = 42\n"],
		["conventional_titles", '[repo]\nconventional_titles = "yes"\n'],
	];
	const cleanBase = file("[repo]\n");
	for (const [key, badText] of invalidByKey) {
		for (const [base, head] of [
			[cleanBase, file(badText)],
			[file(badText), cleanBase],
			[file(badText), file(badText)],
		] as const) {
			const reason = repoDecisionsChanged(base, head);
			expect(reason, `${key}: ${badText}`).toContain(`[repo] ${key} (unreadable before or after)`);
			for (const other of PROTECTED_REPO_KEYS) {
				if (other !== key) expect(reason, `${key} should not blame ${other}`).not.toContain(`[repo] ${other}`);
			}
		}
	}

	// Malformed TOML, symlinks, and non-table [repo] (including TOML dates/datetimes) fail closed on either side.
	for (const malformed of [
		file("not = ["),
		file("repo = 1\n"),
		file("[[repo]]\n"),
		file("repo = 2026-01-01\n"),
		file("repo = 2026-01-01T00:00:00Z\n"),
		{ kind: "link" as const },
	]) {
		for (const [base, head] of [
			[guarded, malformed],
			[malformed, guarded],
			[file("[repo]\n"), malformed],
			[malformed, file("[repo]\n")],
		] as const) {
			const reason = repoDecisionsChanged(base, head);
			expect(reason).toContain("[repo] decisions (unreadable before or after) and [repo] review");
			for (const key of PROTECTED_REPO_KEYS) expect(reason).toContain(`[repo] ${key} (unreadable before or after)`);
		}
	}

	// Spelling out defaults changes nothing.
	expect(
		repoDecisionsChanged(
			null,
			file(
				'[repo]\ndecisions = "maintainer"\nreview = "sized"\nauto_merge = true\nmerge = "main"\nstable = "stable"\n',
			),
		),
	).toBeNull();
	expect(repoDecisionsChanged(null, null)).toBeNull();
});

test("routine [repo] keys and non-security manifest edits still need no pick", () => {
	const file = (text: string) => ({ kind: "file" as const, text });
	const base = file(
		[
			"[repo]",
			'decisions = "orchestrator"',
			'review = "guarded"',
			"auto_merge = false",
			'merge = "main"',
			'stable = "stable"',
			"conventional_titles = true",
			"",
		].join("\n"),
	);
	for (const routineEdit of [
		'cache = ["cargo"]',
		'task_cache = "public"',
		'invalidate_all = ["flake.lock"]',
		'shell = ["flake.nix"]',
		"shell_env_cache = false",
		"ci = false",
		'os = ["linux"]',
		'arch = ["aarch64"]',
		'platforms = ["linux/aarch64"]',
		'primary = "linux/aarch64"',
		'include = ["sub/quest.toml"]',
		'toolchain = "mise"',
		"future_non_security_key = 123",
	]) {
		expect(repoDecisionsChanged(base, file(`${base.text}${routineEdit}\n`)), routineEdit).toBeNull();
		expect(repoDecisionsChanged(file(`${base.text}${routineEdit}\n`), base), routineEdit).toBeNull();
	}
	expect(repoDecisionsChanged(base, file(`${base.text}\n[tests.a]\nrun = "true"\n`))).toBeNull();
});

test("reviewGuard guards on the setting or on a manifest that may hide it, and nothing else", () => {
	const guard = (text: string) => reviewGuard(() => ({ kind: "file", text }));
	expect(reviewGuard(() => null)).toBeNull();
	for (const text of ["", "[repo]\n", '[repo]\nreview = "sized"', "[repo]\nkey_of_a_newer_quest = 1"])
		expect(guard(text), text).toBeNull();
	expect(guard('[repo]\nreview = "guarded"')).toBe('the base\'s quest.toml sets [repo] review = "guarded"');
	const malformed = "the base's quest.toml is malformed or sets an unknown [repo] review";
	for (const text of [
		"not = [",
		"repo = 1",
		"[[repo]]",
		"repo = 2026-01-01",
		"repo = 2026-01-01T00:00:00Z",
		'[repo]\nreview = "strict"',
		"[repo]\nreview = true",
	]) {
		expect(guard(text), text).toBe(malformed);
		expect(
			orchestratorDecisions((path) => (path === "quest.toml" ? { kind: "file", text } : null)),
			text,
		).toBe(false);
	}
	expect(reviewGuard(() => ({ kind: "link" }))).toBe(malformed);
});
