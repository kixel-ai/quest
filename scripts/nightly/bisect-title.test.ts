import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { titleRefused } from "@kixel-ai/quest-core/pr-policy";

test("the bisect workflow files its revert under a title a base requiring conventional ones takes", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/bisect.yml", import.meta.url), "utf8");
	const titles = [...workflow.matchAll(/--title "([^"]+)"/g)].map(([, title]) => title!);
	expect(titles).toHaveLength(1);
	const title = titles[0]!.replace(/\$\{CULPRIT:0:12\}/, "a".repeat(12)).replace("$SUITE", "unit:packages/core");
	expect(title).not.toContain("$");
	expect(titleRefused({ title, titlePolicy: "release-plz.toml" })).toBeNull();
});
