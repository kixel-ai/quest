import { expect, test } from "bun:test";
import { orchestratorDecisions, repoDecisionsChanged } from "../src/manifest-decisions";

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
