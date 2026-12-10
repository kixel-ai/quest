// `quest resolve`, the merge driver, and its registration by `quest init`.

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import { check, parse, render } from "../packages/core/src/core";
import { BinaryFile, DRIVER, OLD_DRIVERS, type ResolveOptions, resolveFile } from "../packages/cli/src/resolve";
import { heal, init, uninstall } from "../packages/cli/src/setup";
import { run, tempDir } from "./fixture";

/** Merge three versions with the driver; the merged text and how many conflicts remain. */
function merge(
	base: string,
	ours: string,
	theirs: string,
	options: ResolveOptions = {},
): { text: string; conflicts: number } {
	const dir = tempDir();
	const [o, b, t] = ["ours", "base", "theirs"].map((name) => join(dir, name));
	writeFileSync(o, ours);
	writeFileSync(b, base);
	writeFileSync(t, theirs);
	const conflicts = resolveFile(o, b, t, options);
	return { text: readFileSync(o, "utf8"), conflicts };
}

const quest = (required: string[], plan = "Plan.") =>
	`# [S] Quest\n\n## Goal\n\nGoal.\n\n## Plan\n\n${plan}\n\n## Required\n\n${required.join("\n")}\n`;
const item = (name: string, note = name) => `- [${name}](/quest/m1/${name}.md) - ${note}`;

