import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { agentItems, postedEntries } from "../packages/cli/src/posted";
import { tempDir } from "./fixture";

/** A transcript of `records`, a string being a line as written, such as one a crash cut short. */
const file = (...records: (object | string)[]) => {
	const path = join(tempDir(), "t.jsonl");
	writeFileSync(path, `${records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`);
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

/** A Claude Code tool result for call `id` that failed. */
const failure = (id: string, content: string) => ({
	type: "user",
	timestamp: tick(),
	message: {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content, is_error: true }],
	},
});

const body = (...entries: string[]) =>
	`Summary.\n\n## Decisions\n\n${entries.map((e) => `- Agent: ${e}`).join("\n")}\n`;

const claude = (...records: object[]) =>
	postedEntries("claude", "s1", [file(...records)], "acme/proj").map(({ number, entries }) => [number, entries]);

describe("agentItems", () => {
	test("reads each Agent: entry once, joining wrapped lines, whatever the line endings", () => {
		const text =
			"## Decisions\r\n\r\n- Agent: kept the\r\n  old flag\r\n- Maintainer: x\r\n* Agent: two\r\n  - nested\r\n- Agent: two\n";
		expect(agentItems(text)).toEqual(["kept the old flag", "two"]);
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
					new_string: "- Agent: kept the old flag for one more release because downstream pins it",
				}),
				call("Edit", {
					file_path: "/w/.tmp/pr.md",
					old_string: "- Agent: kept the old flag for one more release because downstream pins it",
					new_string:
						"- Agent: kept the old flag for one more release, until their migration lands next week",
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

	test("an entry a Read showed, behind its line numbers, is carried", () => {
		const shown = body("kept the old flag")
			.split("\n")
			.map((line, i) => `${String(i + 1).padStart(6)}→${line}`)
			.join("\n");
		expect(
			claude(
				call("Read", { file_path: "/w/.tmp/pr.md" }, "r"),
				result("r", shown),
				call("Write", {
					file_path: "/w/.tmp/pr.md",
					content: body("kept the old flag", "named it plainly"),
				}),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["named it plainly"]]]);
	});

	test("an entry sharing only the first eight words of one the session was given rewords it", () => {
		expect(
			claude(
				call("Bash", { command: "gh pr view 7 --json body" }, "v"),
				result(
					"v",
					JSON.stringify({ body: body("kept the old flag for one more release because downstream pins it") }),
				),
				call("Bash", {
					command: `gh pr edit 7 --body "${body("kept the old flag for one more release, until their migration lands next week")}"`,
				}),
			),
		).toEqual([]);
	});

	test("a short entry that only starts like one the session was given is new", () => {
		expect(
			claude(
				call("Bash", { command: "gh pr view 7 --json body" }, "v"),
				result("v", JSON.stringify({ body: body("kept tests") })),
				call("Bash", {
					command: `gh pr edit 7 --body "${body("kept tests", "kept tests green by pinning the store's clock")}"`,
				}),
			),
		).toEqual([[7, ["kept tests green by pinning the store's clock"]]]);
	});

	test("a failed post posts nothing, leaving its entries to the next, unless it printed its PR", () => {
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("one") }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }, "f"),
				failure("f", "GraphQL: Could not resolve"),
				call("Bash", { command: "gh pr edit 8 --body-file .tmp/pr.md" }),
				// A later command failing leaves the post it printed.
				call("Bash", { command: `gh pr edit 9 --body "${body("two")}" && false` }, "g"),
				failure("g", "https://github.com/acme/proj/pull/9\n"),
			),
		).toEqual([
			[8, ["one"]],
			[9, ["two"]],
		]);
	});

	test("a draft entry rewritten or removed before any post never counts", () => {
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("first draft", "kept") }),
				call("Edit", { file_path: "/w/.tmp/pr.md", old_string: "- Agent: first draft\n", new_string: "" }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
				call("Write", { file_path: "/w/.tmp/notes.md", content: body("a note") }),
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("kept", "second draft") }),
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("kept", "third draft") }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([
			[7, ["kept"]],
			[7, ["third draft"]],
		]);
	});

	test("a whole write with no entries left removes the draft's", () => {
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("drafted") }),
				call("Write", { file_path: "/w/.tmp/pr.md", content: "Summary only.\n" }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([]);
	});

	test("a draft entry reworded before its first post counts once, as its new wording", () => {
		const post = call("Bash", { command: "gh pr create --title T --body-file .tmp/pr.md" }, "p");
		const opened = result("p", "https://github.com/acme/proj/pull/12\n");
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("kept the old flag") }),
				call("Edit", {
					file_path: "/w/.tmp/pr.md",
					old_string: "- Agent: kept the old flag",
					new_string: "- Agent: kept the old flag for one release",
				}),
				post,
				opened,
			),
		).toEqual([[12, ["kept the old flag for one release"]]]);
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("kept the old flag") }),
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("kept the old flag for one release") }),
				post,
				opened,
			),
		).toEqual([[12, ["kept the old flag for one release"]]]);
	});

	test("an inline post retried after it failed counts for the retry", () => {
		const command = `gh pr edit 7 --body "${body("one")}"`;
		expect(claude(call("Bash", { command }, "f"), failure("f", "HTTP 502"), call("Bash", { command }))).toEqual([
			[7, ["one"]],
		]);
	});

	test("a failed call's writes to a body file stand for a later post", () => {
		expect(
			claude(
				call(
					"Bash",
					{ command: `printf '%s' "${body("checked")}" > .tmp/pr.md && rg -q missing .tmp/pr.md` },
					"f",
				),
				failure("f", ""),
				call(
					"Bash",
					{ command: `printf '%s' "${body("refused")}" >> .tmp/pr.md && gh pr edit 7 -F .tmp/pr.md` },
					"g",
				),
				failure("g", "GraphQL: Could not resolve"),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["checked", "refused"]]]);
	});

	test("a body file counts only the calls that write it, not ones naming it in passing", () => {
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/notes.md", content: `Post .tmp/pr.md later.\n${body("a note")}` }),
				call("Bash", { command: `printf '%s' "${body("a backup")}" > .tmp/pr.md.bak` }),
				call("Bash", { command: `printf '%s' "${body("posted")}" > .tmp/pr.md` }),
				call("Bash", { command: "gh pr edit 7 --body-file .tmp/pr.md" }),
			),
		).toEqual([[7, ["posted"]]]);
	});

	test("a here-document is a command's input, not commands, but may be a post's body", () => {
		const script = ["python3 - <<'EOF'", 'cmd = "cat .tmp/pr.md | gh pr edit 7 -F -"', "EOF"].join("\n");
		expect(
			claude(
				call("Write", { file_path: "/w/.tmp/pr.md", content: body("drafted") }),
				call("Bash", { command: script }),
				call("Bash", { command: `gh pr edit 8 -F - <<'EOF'\n${body("inline")}EOF\ngh pr view 8` }),
			),
		).toEqual([[8, ["inline"]]]);
	});

	test("reads a body from $(cat FILE), stdin redirected or piped from FILE, and a command continued across lines or run by a shell", () => {
		const posts = (command: string) =>
			claude(call("Write", { file_path: "/w/.tmp/pr.md", content: body("one") }), call("Bash", { command }));
		expect(posts(`gh pr edit 7 --body "$(cat .tmp/pr.md)"`)).toEqual([[7, ["one"]]]);
		expect(posts(`gh pr edit 7 --body "$(cat .tmp/pr.md)" --title "$(git log -1 --format=%s)"`)).toEqual([
			[7, ["one"]],
		]);
		expect(posts(`gh pr edit 7 --title "$(git log -1 --format=%s)" --body "$(cat .tmp/pr.md)"`)).toEqual([
			[7, ["one"]],
		]);
		expect(posts(`gh pr edit 7 --body "$(git log -1 --format=%B)"`)).toEqual([]);
		expect(posts(`gh pr edit 7 --body "$(cat .tmp/a.md .tmp/b.md)"`)).toEqual([]);
		expect(posts("gh pr edit 7 -F - < .tmp/pr.md")).toEqual([[7, ["one"]]]);
		expect(posts("cat .tmp/pr.md | gh pr edit 7 -F -")).toEqual([[7, ["one"]]]);
		expect(posts("gh pr -R acme/proj edit 7 \\\n  --body-file .tmp/pr.md")).toEqual([[7, ["one"]]]);
		expect(posts("gh pr -R other/repo edit 7 --body-file .tmp/pr.md")).toEqual([]);
		expect(posts("nix develop --command bash -c 'gh pr edit 7 --body-file .tmp/pr.md'")).toEqual([[7, ["one"]]]);
		expect(posts("url=$(gh pr edit 7 --body-file .tmp/pr.md) && echo $url")).toEqual([[7, ["one"]]]);
		expect(posts("gh api repos/acme/proj/pulls/7/comments -f body=@.tmp/pr.md")).toEqual([]);
	});

	test("the PR a post's output prints names its repository, and a call with no time is no post", () => {
		expect(
			claude(
				call("Bash", { command: `cd ../other && gh pr edit 3 --body "${body("elsewhere")}"` }, "o"),
				result("o", "https://github.com/other/repo/pull/3\n"),
				{ ...call("Bash", { command: `gh pr edit 7 --body "${body("untimed")}"` }), timestamp: undefined },
				call("mcp__t3-code__pull_request_create", { title: "T", body: body("opened") }, "m"),
				result("m", JSON.stringify({ repository: "acme/proj", number: 11 })),
			),
		).toEqual([[11, ["opened"]]]);
	});

	test("reads a Codex shell call's script and skips a command that exited nonzero", () => {
		const item = (payload: object) => ({ timestamp: tick(), type: "response_item", payload });
		const path = file(
			item({
				type: "function_call",
				name: "shell",
				call_id: "a",
				arguments: JSON.stringify({ command: ["bash", "-lc", `gh pr edit 7 --body "${body("one")}"`] }),
			}),
			item({
				type: "function_call",
				name: "exec_command",
				call_id: "b",
				arguments: JSON.stringify({ cmd: `gh pr edit 8 --body "${body("two")}"` }),
			}),
			item({
				type: "function_call_output",
				call_id: "b",
				output: JSON.stringify({ output: "no", metadata: { exit_code: 1 } }),
			}),
			'{"type":"response_item","payload":{"type":"message","content":"- Agent: cut short',
		);
		expect(postedEntries("codex", "x", [path], "acme/proj").map((p) => [p.number, p.entries])).toEqual([
			[7, ["one"]],
		]);
	});

	test("a harness without transcripts has no posts", () => {
		expect(postedEntries("agy", "g1", [], "acme/proj")).toEqual([]);
	});
});
