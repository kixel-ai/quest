import { expect, test } from "bun:test";
import { main } from "../src/main";

test("quest pr create rejects review history before opening a PR", async () => {
	let stderr = "";
	const code = await main(["pr", "create", "--title", "Bad review", "--body", "## Review\n\nNo findings."], {
		stdout: () => {},
		stderr: (text) => (stderr += text),
	});
	expect(code).toBe(3);
	expect(stderr).toContain("No findings.");
	expect(stderr).toContain("## Validation");
	expect(stderr).toContain("path:line");
});

test("quest pr create refuses malformed governance sections before opening a PR", async () => {
	let stderr = "";
	const code = await main(
		["pr", "create", "--title", "Bad body", "--body", "## Models\n\n- Size: M\n- Implementer: someone\n"],
		{ stdout: () => {}, stderr: (text) => (stderr += text) },
	);
	expect(code).toBe(3);
	expect(stderr).toContain("Implementer");
});