describe("resolve", () => {
	test("keeps an insert beside entries the other side deleted", () => {
		const base = quest(["a", "b", "c", "d"].map((n) => item(n)));
		// main finished b and c while the branch inserted x next to them.
		const ours = quest(["a", "d"].map((n) => item(n)));
		const theirs = quest(["a", "b", "x", "c", "d"].map((n) => item(n)));
		expect(merge(base, ours, theirs)).toEqual({ text: quest(["a", "x", "d"].map((n) => item(n))), conflicts: 0 });
	});

	test("orders inserts at the same place ours first", () => {
		const base = quest(["a", "b"].map((n) => item(n)));
		const ours = quest(["a", "x", "y", "b"].map((n) => item(n)));
		const theirs = quest(["a", "z", "b"].map((n) => item(n)));
		expect(merge(base, ours, theirs)).toEqual({
			text: quest(["a", "x", "y", "z", "b"].map((n) => item(n))),
			conflicts: 0,
		});
	});

	test("inserts the same entry once and keeps a one-sided edit", () => {
		const base = quest(["a", "b", "c"].map((n) => item(n)));
		const ours = quest([item("a", "edited"), item("x"), item("c")]);
		const theirs = quest([item("a"), item("x"), item("b")]);
		expect(merge(base, ours, theirs)).toEqual({ text: quest([item("a", "edited"), item("x")]), conflicts: 0 });
	});

	test("merges wrapped entries whole", () => {
		const wrapped = (name: string) => `${item(name)}\n  that wraps onto a second line`;
		const base = quest([wrapped("a"), wrapped("b"), item("c")]);
		const ours = quest([wrapped("a"), item("c")]);
		const theirs = quest([wrapped("a"), wrapped("b"), wrapped("x"), item("c")]);
		expect(merge(base, ours, theirs)).toEqual({
			text: quest([wrapped("a"), wrapped("x"), item("c")]),
			conflicts: 0,
		});
	});

	test("resolves CRLF lists", () => {
		const crlf = (text: string) => text.replaceAll("\n", "\r\n");
		const base = crlf(quest(["a", "b", "c"].map((n) => item(n))));
		const ours = crlf(quest(["a", "c"].map((n) => item(n))));
		const theirs = crlf(quest(["a", "b", "x", "c"].map((n) => item(n))));
		expect(merge(base, ours, theirs)).toEqual({
			text: crlf(quest(["a", "x", "c"].map((n) => item(n)))),
			conflicts: 0,
		});
	});

	for (const [name, ours, theirs] of [
		["an entry both sides changed", [item("a", "ours"), item("b")], [item("a", "theirs"), item("c")]],
		["an entry one side changed and the other removed", [item("a", "edited"), item("b")], [item("c")]],
		["an entry without a link", ["- plain text", item("b")], [item("a"), item("c")]],
	] as const) {
		test(`keeps markers for ${name}`, () => {
			const base = quest([item("a"), item("b")]);
			const { text, conflicts } = merge(base, quest([...ours]), quest([...theirs]));
			expect(conflicts).toBe(1);
			expect(text).toContain("<<<<<<< ours\n");
			expect(text).toContain(">>>>>>> theirs\n");
		});
	}

	test("keeps markers for an entry whose reference definition one side changed", () => {
		// The definition merges cleanly, so the conflict alone cannot tell that theirs re-targeted a.
		const doc = (required: string[], target: string) =>
			`${quest(required)}\n## Related\n\n${item("r")}\n\n[a]: ${target}\n`;
		const base = doc(["- [a][a] - a", item("b")], "/quest/m1/a.md");
		const ours = doc([item("b")], "/quest/m1/a.md");
		const theirs = doc(["- [a][a] - a", item("x"), item("b")], "/quest/m1/replacement.md");
		const { text, conflicts } = merge(base, ours, theirs);
		expect(conflicts).toBe(1);
		expect(text).toContain("[a]: /quest/m1/replacement.md\n");
	});

	test("keeps a conflict whose sides reorder the entries they share", () => {
		const lines = (names: string[]) => names.map((n) => item(n));
		const [base, ours, theirs] = [
			["a", "b", "c"],
			["a", "b"],
			["c", "b", "a"],
		].map((n) => quest(lines(n)));
		expect(merge(base, ours, theirs).conflicts).toBe(1);
		// Git's line merge keeps a move it can apply, leaving only the inserts to conflict.
		expect(merge(quest(lines(["a", "b"])), quest(lines(["b", "a"])), quest(lines(["a", "b", "c"])))).toEqual({
			text: quest(lines(["b", "a", "c"])),
			conflicts: 0,
		});
	});

	test("renders a conflict's base only in diff3 style", () => {
		const start = { ours: 1, base: 1, theirs: 1 };
		const chunks = [["a"], { ours: ["b"], base: ["c"], theirs: ["d"], crlf: false, start }, ["e", ""]];
		expect(render(chunks, 7, true)).toBe("a\n<<<<<<< ours\nb\n||||||| base\nc\n=======\nd\n>>>>>>> theirs\ne\n");
		expect(render(chunks, 7, false)).toBe("a\n<<<<<<< ours\nb\n=======\nd\n>>>>>>> theirs\ne\n");
	});

	test("reports a binary file as a conflict, keeping ours", () => {
		for (const [base, ours, theirs] of [
			["a\0\n", "a\n", "b\n"],
			["a\n", "a\0b\n", "c\n"],
			["a\n", "b\n", "c\0\n"],
		]) {
			const dir = tempDir();
			const [o, b, t] = ["ours", "base", "theirs"].map((name) => join(dir, name));
			writeFileSync(o, ours!);
			writeFileSync(b, base!);
			writeFileSync(t, theirs!);
			expect(() => resolveFile(o, b, t)).toThrow(BinaryFile);
			const result = run("--root", dir, "resolve", o, b, t);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("cannot merge binary file");
			expect(readFileSync(o, "utf8")).toBe(ours!);
		}
	});

	test("refuses a non-UTF-8 file, for the driver to hand to git", () => {
		const dir = tempDir();
		const [o, b, t] = ["ours", "base", "theirs"].map((name) => join(dir, name));
		writeFileSync(o, Buffer.from([0x61, 0xff, 0x0a]));
		writeFileSync(b, "a\n");
		writeFileSync(t, "a\n");
		expect(() => resolveFile(o, b, t)).toThrow("not UTF-8");
		expect(readFileSync(o)).toEqual(Buffer.from([0x61, 0xff, 0x0a]));
		// Exit 1 would tell the driver conflicts remain; only a higher status falls back to git.
		const result = run("--root", dir, "resolve", o, b, t);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("not UTF-8");
	});

	test("preserves requested labels and marker length while resolving list conflicts", () => {
		const base = quest(
			["a", "b", "c"].map((n) => item(n)),
			"Base plan.",
		);
		const ours = quest(
			["a", "c"].map((n) => item(n)),
			"Our plan.",
		);
		const theirs = quest(
			["a", "b", "x", "c"].map((n) => item(n)),
			"Their plan.",
		);
		const result = merge(base, ours, theirs, {
			markerSize: 11,
			oursLabel: "HEAD",
			baseLabel: "ancestor",
			theirsLabel: "topic's-head",
		});
		expect(result.conflicts).toBe(1);
		expect(result.text).toContain("<<<<<<<<<<< HEAD\n");
		expect(result.text).toContain(">>>>>>>>>>> topic's-head\n");
		expect(result.text).toContain(["a", "x", "c"].map((n) => item(n)).join("\n"));
	});

	test("shows a conflict's base exactly when asked for diff3 style", () => {
		const shown = merge("base\n", "ours\n", "theirs\n", { diff3: true });
		expect(shown).toEqual({
			text: "<<<<<<< ours\nours\n||||||| base\nbase\n=======\ntheirs\n>>>>>>> theirs\n",
			conflicts: 1,
		});
		expect(merge("base\n", "ours\n", "theirs\n", { diff3: false }).text).not.toContain("|||||||");
	});

	test("rejects multiline labels before a conflict could be mistaken for clean text", () => {
		expect(() => merge("base\n", "ours\n", "theirs\n", { oursLabel: "one\ntwo" })).toThrow("single lines");
	});

	test("resolves the list and keeps markers for prose", () => {
		const base = quest(["a", "b", "c"].map((n) => item(n)));
		const ours = quest(
			["a", "c"].map((n) => item(n)),
			"Our plan.",
		);
		const theirs = quest(
			["a", "b", "x", "c"].map((n) => item(n)),
			"Their plan.",
		);
		const { text, conflicts } = merge(base, ours, theirs);
		expect(conflicts).toBe(1);
		expect(text).toContain("<<<<<<< ours\nOur plan.\n=======\nTheir plan.\n>>>>>>> theirs\n");
		expect(text).toContain(["a", "x", "c"].map((n) => item(n)).join("\n"));
	});

	test("keeps markers for a conflict that spans a heading", () => {
		const base = `# [S] Quest\n\n## Goal\n\nGoal.\n\n## Required\n\n${item("a")}\n`;
		const ours = `# [S] Quest\n\n## Goal\n\nGoal.\n`;
		const theirs = `# [S] Quest\n\n## Goal\n\nGoal.\n\n## Required\n\n${item("a")}\n${item("x")}\n`;
		expect(merge(base, ours, theirs).conflicts).toBe(1);
	});

	test("lists outside link sections are prose", () => {
		const doc = (lines: string[]) => `# [S] Quest\n\n## Goal\n\nGoal.\n\n## Plan\n\n${lines.join("\n")}\n`;
		const base = doc([item("a"), item("b")]);
		expect(merge(base, doc([item("b")]), doc([item("a"), item("x"), item("b")])).conflicts).toBe(1);
	});

	test("content that looks like markers stays content", () => {
		const base = quest(
			["a", "b"].map((n) => item(n)),
			"Title\n=======",
		);
		const ours = quest([item("b")], "Title\n=======");
		const theirs = quest(
			["a", "x", "b"].map((n) => item(n)),
			"Title\n=======",
		);
		expect(merge(base, ours, theirs)).toEqual({
			text: quest(
				["x", "b"].map((n) => item(n)),
				"Title\n=======",
			),
			conflicts: 0,
		});
	});

	describe("a Required list both sides emptied", () => {
		const plan = "# [S] Quest\n\n## Goal\n\nGoal.\n\n## Plan\n\nPlan.\n";
		const related = `\n## Related\n\n${item("r")}\n`;
		const empty = (text: string) =>
			check([parse("quest/README.md", text)], () => true).filter((f) => f.message.includes("is empty"));

		for (const [name, tail] of [
			["at the end", ""],
			["before another section", related],
		] as const) {
			test(`loses its heading ${name}`, () => {
				const base = `${quest([item("a"), item("b")])}${tail}`;
				// Each side finished one of the last two blockers.
				const { text, conflicts } = merge(base, `${quest([item("b")])}${tail}`, `${quest([item("a")])}${tail}`);
				expect({ text, conflicts }).toEqual({ text: `${plan}${tail}`, conflicts: 0 });
				expect(empty(text)).toEqual([]);
			});
		}

		test("loses its heading beside a conflict left in prose", () => {
			const { text, conflicts } = merge(
				quest([item("a"), item("b")], "Base plan."),
				quest([item("b")], "Our plan."),
				quest([item("a")], "Their plan."),
			);
			expect(conflicts).toBe(1);
			expect(text).toContain("<<<<<<< ours\nOur plan.\n=======\nTheir plan.\n>>>>>>> theirs\n");
			expect(text).not.toContain("## Required");
		});

		test("keeps a Related heading for quest check to report", () => {
			const doc = (names: string[]) => `${plan}\n## Related\n\n${names.map((n) => item(n)).join("\n")}\n`;
			const { text, conflicts } = merge(doc(["a", "b"]), doc(["b"]), doc(["a"]));
			expect({ text, conflicts }).toEqual({ text: `${plan}\n## Related\n\n`, conflicts: 0 });
			expect(empty(text)).toHaveLength(1);
		});
	});
});

