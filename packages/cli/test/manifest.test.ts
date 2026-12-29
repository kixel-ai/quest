import { expect, test } from "bun:test";
import { manifestProblems } from "../src/ci/manifest";

test("every landing check needs a regular workflow file even without a toolchain", () => {
	const checks = ["present", "missing", "link"].map(
		(name) => `[land.landing_checks.${name}]\nworkflow = "${name}.yml"\nartifact = "report"\nfile = "report.json"\n`,
	);
	expect(
		manifestProblems((path) => {
			if (path === "quest.toml") return { kind: "file", text: checks.join("") };
			if (path === ".github/workflows/present.yml") return { kind: "file", text: "" };
			if (path === ".github/workflows/link.yml") return { kind: "link" };
			return null;
		}),
	).toEqual([
		"quest.toml: [land.landing_checks.missing] workflow: expected a regular file at .github/workflows/missing.yml",
		"quest.toml: [land.landing_checks.link] workflow: expected a regular file at .github/workflows/link.yml",
	]);
});
