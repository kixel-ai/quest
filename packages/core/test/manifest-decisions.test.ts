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