const bin = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../bunfig.toml", import.meta.url));

function git(dir: string, ...args: string[]): string {
	return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository whose quest file has diverged on `main` and `branch`. */
function diverged(prose = false): string {
	const dir = tempDir();
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Quest test");
	git(dir, "config", "user.email", "test@example.invalid");
	const write = (text: string) => {
		mkdirSync(join(dir, "quest"), { recursive: true });
		writeFileSync(join(dir, "quest/README.md"), text);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "edit");
	};
	write(
		quest(
			["a", "b", "c"].map((n) => item(n)),
			prose ? "Base plan." : "Plan.",
		),
	);
	git(dir, "switch", "-q", "-c", "branch");
	write(
		quest(
			(prose ? ["a", "b", "c"] : ["a", "b", "x", "c"]).map((n) => item(n)),
			prose ? "Our plan." : "Plan.",
		),
	);
	git(dir, "switch", "-q", "main");
	write(
		quest(
			(prose ? ["a", "b", "c"] : ["a", "c"]).map((n) => item(n)),
			prose ? "Their plan." : "Plan.",
		),
	);
	git(dir, "switch", "-q", "branch");
	return dir;
}

/** Merge `main` into the branch with `path` as PATH. */
function mergeMain(dir: string, path: string, branch = "main") {
	return spawnSync("git", ["-C", dir, "merge", "-q", "--no-edit", branch], {
		encoding: "utf8",
		env: { ...process.env, PATH: path },
	});
}

