import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { agentEntries, agentItems, postedEntries } from "../packages/cli/src/posted";
import { tempDir } from "./fixture";

const file = (...records: object[]) => {
	const path = join(tempDir(), "t.jsonl");
	writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
	return path;
};

let clock = Date.parse("2026-11-06T10:00:00Z");
const tick = () => new Date((clock += 60_000)).toISOString();

/** A Claude Code tool call. */
const call = (name: string, input: object, id = `c${clock}`, extra: object = {}) => ({
	type: "assistant",
	timestamp: tick(),
	message: { content: [{ type: "tool_use", id, name, input }] },
	...extra,
});

/** A Claude Code tool result for call `id`. */
const result = (id: string, content: string, extra: object = {}) => ({
	type: "user",
	timestamp: tick(),
	message: {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content }],
	},
	...extra,
});

const body = (...entries: string[]) =>
	`Summary.\n\n## Decisions\n\n${entries.map((e) => `- Agent: ${e}`).join("\n")}\n`;

const claude = (...records: object[]) =>
	postedEntries("claude", "s1", [file(...records)], "acme/proj").map(({ number, entries }) => [number, entries]);

describe("agentItems", () => {
	test("reads each Agent: entry under ## Decisions, joining wrapped lines, whatever the line endings", () => {
		const text =
			"## Decisions\r\n\r\n- Agent: kept the\r\n  old flag\r\n- Maintainer: x\r\n* Agent: two\r\n  - nested\r\n";
		expect(agentEntries(text)).toEqual(["kept the old flag", "two"]);
		expect(agentEntries("- Agent: outside\n")).toEqual([]);
		expect(agentItems("- Agent: outside\n- Agent: outside\n")).toEqual(["outside"]);
	});
});

