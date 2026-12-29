import { expect, test } from "bun:test";
import { parse } from "../src/doc";
import { issueOwners, issueUrl } from "../src/issues";

test("issue ownership and validation share normalized GitHub issue identities", () => {
	const url = "https://github.com/Example/Project/issues/0007/?q=abc#comment";
	expect(issueUrl(url)).toBe("example/project#7");
	const doc = parse("quest/m0/work.md", `## Closes\n\n- [issue](${url})\n`);
	expect(issueOwners(doc)).toEqual([{ issue: "example/project#7", line: 3 }]);
});

test.each([
	"https://github.com/o/r/issues/0",
	"https://github.com/o/r/pull/1",
	"https://example.com/o/r/issues/1",
	"#1",
])("rejects a non-issue target %s", (target) => expect(issueUrl(target)).toBeNull());