describe.skipIf(process.platform === "win32")("the merge driver", () => {
	test("init registers it, and a local merge resolves link lists", () => {
		const dir = diverged();
		init(dir);
		expect(readFileSync(join(dir, ".gitattributes"), "utf8")).toBe("quest/**/*.md merge=quest\n");
		expect(git(dir, "config", "--get", "merge.quest.driver")).toContain("quest resolve %A %O %B");
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "init");

		const tools = tempDir();
		writeFileSync(join(tools, "quest"), `#!/bin/sh\nexec bun --config='${bunfig}' '${bin}' "$@"\n`);
		chmodSync(join(tools, "quest"), 0o755);
		const merged = mergeMain(dir, `${tools}:${process.env.PATH}`);
		expect(merged.status, merged.stderr).toBe(0);
		expect(readFileSync(join(dir, "quest/README.md"), "utf8")).toBe(quest(["a", "x", "c"].map((n) => item(n))));
	});

	test("a binary file under an older quest/** line conflicts instead of aborting the merge", () => {
		const dir = tempDir();
		git(dir, "init", "-q", "-b", "main");
		git(dir, "config", "user.name", "Quest test");
		git(dir, "config", "user.email", "test@example.invalid");
		git(dir, "config", "merge.quest.driver", DRIVER);
		const image = (byte: number) => Buffer.from([0x52, 0x49, 0x46, 0x46, 0, byte]);
		const commit = (required: string[], byte: number) => {
			writeFileSync(join(dir, "quest/README.md"), quest(required.map((n) => item(n))));
			writeFileSync(join(dir, "quest/mockup.webp"), image(byte));
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "edit");
		};
		mkdirSync(join(dir, "quest"));
		writeFileSync(join(dir, ".gitattributes"), "quest/** merge=quest\n");
		commit(["a", "b", "c"], 1);
		git(dir, "switch", "-q", "-c", "branch");
		commit(["a", "b", "x", "c"], 3);
		git(dir, "switch", "-q", "main");
		commit(["a", "c"], 2);
		git(dir, "switch", "-q", "branch");
		const tools = tempDir();
		writeFileSync(join(tools, "quest"), `#!/bin/sh\nexec bun --config='${bunfig}' '${bin}' "$@"\n`);
		chmodSync(join(tools, "quest"), 0o755);

		const merged = mergeMain(dir, `${tools}:${process.env.PATH}`);
		expect(merged.status, merged.stderr).toBe(1);
		expect(merged.stderr).toContain("cannot merge binary file");
		// A plain conflict: both stages kept, ours in the work tree, and the Markdown beside it still resolved.
		expect(
			git(dir, "ls-files", "-u")
				.split("\n")
				.map((line) => line.split("\t")[1]),
		).toEqual(["quest/mockup.webp", "quest/mockup.webp", "quest/mockup.webp"]);
		expect(readFileSync(join(dir, "quest/mockup.webp"))).toEqual(image(3));
		expect(readFileSync(join(dir, "quest/README.md"), "utf8")).toBe(quest(["a", "x", "c"].map((n) => item(n))));
		expect(git(dir, "ls-files", "-u", "quest/README.md")).toBe("");
	});

	test("init moves merge=quest off an older quest/** line, keeping its other attributes on every file", () => {
		const dir = diverged();
		writeFileSync(join(dir, ".gitattributes"), "* text=auto\r\n/quest/**  -text merge=quest\r\n# end\r\n");
		init(dir);
		expect(readFileSync(join(dir, ".gitattributes"), "utf8")).toBe(
			"* text=auto\r\n/quest/** -text\r\nquest/**/*.md merge=quest\r\n# end\r\n",
		);
		uninstall(dir);
		expect(readFileSync(join(dir, ".gitattributes"), "utf8")).toBe("* text=auto\r\n/quest/** -text\r\n# end\r\n");
	});

	test("leaves git's pipe blocking for a lagging reader of a remerge", () => {
		const dir = diverged();
		init(dir);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "init");
		const tools = tempDir();
		writeFileSync(
			join(tools, "quest"),
			`#!/bin/sh\nexec '${process.execPath}' --config='${bunfig}' '${bin}' "$@"\n`,
		);
		chmodSync(join(tools, "quest"), 0o755);
		const path = `${tools}:${process.env.PATH}`;
		expect(mergeMain(dir, path).status).toBe(0);
		// A resolution the remerge lacks, so git writes far more than a pipe holds after re-running the driver.
		writeFileSync(
			join(dir, "big"),
			"x"
				.repeat(79)
				.concat("\n")
				.repeat(1 << 14),
		);
		git(dir, "add", "big");
		git(dir, "commit", "-q", "--amend", "--no-edit");
		// Bun marks the descriptors it inherits non-blocking, so a shared pipe would fail git's next write with EAGAIN.
		const log = spawnSync("sh", ["-c", "git log -p --remerge-diff -1 | { sleep 1; wc -c; }"], {
			cwd: dir,
			encoding: "utf8",
			env: { ...process.env, PATH: path },
		});
		expect(log.stderr).toBe("");
		expect(Number(log.stdout.trim())).toBeGreaterThan(1 << 20);
	});

	test("falls back to git's conflict markers without quest on PATH", () => {
		const dir = diverged();
		init(dir);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "init");
		const tools = tempDir();
		for (const tool of ["git", "sh"]) {
			const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
			writeFileSync(join(tools, tool), `#!/bin/sh\nexec '${found}' "$@"\n`);
			chmodSync(join(tools, tool), 0o755);
		}
		const merged = mergeMain(dir, tools);
		expect(merged.status).toBe(1);
		expect(readFileSync(join(dir, "quest/README.md"), "utf8")).toContain("<<<<<<< HEAD\n");
		expect(merged.stderr).toContain(
			"quest: no quest resolve on PATH, so link lists in quest/README.md were not auto-resolved\n",
		);
	});

	for (const mode of ["quest", "missing", "older"] as const) {
		test(`matches native diff3 labels and custom marker size with ${mode} quest`, () => {
			const dir = diverged(true);
			init(dir);
			writeFileSync(join(dir, ".gitattributes"), "quest/** merge=quest conflict-marker-size=13\n");
			git(dir, "config", "merge.conflictStyle", "diff3");
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "init");
			git(dir, "branch", "-m", "main", "their'branch");
			// Capture git's built-in output for exactly these commits, then replay with our driver.
			const attributes = join(dir, ".git/info/attributes");
			writeFileSync(attributes, "quest/** merge=text\n");
			expect(mergeMain(dir, process.env.PATH!, "their'branch").status).toBe(1);
			const expected = readFileSync(join(dir, "quest/README.md"), "utf8");
			git(dir, "merge", "--abort");
			writeFileSync(attributes, "");
			const tools = tempDir();
			for (const tool of ["git", "sh"]) {
				const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
				writeFileSync(join(tools, tool), `#!/bin/sh\nexec '${found}' "$@"\n`);
				chmodSync(join(tools, tool), 0o755);
			}
			if (mode !== "missing") {
				writeFileSync(
					join(tools, "quest"),
					mode === "older"
						? '#!/bin/sh\nif [ "$1" = help ]; then exit 0; fi\necho resolver-out; echo resolver-err >&2; exit 2\n'
						: `#!/bin/sh\nexec '${process.execPath}' --config='${bunfig}' '${bin}' "$@"\n`,
				);
				chmodSync(join(tools, "quest"), 0o755);
			}
			const result = mergeMain(dir, mode === "quest" ? `${tools}:${process.env.PATH}` : tools, "their'branch");
			expect(result.status, result.stderr).toBe(1);
			expect(readFileSync(join(dir, "quest/README.md"), "utf8")).toBe(expected);
			const reason = { quest: null, missing: "no quest resolve on PATH", older: "quest resolve failed" }[mode];
			const warning = "so link lists in quest/README.md were not auto-resolved";
			if (reason === null) expect(result.stderr).not.toContain(warning);
			else expect(result.stderr).toContain(`quest: ${reason}, ${warning}\n`);
			// The driver relays the resolver's diagnostics but never its stdout.
			if (mode === "older") expect(result.stderr).toContain("resolver-err\n");
			expect(result.stdout).not.toContain("resolver-out");
		});
	}

	test("any command registers a driver .gitattributes names, and uninstall removes only Quest's", () => {
		const dir = diverged();
		writeFileSync(join(dir, ".gitattributes"), "* text=auto\nquest/** merge=quest\n");
		heal(dir);
		expect(git(dir, "config", "--get", "merge.quest.driver")).toContain("quest resolve");
		uninstall(dir);
		expect(readFileSync(join(dir, ".gitattributes"), "utf8")).toBe("* text=auto\n");
		expect(spawnSync("git", ["-C", dir, "config", "--get-regexp", "^merge\\.quest\\."]).status).toBe(1);
	});

	test("uninstall keeps a custom merge driver and the section's other settings", () => {
		const dir = diverged();
		writeFileSync(join(dir, ".gitattributes"), "quest/** merge=quest\n");
		git(dir, "config", "merge.quest.driver", "custom %A %O %B");
		git(dir, "config", "merge.quest.name", "my driver");
		heal(dir);
		expect(git(dir, "config", "--get", "merge.quest.driver")).toBe("custom %A %O %B");
		uninstall(dir);
		expect(git(dir, "config", "--get", "merge.quest.driver")).toBe("custom %A %O %B");
		expect(git(dir, "config", "--get", "merge.quest.name")).toBe("my driver");

		// Quest's own driver goes, but a setting beside it keeps the section.
		git(dir, "config", "merge.quest.driver", DRIVER);
		uninstall(dir);
		expect(spawnSync("git", ["-C", dir, "config", "--get", "merge.quest.driver"]).status).toBe(1);
		expect(git(dir, "config", "--get", "merge.quest.name")).toBe("my driver");
	});

	test("any command upgrades a driver an older quest registered, but not a custom one", () => {
		const dir = diverged();
		writeFileSync(join(dir, ".gitattributes"), "quest/** merge=quest\n");
		expect(OLD_DRIVERS).not.toContain(DRIVER);
		for (const old of OLD_DRIVERS) {
			git(dir, "config", "merge.quest.driver", old);
			heal(dir);
			expect(git(dir, "config", "--get", "merge.quest.driver")).toBe(DRIVER);
		}
		// A copy of an old driver in another scope is shadowed, not edited.
		const global = join(tempDir(), "gitconfig");
		writeFileSync(global, `[merge "quest"]\n\tdriver = ${JSON.stringify(OLD_DRIVERS[0])}\n`);
		git(dir, "config", "--local", "--unset", "merge.quest.driver");
		const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
		const read = (scope: string) =>
			execFileSync("git", ["-C", dir, "config", scope, "--get", "merge.quest.driver"], {
				encoding: "utf8",
				env,
			}).trim();
		expect(read("--global")).toBe(OLD_DRIVERS[0]);
		const saved = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = global;
		try {
			heal(dir);
		} finally {
			if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = saved;
		}
		expect(read("--local")).toBe(DRIVER);
		expect(read("--global")).toBe(OLD_DRIVERS[0]);

		git(dir, "config", "merge.quest.driver", `${OLD_DRIVERS[0]} # mine`);
		heal(dir);
		expect(git(dir, "config", "--get", "merge.quest.driver")).toBe(`${OLD_DRIVERS[0]} # mine`);
	});

	test("nothing registers without attributes or outside a work tree", () => {
		const dir = diverged();
		heal(dir);
		expect(spawnSync("git", ["-C", dir, "config", "--get", "merge.quest.driver"]).status).toBe(1);

		const plain = tempDir();
		writeFileSync(join(plain, ".gitattributes"), "quest/** merge=quest\n");
		heal(plain);
		init(plain);
		expect(readFileSync(join(plain, ".gitattributes"), "utf8")).toBe("quest/**/*.md merge=quest\n");
	});
});