describe("postedEntries", () => {
	test("an inline body's entries count for the post, and gh pr create names the PR its output opened", () => {
		expect(
			claude(
				call(
					"Bash",
					{
						command: `gh pr create --title T --body "$(cat <<'EOF'\n${body("one", "two")}EOF\n)"`,
					},
					"c",
				),
				result("c", "https://github.com/acme/proj/pull/12\n"),
			),
		).toEqual([[12, ["one", "two"]]]);
	});

	test("an entry the session was given before it wrote it is carried, counting for no post here", () => {
		// `gh pr view --json body` prints the body JSON-escaped.
		const shown = JSON.stringify({ body: body("kept the old flag") });
		expect(
			claude(
				call("Bash", { command: "gh pr view 7 --json body" }, "v"),
				result("v", shown),
				call("Write", {
					file_path: "/w/.tmp/pr.md",
					content: body("kept the old flag", "named it plainly"),
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["named it plainly"]]]);
	});

	test("an entry counts once, for its first post, however often the session posts or rewords it", () => {
		expect(
			claude(
				call("Write", {
					file_path: "/w/.tmp/pr.md",
					content: body("kept the old flag for one release"),
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
				// A later edit rewords it and adds another.
				call("Edit", {
					file_path: "/w/.tmp/pr.md",
					old_string: "- Agent: kept the old flag for one release",
					new_string: "- Agent: kept the old flag for one more release\n- Agent: renamed the test",
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
				// Rewriting all but its opening words still rewords it.
				call("Edit", {
					file_path: "/w/.tmp/pr.md",
					old_string: "- Agent: kept the old flag for one more release",
					new_string:
						"- Agent: kept the old flag for one more release, since downstream pins it until their migration lands",
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([
			[7, ["kept the old flag for one release"]],
			[7, ["renamed the test"]],
		]);
	});

	test("a script that edits the body file counts the entries its string literals add, not the ones it searches for", () => {
		const script = [
			"python3 - <<'EOF'",
			"p='.tmp/pr.md'; s=open(p).read()",
			's=s.replace("- Agent: tests live in", "- Agent: renumbered the migration\\n- Agent: tests live in")',
			"open(p,'w').write(s)",
			"EOF",
		].join("\n");
		expect(
			claude(
				call("Bash", { command: "cat .tmp/pr.md" }, "r"),
				result("r", body("tests live in `ingest.test.ts`, sharing its database")),
				call("Bash", { command: script }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["renumbered the migration"]]]);
	});

	test("only entries written into the posted body count, not a test fixture's", () => {
		expect(
			claude(
				// A file holding a post's command line runs none.
				call("Write", {
					file_path: "/w/test/a.test.ts",
					content: `gh pr edit 7 --body x\n${body("a fixture entry")}`,
				}),
				call("Write", {
					file_path: "/w/.tmp/pr.md",
					content: body("a real entry"),
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["a real entry"]]]);
	});

	test("a post to another repository, or an edit that only reads a body, counts nothing", () => {
		expect(
			claude(
				call("Bash", {
					command: `gh pr edit 3 -R other/repo --body "${body("elsewhere")}"`,
				}),
				call("Bash", {
					command: `gh pr edit https://github.com/other/repo/pull/3 --body "${body("there")}"`,
				}),
				call("Bash", {
					command: `gh api repos/other/repo/pulls/3 -X PATCH -f body="${body("api")}"`,
				}),
				call("mcp__t3-code__pull_request_update", {
					repository: "other/repo",
					number: 3,
					body: body("forge"),
				}),
				call("Bash", {
					command: `echo "${body("no post")}" && gh pr edit 7 --add-label x`,
				}),
			),
		).toEqual([]);
	});

	test("a forge tool's post names its PR by its number argument, not by links in its body", () => {
		expect(
			claude(
				call("mcp__t3-code__pull_request_update", {
					repository: "acme/proj",
					number: 9,
					body: `See https://github.com/acme/proj/pull/4.\n\n${body("one")}`,
				}),
				call("Bash", {
					command: `gh api repos/acme/proj/pulls/5 -X PATCH -f body='${body("two")}'`,
				}),
			),
		).toEqual([
			[9, ["one"]],
			[5, ["two"]],
		]);
	});

	test("a sub-agent reads only its own turns, and a bare edit leaves the PR to its branch", () => {
		const path = file(
			call("Bash", { command: `gh pr edit --body "${body("parent")}"` }, "p", {
				sessionId: "s1",
			}),
			call("Bash", { command: `gh pr edit --body "${body("child")}"` }, "c", {
				sessionId: "s1",
				isSidechain: true,
				agentId: "a1",
			}),
		);
		const read = (id: string) => postedEntries("claude", id, [path], "acme/proj").map((p) => [p.number, p.entries]);
		expect(read("s1")).toEqual([[null, ["parent"]]]);
		expect(read("a1")).toEqual([[null, ["child"]]]);
	});

	test("reads a Codex exec script's patch and post, leaving a fork's copied history to its parent", () => {
		const at = (seconds: number) => new Date(Date.parse("2026-11-06T10:00:00Z") + seconds * 1_000).toISOString();
		const item = (seconds: number, payload: object) => ({
			timestamp: at(seconds),
			type: "response_item",
			payload,
		});
		const patch = [
			"*** Begin Patch",
			"*** Update File: /w/.tmp/pr.md",
			"@@",
			" ## Decisions",
			"-- Agent: copied",
			"+- Agent: patched in",
			"*** End Patch",
		].join("\n");
		const script = `await tools.apply_patch(${JSON.stringify(patch)});\nawait tools.exec_command({cmd:"gh pr edit 7 --body-file .tmp/pr.md"});`;
		const path = file(
			{
				timestamp: at(0),
				type: "session_meta",
				payload: { id: "x1", forked_from_id: "x0" },
			},
			// The parent's post, copied into the fork at its first instant.
			item(0, {
				type: "function_call",
				name: "exec_command",
				call_id: "a",
				arguments: JSON.stringify({
					cmd: `gh pr edit 7 --body "${body("copied")}"`,
				}),
			}),
			item(5, {
				type: "custom_tool_call",
				name: "exec",
				call_id: "b",
				input: script,
			}),
			item(6, {
				type: "custom_tool_call_output",
				call_id: "b",
				output: [{ type: "input_text", text: "ok" }],
			}),
		);
		expect(postedEntries("codex", "x1", [path], "acme/proj").map((p) => [p.number, p.entries])).toEqual([
			[7, ["patched in"]],
		]);
	});

	test("a harness without transcripts has no posts", () => {
		expect(postedEntries("agy", "g1", [], "acme/proj")).toEqual([]);
	});
});
