import { expect, test } from "bun:test";
import { parse } from "@kixel-ai/quest-core/doc";
import { check } from "@kixel-ai/quest-core/rules";
import * as fc from "fast-check";
import { fixEdits } from "../src/quest/move";

const sections = ["Waiting", "Scheduled", "Required", "Related"] as const;

test("quest check --fix is idempotent and never adds findings", () => {
	fc.assert(
		fc.property(fc.constantFrom(...sections), (section) => {
			const source = {
				path: "quest/m0/work.md",
				text: `# [S] Work\n\n## Goal\n\nWork.\n\n### ${section}\n\n- condition\n`,
			};
			const before = check([parse(source.path, source.text)], () => true);
			const once = fixEdits("/tmp/quest-fix-model", [source], () => true);
			const afterSources = [{ path: source.path, text: once.get(source.path) ?? source.text }];
			const twice = fixEdits("/tmp/quest-fix-model", afterSources, () => true);
			expect(twice).toEqual(new Map());
			expect(
				check(
					afterSources.map(({ path, text }) => parse(path, text)),
					() => true,
				).length,
			).toBeLessThanOrEqual(before.length);
		}),
		{ seed: 5, numRuns: 100 },
	);
});
