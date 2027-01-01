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
