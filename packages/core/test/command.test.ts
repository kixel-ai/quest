import { expect, test } from "bun:test";
import { type ScriptSyntax, simpleCommands } from "../src/command";

/** Each command of `script`, with the kinds of the blocks it is in. */
const nested = (script: string, syntax: ScriptSyntax = "posix") =>
	simpleCommands(script, syntax).map(({ argv, blocks }) => [
		argv.join(" ").replaceAll("\0", "?"),
		blocks.map(({ kind }) => kind).join(" "),
	]);

test("simpleCommands tells where each command starts in the script", () => {
	expect(simpleCommands("for i in 1; do sleep 2; done").map(({ start }) => start)).toEqual([0, 12, 24]);
	expect(simpleCommands("echo $( $(echo sub) )").map(({ start }) => start)).toEqual([10, 8, 0]);
});

test("a subshell opening like arithmetic keeps quoted parentheses and parameters literal", () => {
	const parameters = new Set<string>();
	const script = `echo $((echo '))$literal'); git status "$name")`;
	expect(simpleCommands(script, "posix", parameters).map(({ argv }) => argv)).toEqual([
		["echo", "))$literal"],
		["git", "status", "$name"],
		["echo", "\0"],
	]);
	expect([...parameters]).toEqual(["name"]);
});

test("esac ends pattern mode before a pipe or closing parenthesis", () => {
	const body = "case x in x) :;; esac";
	const call = "git rebase main";
	for (const [prefix, suffix, depth] of [
		[`${body}|`, "|cat", 0],
		[`(${body}); `, "", 0],
		[`echo $(${body}|`, "|cat)", 1],
		[`echo "$(${body})"; `, "", 0],
	] as const) {
		const script = prefix + call + suffix;
		const git = simpleCommands(script).find(({ argv }) => argv[0] === "git");
		expect(git, script).toMatchObject({
			argv: call.split(" "),
			start: prefix.length,
			end: prefix.length + call.length,
			depth,
			blocks: depth ? [{ kind: "subshell" }] : [],
			...(suffix && { joined: "|", detached: true }),
		});
	}
});

test("a quoted or alternative esac or a nested pattern does not end a substitution", () => {
	for (const pattern of ["'esac'", "x|esac", "(esac", "@(x|y)", "(@(x|+(y|z))", "(x|y)*", "(x|y)*|z"]) {
		expect(nested(`echo $(case x in ${pattern}) git status;; esac)`)).toEqual([
			["case x in", "subshell once"],
			["git status", "subshell once maybe"],
			["esac", "subshell once"],
			["echo ?", ""],
		]);
	}
});

test("a substitution continues through a multiline case header, a loop and escaped parentheses", () => {
	for (const script of [
		'echo "$(case x\n# comment\nin x) git status;; esac)"',
		'echo "$(case x in x) for ((;;)); do git status; break; done;; esac)"',
		'echo "$((echo \\)); git status)"',
		'echo "$(case x in (x)git status;; esac)"',
		'echo "$(case x in (x)#1) update\n git status || exit 1\n;; esac)"',
		'echo "$(case x in (x)echo\\); git status || exit 1;; esac)"',
	]) {
		const found = simpleCommands(script).find(({ argv }) => argv.includes("git"));
		expect(found?.argv.slice(-2), script).toEqual(["git", "status"]);
		expect(found?.depth, script).toBe(1);
	}
});

test.each<[string, [string, string][]]>([
	[
		"for i in 1; do a; done; b",
		[
			["for i in 1", "once"],
			["do a", "once loop"],
			["done", "once"],
			["b", ""],
		],
	],
	[
		"while a; do b; done && c",
		[
			["while a", "loop"],
			["do b", "loop"],
			["done", "loop"],
			["c", ""],
		],
	],
	[
		"if a; then b; elif c; then { d; }; else e; fi; f",
		[
			["if a", "once"],
			["then b", "once maybe"],
			["elif c", "once maybe"],
			["then { d", "once maybe once"],
			["}", "once maybe once"],
			["else e", "once maybe"],
			["fi", "once"],
			["f", ""],
		],
	],
	[
		'case $(a) in if | "b") c;; (*) d;& esac; (e)',
		[
			["a", "once subshell"],
			["case ? in", "once"],
			["c", "once maybe"],
			["d", "once maybe"],
			["esac", "once"],
			["e", "subshell"],
		],
	],
	[
		"f() { a; }; function g { b; }\nfunction h()\n( c ); d",
		[
			["f", ""],
			["{ a", "later once"],
			["}", "later once"],
			["function g", ""],
			["{ b", "later once"],
			["}", "later once"],
			["function h", ""],
			["c", "later subshell"],
			["d", ""],
		],
	],
	// Only an unquoted word where a command starts is reserved.
	[
		"echo if { then; 'if' a; \\{ b; done; }; c",
		[
			["echo if { then", ""],
			["if a", ""],
			["{ b", ""],
			["done", ""],
			["}", ""],
			["c", ""],
		],
	],
])("the blocks of Bash's %s", (script, expected) => {
	expect(nested(script)).toEqual(expected);
});

test.each<[string, [string, string][]]>([
	[
		"Write-Host 'waiting for server'; do { a } until ($ready); b",
		[
			["Write-Host waiting for server", ""],
			["do", ""],
			["a", "loop"],
			["until", ""],
			["$ready", ""],
			["b", ""],
		],
	],
	[
		"if (a (b)) { c } else { d }\n& { e }; $x = { f }; 1 | % { g }; function h($y) { i }",
		[
			["if", ""],
			["a", ""],
			["b", ""],
			["c", "maybe"],
			["else", ""],
			["d", "maybe"],
			["e", "once"],
			["$x =", ""],
			["f", "later"],
			["1", ""],
			["%", ""],
			["g", "loop"],
			["function h", ""],
			["$y", ""],
			["i", "later"],
		],
	],
	[
		'try { a } catch [X] { b } finally { c }; "$(d)"',
		[
			["try", ""],
			["a", "try"],
			["catch [X]", ""],
			["b", "maybe"],
			["finally", ""],
			["c", "once"],
			["d", "maybe"],
			["?", ""],
		],
	],
])("the blocks of PowerShell's %s", (script, expected) => {
	expect(nested(script, "powershell")).toEqual(expected);
});

test("cmd's groups may hang on the command before them, and its operators join what follows", () => {
	expect(nested("if exist x (a && b) & c", "cmd")).toEqual([
		["if exist x", ""],
		["a", "maybe"],
		["b", "maybe"],
		["c", ""],
	]);
	expect(simpleCommands("a && b || c & d | e", "cmd").map(({ joined, detached }) => [joined, detached])).toEqual([
		[undefined, undefined],
		["&&", undefined],
		["||", undefined],
		[undefined, true],
		["|", true],
	]);
});
