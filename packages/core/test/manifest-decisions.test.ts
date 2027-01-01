import { expect, test } from "bun:test";
import { orchestratorDecisions, repoDecisionsChanged, reviewGuard } from "../src/manifest-decisions";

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

test("repoDecisionsChanged names each [repo] key that changes, and fails closed on one it cannot read", () => {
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
	const unknown = file('[repo]\ndecisions = "orchestrator"\nreview = "strict"\n');
	for (const [base, head] of [
		[guarded, unknown],
		[unknown, guarded],
	] as const) {
		expect(repoDecisionsChanged(base, head)).toContain("[repo] review (unreadable");
		expect(repoDecisionsChanged(base, head)).not.toContain("[repo] decisions");
	}
	for (const head of [file("not = ["), { kind: "link" as const }])
		expect(repoDecisionsChanged(guarded, head)).toContain(
			"[repo] decisions (unreadable before or after) and [repo] review",
		);
	// Routine edits, and spelling out a default, change neither.
	const routine = `${guarded.text}task_cache = "public"\n\n[tests.a]\nrun = "true"\n`;
	expect(repoDecisionsChanged(guarded, file(routine))).toBeNull();
	expect(repoDecisionsChanged(null, file('[repo]\ndecisions = "maintainer"\nreview = "sized"\n'))).toBeNull();
	expect(repoDecisionsChanged(null, null)).toBeNull();
});

test("reviewGuard guards on the setting or on a manifest that may hide it, and nothing else", () => {
	const guard = (text: string) => reviewGuard(() => ({ kind: "file", text }));
	expect(reviewGuard(() => null)).toBeNull();
	for (const text of ["", "[repo]\n", '[repo]\nreview = "sized"', "[repo]\nkey_of_a_newer_quest = 1"])
		expect(guard(text), text).toBeNull();
	expect(guard('[repo]\nreview = "guarded"')).toBe('the base\'s quest.toml sets [repo] review = "guarded"');
	const malformed = "the base's quest.toml is malformed or sets an unknown [repo] review";
	for (const text of ["not = [", "repo = 1", "[[repo]]", '[repo]\nreview = "strict"', "[repo]\nreview = true"])
		expect(guard(text), text).toBe(malformed);
	expect(reviewGuard(() => ({ kind: "link" }))).toBe(malformed);
});