describe("a prose line whose links changed", () => {
	const doc = (plan: string) => quest([item("a")], plan);
	const pr = (n: number) => `[#${n}](https://github.com/kixel-ai/quest/pull/${n})`;
	const link = (name: string) => `[${name}](/quest/m2/${name}.md)`;
	const line = (a: string, b: string) => `Decided: split into ${a} and ${b}, both [S].`;

	test("takes each link from the side that rewrote it", () => {
		const { text, conflicts } = merge(
			doc(line(link("a"), link("b"))),
			doc(line(pr(1), link("b"))),
			doc(line(link("a"), pr(2))),
		);
		expect({ text, conflicts }).toEqual({ text: doc(line(pr(1), pr(2))), conflicts: 0 });
	});

	for (const [name, ours, theirs] of [
		["text one side reworded", `${line(pr(1), link("b"))} Done.`, line(link("a"), pr(2))],
		["a link both sides rewrote differently", line(pr(1), link("b")), line(pr(3), pr(2))],
		["a link one side turned into text", line("a", link("b")), line(link("a"), pr(2))],
	] as const) {
		test(`keeps markers for ${name}`, () => {
			expect(merge(doc(line(link("a"), link("b"))), doc(ours), doc(theirs)).conflicts).toBe(1);
		});
	}

	test("takes links from a bullet in a prose section", () => {
		const { text, conflicts } = merge(
			doc(`- ${line(link("a"), link("b"))}`),
			doc(`- ${line(pr(1), link("b"))}`),
			doc(`- ${line(link("a"), pr(2))}`),
		);
		expect({ text, conflicts }).toEqual({ text: doc(`- ${line(pr(1), pr(2))}`), conflicts: 0 });
	});

	test("takes links around an unchanged code example", () => {
		const code = (a: string, b: string) => `${line(a, b)} Write \`[x](/quest/x.md)\` for a link.`;
		const { text, conflicts } = merge(
			doc(code(link("a"), link("b"))),
			doc(code(pr(1), link("b"))),
			doc(code(link("a"), pr(2))),
		);
		expect({ text, conflicts }).toEqual({ text: doc(code(pr(1), pr(2))), conflicts: 0 });
	});

	for (const [name, wrap] of [
		// The entry's notes may hold only for its old quest, whatever its section.
		["a list entry's opening link", (a: string, b: string) => quest([`- ${a} - split from ${b}`])],
		["an opening link in a prose section", (a: string, b: string) => doc(`- ${a} - split from ${b}`)],
		["a link in a code span", (a: string, b: string) => doc(line(`\`${a}\``, b))],
		["a heading", (a: string, b: string) => doc(`### ${line(a, b)}`)],
		["a Setext heading's second line", (a: string, b: string) => doc(`Split\n${line(a, b)}\n=====`)],
		// Both sides rewrote the entry, so the list merge refused it.
		["a link-list entry's later links", (a: string, b: string) => quest([`- [x](/quest/m1/x.md) - ${line(a, b)}`])],
	] as const) {
		test(`keeps markers for ${name}`, () => {
			const result = merge(wrap(link("a"), link("b")), wrap(pr(1), link("b")), wrap(link("a"), pr(2)));
			expect(result.conflicts).toBe(1);
		});
	}

	test("takes links from a bullet in a list section other than Required, Related, or Closes", () => {
		const waiting = (bullet: string) => `${doc("Plan.")}\n## Waiting\n\n- Maintainer: ${bullet}\n`;
		const { text, conflicts } = merge(
			waiting(line(link("a"), link("b"))),
			waiting(line(pr(1), link("b"))),
			waiting(line(link("a"), pr(2))),
		);
		expect({ text, conflicts }).toEqual({ text: waiting(line(pr(1), pr(2))), conflicts: 0 });
	});

	test("keeps markers for a Related entry whose heading one side renamed", () => {
		// The rename merges cleanly, so only the original files show the entry was in Related.
		const related = (heading: string, a: string, b: string) =>
			`${doc("Plan.")}\n## ${heading}\n\n- [x](/quest/m1/x.md) - ${line(a, b)}\n`;
		const result = merge(
			related("Related", link("a"), link("b")),
			related("Notes", pr(1), link("b")),
			related("Related", link("a"), pr(2)),
		);
		expect(result.conflicts).toBe(1);
	});

	test("keeps markers for autolinks, which are text", () => {
		const auto = (n: string) => `<https://github.com/kixel-ai/quest/pull/${n}>`;
		const result = merge(
			doc(line(auto("a"), auto("b"))),
			doc(line(auto("1"), auto("b"))),
			doc(line(auto("a"), auto("2"))),
		);
		expect(result.conflicts).toBe(1);
	});

	/** A deterministic generator, so a failure reproduces from its seed. */
	function random(seed: number): (n: number) => number {
		let state = seed >>> 0 || 1;
		return (n) => {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			return (state >>> 0) % n;
		};
	}

	const LABELS = ["a", "[S] Quest title", "#10", "`code`"];
	const TARGETS = ["/quest/m2/a.md", "https://github.com/o/r/pull/10", "/quest/m2/b/README.md", "#goal"];
	const TEXT = [" and ", ", then ", " (see ", "). ", " – ", " [S] ", "\n"];

	/** A random line of `count` links between text, with the text and links apart. */
	function paragraph(next: (n: number) => number, count: number, wrap: boolean) {
		const pick = (from: string[]) => from[next(from.length)]!;
		const text = Array.from({ length: count + 1 }, () => {
			const words = pick(TEXT);
			return wrap ? words : words.replaceAll("\n", " ");
		});
		const links = Array.from({ length: count }, () => `[${pick(LABELS)}](${pick(TARGETS)})`);
		return { text, links };
	}
	const join = (text: string[], links: string[]) =>
		text.flatMap((t, i) => (i < links.length ? [t, links[i]] : [t])).join("");

	/** A link rewritten as `n`: its label, its target, or both, as a completion PR does. */
	function rewrite(next: (n: number) => number, old: string, n: number): string {
		const [, label, target] = /^\[([\s\S]*)\]\((.*)\)$/.exec(old)!;
		const mode = next(3);
		return `[${mode === 1 ? label : `#${n}`}](${mode === 2 ? target : `https://github.com/o/r/pull/${n}`})`;
	}

	test("merges random rewrites of different links as applying both", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			const count = 2 + next(4);
			const { text, links } = paragraph(next, count, next(2) === 0);
			// Each link is left alone or rewritten by exactly one side, and each side rewrites at least one.
			const owner = links.map((_, i) => (i < 2 ? i : next(3)));
			const ours = links.map((l, i) => (owner[i] === 0 ? rewrite(next, l, 100 + i) : l));
			const theirs = links.map((l, i) => (owner[i] === 1 ? rewrite(next, l, 200 + i) : l));
			const both = links.map((l, i) => (owner[i] === 0 ? ours[i]! : owner[i] === 1 ? theirs[i]! : l));
			const result = merge(doc(join(text, links)), doc(join(text, ours)), doc(join(text, theirs)));
			expect(result, `seed ${seed}`).toEqual({ text: doc(join(text, both)), conflicts: 0 });
		}
	});

	test("keeps markers for random text edits or a link both sides rewrote", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			const count = 1 + next(4);
			// One line, so git's line merge cannot separate the edits.
			const { text, links } = paragraph(next, count, false);
			const ours = links.map((l, i) => (i === 0 ? rewrite(next, l, 100) : l));
			const theirs = [...links];
			let theirText = text;
			if (next(2) === 0) {
				theirs[0] = rewrite(next, links[0]!, 200);
			} else {
				const at = next(text.length);
				theirText = text.map((t, i) => (i === at ? `${t}edited ` : t));
			}
			// The style given, so each conflict asks git nothing.
			const result = merge(doc(join(text, links)), doc(join(text, ours)), doc(join(theirText, theirs)), {
				diff3: false,
			});
			expect(result.conflicts, `seed ${seed}: ${result.text}`).toBe(1);
		}
	});
});
