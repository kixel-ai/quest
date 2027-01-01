// The program names a record or host log may carry, such as `cargo` or an older sender's `cd; cargo build`, and the
// shell reader Quest's hooks check commands with. A command line can carry a secret, such as an inline token, so a
// name holds no argument: only a program and, from older senders, one of the fixed `VERBS`.

import { COMMAND_LIMIT } from "@kixel-ai/quest-protocol/constants";
import { cmdCommands } from "./cmd";

export { COMMAND_LIMIT } from "@kixel-ai/quest-protocol/constants";

/** A program's name: a path's last part, short and of plain characters, or `?` for one written otherwise. */
const PROGRAM = /^(?:[A-Za-z0-9._+][A-Za-z0-9._+-]{0,31}|\?)$/;
/** The subcommands older senders kept, a fixed list rather than any word's shape, so the store takes no data as one. */
const VERBS = new Set(
	`add all api apply audit auth bench blame branch build check checkout cherry-pick ci clean clippy clone commit
	compose config coverage create daemon delete deploy describe dev develop diff disable doc enable env eval exec fetch
	flake fmt format gate gc generate get grep init install issue lint lock log logs merge metadata mod mv nextest
	outdated pr ps publish pull push rebase release remove repo reset restart restore rev-parse review rm run search serve
	shell show start stash status stop switch sync tag test tidy tree typecheck uninstall update upgrade usage vet
	watch workflow worktree x`.split(/\s+/),
);

/** The programs an older sender's name may give a subcommand. */
const SUBCOMMANDS = new Set([
	"apt",
	"brew",
	"bun",
	"bunx",
	"cargo",
	"deno",
	"dnf",
	"docker",
	"gh",
	"git",
	"go",
	"just",
	"kubectl",
	"lake",
	"make",
	"nix",
	"npm",
	"npx",
	"pnpm",
	"podman",
	"quest",
	"rustup",
	"systemctl",
	"uv",
	"yarn",
]);

/** Wrappers whose inner command an older sender could not verify. */
const UNVERIFIED = new Set(["nix develop ?", "nix shell ?", "nix-shell ?"]);

/** Whether `name` is program names alone, as this and older senders give them, so a record can carry it. */
export function isCommandName(name: string): boolean {
	return (
		name.length > 0 &&
		name.length <= COMMAND_LIMIT &&
		name.split("; ").every((part) => {
			if (UNVERIFIED.has(part)) return true;
			const [program, sub, ...rest] = part.split(" ");
			return (
				rest.length === 0 &&
				PROGRAM.test(program!) &&
				(sub === undefined || (SUBCOMMANDS.has(program!) && VERBS.has(sub)))
			);
		})
	);
}

/** The characters a backslash escapes inside double quotes; before any other, the backslash stays. */
const DOUBLE_ESCAPED = '$`"\\';

/** What a backslash makes of these letters in an ANSI-C quoted string; before other punctuation it stands for that. */
const ANSI_ESCAPES: Record<string, string> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
};

/** The character of a code point written in `digits`, or a replacement character for one Unicode lacks. */
function character(digits: string, radix: number): string {
	const code = Number.parseInt(digits, radix);
	return code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
}

/** The text of the ANSI-C quoted string `$'...'` whose body starts at `from`, and the index past its closing quote. */
function ansiC(script: string, from: number): [string, number] {
	let end = from;
	while (end < script.length && script[end] !== "'") end += script[end] === "\\" ? 2 : 1;
	const text = script
		.slice(from, end)
		.replace(
			/\\(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|c(.)|(.))/gs,
			(whole, octal, byte, short, long, control, letter) => {
				if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
				const hex = byte ?? short ?? long;
				if (hex !== undefined) return character(hex, 16);
				if (control !== undefined) return String.fromCharCode(control.charCodeAt(0) & 0x1f);
				return ANSI_ESCAPES[letter] ?? whole;
			},
		);
	// Bash drops what follows a NUL.
	return [text.split("\0", 1)[0]!, end + 1];
}

/** The shell a command line is written for: a POSIX shell such as Bash, or PowerShell. */
export type ShellSyntax = "posix" | "powershell";

/** What a script one of them hands to another shell is written for, which can also be Windows' `cmd`. */
export type ScriptSyntax = ShellSyntax | "cmd";

/** What a backtick makes of these characters in PowerShell; any other stands for itself. */
const BACKTICK_ESCAPES: Record<string, string> = {
	"0": "\0",
	a: "\x07",
	b: "\b",
	e: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
};

/** The quotes of each kind. PowerShell takes the curly ones a word processor writes for the straight ones, in any pairing. */
const QUOTES = {
	posix: { single: "'", double: '"' },
	powershell: { single: "'\u2018\u2019\u201a\u201b", double: '"\u201c\u201d\u201e' },
} as const;

/** Whether the character at `at` is one of `quotes`, which holds no empty string. */
const isQuote = (script: string, at: number, quotes: string) => at < script.length && quotes.includes(script[at]!);

/** The index past the line break at `at`, LF or CRLF, or `at` when there is none. */
function pastBreak(script: string, at: number): number {
	if (script[at] === "\n") return at + 1;
	return script.startsWith("\r\n", at) ? at + 2 : at;
}

/**
 * The line break ending the opening line of a PowerShell here-string, `@` then one of `quotes`, that starts at `at`, or -1.
 * Its closing line starts with one of `quotes` then `@`.
 */
function hereString(script: string, at: number, quotes: string): number {
	if (script[at] !== "@" || !isQuote(script, at + 1, quotes)) return -1;
	const header = /[ \t]*\r?\n/y;
	header.lastIndex = at + 2;
	return header.test(script) ? header.lastIndex - 1 : -1;
}

/** Whether the line break at `at` starts the closing line of a here-string opened with one of `quotes`. */
const closesHereString = (script: string, at: number, quotes: string) =>
	script[at] === "\n" && isQuote(script, at + 1, quotes) && script[at + 2] === "@";

/**
 * The text of the escape or literal quotation that starts at `at`, null for a line continuation, and the index past
 * it; or null when none starts there. Double quotes, which can hold a substitution, are for `expandable`.
 */
function verbatim(script: string, at: number, syntax: ShellSyntax): [string | null, number] | null {
	const c = script[at];
	const powershell = syntax === "powershell";
	if (c === (powershell ? "`" : "\\")) {
		const next = pastBreak(script, at + 1);
		if (next > at + 1) return [null, next];
		const escaped = script[at + 1];
		// A backslash that ends the script is itself.
		if (escaped === undefined) return [powershell ? "" : c, at + 1];
		const point = powershell ? /^u\{([\da-fA-F]{1,6})\}/.exec(script.slice(at + 1, at + 10)) : null;
		if (point) return [character(point[1]!, 16), at + 1 + point[0].length];
		return [(powershell ? BACKTICK_ESCAPES[escaped] : undefined) ?? escaped, at + 2];
	}
	if (!powershell && c === "$" && script[at + 1] === "'") return ansiC(script, at + 2);
	const quotes = QUOTES[syntax].single;
	if (isQuote(script, at, quotes)) {
		let text = "";
		let i = at + 1;
		for (; i < script.length; i++) {
			// PowerShell doubles a quote to mean one.
			if (isQuote(script, i, quotes) && !(powershell && isQuote(script, ++i, quotes)))
				return [text, powershell ? i : i + 1];
			text += script[i];
		}
		return [text, i];
	}
	const body = powershell ? hereString(script, at, quotes) : -1;
	if (body === -1) return null;
	let close = body;
	while (close < script.length && !closesHereString(script, close, quotes)) close++;
	return [script.slice(body + 1, close).replace(/\r$/, ""), Math.min(close + 3, script.length)];
}

/** Text in double quotes: where it starts, whether it closes at an index, and how long its closing quote is. */
interface Expandable {
	from: number;
	closes(at: number): boolean;
	length: number;
	/** Whether a doubled quote inside means one, as in a PowerShell string but not its here-string. */
	doubled: boolean;
}

/** The double-quoted text or expandable here-string that opens at `at`, or null. */
function expandable(script: string, at: number, syntax: ShellSyntax): Expandable | null {
	const doubled = syntax === "powershell";
	const quotes = QUOTES[syntax].double;
	// Bash translates `$"..."` by locale, and otherwise reads it as `"..."`.
	const from = !doubled && script[at] === "$" && script[at + 1] === '"' ? at + 1 : at;
	if (isQuote(script, from, quotes))
		return {
			from: from + 1,
			closes: (i) => isQuote(script, i, quotes) && !(doubled && isQuote(script, i + 1, quotes)),
			length: 1,
			doubled,
		};
	const body = doubled ? hereString(script, at, quotes) : -1;
	if (body === -1) return null;
	const closes = (i: number) => closesHereString(script, i, quotes);
	return { from: closes(body) ? body : body + 1, closes, length: 3, doubled: false };
}

/** A PowerShell variable or property, perhaps of a given type, that an operator after it assigns, such as `$env:NAME`. */
const VARIABLE = /^(?:\[[\w.[\]]+\])?\$(?:\{[^}]+\}|[\w:.]+)$/;

/** The PowerShell assignment operator at an index, such as `=` or `+=`. */
const ASSIGNS = /(?:[-+*/%]|\?\?)?=/y;

/** The PowerShell assignment operator at `at`, or null. */
function assignment(script: string, at: number): string | null {
	ASSIGNS.lastIndex = at;
	return ASSIGNS.exec(script)?.[0] ?? null;
}

/** A pending here-document's delimiter, whether `<<-` lets tabs lead it, and whether a quote in it keeps the body literal. */
type Heredoc = { delimiter: string; tabs: boolean; literal: boolean };

/**
 * Skip the bodies of `heredocs` in `script` from `at`, each up to and including the line that is its delimiter alone,
 * returning where the skip stopped; a body the script never ends stays in `heredocs`. `expand` gets the start and end
 * of each body the shell expands.
 */
function skipBodies(
	script: string,
	at: number,
	heredocs: Heredoc[],
	expand?: (from: number, to: number) => void,
): number {
	let from = at;
	while (heredocs.length && at < script.length) {
		const eol = script.indexOf("\n", at);
		const line = script.slice(at, eol === -1 ? script.length : eol);
		const start = at;
		at = eol === -1 ? script.length : eol + 1;
		const { delimiter, tabs, literal } = heredocs[0]!;
		const ended = line.replace(tabs ? /^\t+|\r$/g : /\r$/, "") === delimiter;
		if (!ended && at < script.length) continue;
		if (!literal) expand?.(from, ended ? start : at);
		from = at;
		if (ended) heredocs.shift();
	}
	return at;
}

/**
 * What holds some of a script's commands, by how they run: in a `subshell`; `once`, in place; `maybe`, as a branch, or
 * as a substitution PowerShell runs in the shell itself; in a `try`, perhaps in part; in a `loop`, any number of times;
 * or `later`, when and where a function or script block is called.
 */
export interface Block {
	kind: "subshell" | "once" | "maybe" | "try" | "loop" | "later";
}

/** A block being read: the word or character that closes it, none for one its construct's next word ends. */
interface Open {
	block: Block;
	closes?: string;
	/** Whether a `case` reads patterns next. */
	patterns?: boolean;
}

/** The reserved words a POSIX command can follow in the same simple command. */
const LEADS = new Set(["!", "time", "coproc", "{", "if", "then", "elif", "else", "while", "until", "do"]);

/** How the script block after PowerShell words `header` runs; one that is a value, or an argument, may run later. */
function scriptBlock(header: string[]): Block["kind"] {
	const [first = ""] = header[1] === "=" ? header.slice(2) : header;
	if (/^(?:for|foreach|foreach-object|%|while|do)$/i.test(first)) return "loop";
	if (/^(?:if|elseif|else|switch|catch)$/i.test(first)) return "maybe";
	if (/^try$/i.test(first)) return "try";
	return /^(?:[&.]|finally)$/i.test(first) ? "once" : "later";
}

/** One simple command of a shell script: its words with quotes removed, and the offset just past its last word. */
export interface SimpleCommand {
	argv: string[];
	/** The offset of its first word in the source script. */
	start: number;
	end: number;
	/** How many command or process substitutions it runs inside: 0 at the script's top level. */
	depth: number;
	/** The blocks it runs inside, outermost first; commands in the same block share the object. */
	blocks: Block[];
	/** The operator that joins it to what comes before; none at the start of a list, as after a `;` or a line break. */
	joined?: "&&" | "||" | "|";
	/** Whether it is, or its closing word ends, part of a pipeline or background list that runs in a subshell of its own. */
	detached?: true;
	/** Its last stdin redirection: a file `<` names, or text a here-document or here-string gives; none when inherited. */
	stdin?: { file: string } | "text";
	/** The files its output is redirected to, if any. */
	writes?: string[];
}

/**
 * The simple commands of a shell script. Redirections and their targets, here-document bodies, and comments are
 * dropped; text inside `$(…)`, `<(…)`, `>(…)`, or backticks counts as commands of its own, listed before the command holding it (after
 * it, from a here-document the shell expands), and a substitution's output stands as a NUL character no real argument can contain. This reads common scripts, not
 * every shell grammar. In PowerShell, script blocks hold commands like any others, and an assignment's variable and
 * operator are words of their own before its value, however they are spaced. `cmdCommands` reads `cmd`'s grammar.
 */
export function simpleCommands(
	script: string,
	syntax: ScriptSyntax = "posix",
	/** Optionally record Bash parameter references before quote removal loses the distinction
	 * between an expansion and a literal dollar sign. */
	parameters?: Set<string>,
): SimpleCommand[] {
	if (syntax === "cmd") return cmdCommands(script);
	return readCommands(script, syntax, (at) => at, 0, parameters);
}

/** `simpleCommands` for text whose offsets `place` maps to the script's, or for what the shell expands in it when it is `data`. */
function readCommands(
	script: string,
	syntax: ShellSyntax,
	place: (at: number) => number,
	depth: number,
	parameters?: Set<string>,
	data = false,
	outer: Block[] = [],
	before?: SimpleCommand["joined"],
): SimpleCommand[] {
	const powershell = syntax === "powershell";
	const commands: SimpleCommand[] = [];
	const open: Open[] = [];
	const blocks = (): Block[] => [...outer, ...open.map(({ block }) => block)];
	/** The blocks of a substitution, which PowerShell runs in the shell itself. */
	const inside = (): Block[] => [...blocks(), { kind: powershell ? "maybe" : "subshell" }];
	// Whether the next block is a function's body, and the block a reserved word of the current command closes.
	let defines = false;
	let closing: number | null = null;
	/** Open a block, in one of its own when it is a function's body. */
	const begin = (kind: Block["kind"], closes?: string) => {
		if (defines) open.push({ block: { kind: "later" }, closes: "()" });
		defines = false;
		open.push({ block: { kind }, closes });
	};
	/** End the blocks within the innermost one `closes` closes, and return its index, or -1. */
	const within = (closes: string): number => {
		const at = open.map((each) => each.closes).lastIndexOf(closes);
		if (at !== -1) open.length = at + 1;
		return at;
	};
	/** End the block at `at`, with the function it is the body of. */
	const finish = (at: number) => {
		if (at !== -1) open.length = open[at - 1]?.closes === "()" ? at - 1 : at;
	};
	/** Open or close what the POSIX reserved word `name`, where a command starts, does. */
	const reserve = (name: string) => {
		if (name === "if") begin("once", "fi");
		else if (name === "while" || name === "until") begin("loop", "done");
		else if (name === "for" || name === "select") begin("once", "done");
		else if (name === "case") begin("once", "esac");
		else if (name === "{") begin("once", "}");
		else if (name === "then" || name === "elif" || name === "else") {
			if (within("fi") !== -1) begin("maybe");
		} else if (name === "do") {
			const at = within("done");
			if (at !== -1 && open[at]!.block.kind !== "loop") begin("loop");
		} else if (["fi", "done", "esac", "}"].includes(name)) closing = within(name);
	};
	// The PowerShell words before the script block that may come next, and those before each open parenthesis.
	let header: string[] = [];
	const headers: string[][] = [];
	// Where the current list starts in `commands`, and what joins the command being read to it.
	let list = 0;
	let joined = before;
	let current: string[] = [];
	let start = 0;
	let end = 0;
	let stdin: SimpleCommand["stdin"];
	let writes: string[] = [];
	let word: string | null = null;
	// Whether the word holds no quote, escape, or expansion, so can be a reserved one.
	let bare = true;
	const heredocs: Heredoc[] = [];
	const endWord = () => {
		if (word !== null) {
			const text = word;
			word = null;
			const reserved = !powershell && bare;
			if (reserved && text === "{" && current.at(-2) === "function") {
				endCommand();
				start = place(i - 1);
			}
			const reading = open.at(-1);
			if (reserved && (reading?.patterns ? text === "esac" : current.every((each) => LEADS.has(each)))) reserve(text);
			current.push(text);
			// A quote the script never closes leaves `i` past its end.
			end = place(Math.min(i, n));
			if (reserved && text === "in" && current.at(-3) === "case" && reading?.closes === "esac") {
				endCommand();
				reading.patterns = true;
			}
		}
		word = null;
		bare = true;
	};
	const endCommand = () => {
		endWord();
		if (current.length) {
			commands.push({
				argv: current,
				start,
				end,
				depth,
				blocks: blocks(),
				...(joined !== undefined && { joined }),
				...(!powershell && joined === "|" && { detached: true }),
				...(stdin !== undefined && { stdin }),
				...(writes.length > 0 && { writes }),
			});
			joined = undefined;
			header = current;
			if (!powershell && current.at(-2) === "function") defines = true;
		} else {
			// A redirection after a group, such as `(a; b) > file`, takes what its commands write.
			const last = commands.at(-1);
			if (last && writes.length) last.writes = [...(last.writes ?? []), ...writes];
		}
		if (closing !== null) finish(closing);
		closing = null;
		current = [];
		start = 0;
		writes = [];
		stdin = undefined;
	};
	const markStart = () => {
		if (current.length === 0 && word === null) start = place(i);
	};
	let i = 0;
	const n = script.length;
	/**
	 * Read the command substitution whose text starts at `from` and ends at `close`'s index, as `script.indexOf`
	 * finds it, as commands of its own; the word it sits in goes on, its output standing as a character that no real argument can contain.
	 */
	const substitute = (from: number, close: number, data = false) => {
		const stop = close === -1 ? n : close;
		commands.push(
			...readCommands(
				script.slice(from, stop),
				syntax,
				(at) => place(from + at),
				depth + 1,
				parameters,
				data,
				inside(),
				joined,
			),
		);
		bare = false;
		word = `${word ?? ""}\0`;
		i = stop + 1;
	};
	/** `substitute` for text the shell reads once before running it, when it drops each character `drops` matches and keeps the next. */
	const resubstitute = (from: number, close: number, drops: (at: number) => boolean) => {
		const stop = close === -1 ? n : close;
		let text = "";
		const origins: number[] = [];
		for (let at = from; at < stop; at++) {
			if (at + 1 < stop && drops(at)) at++;
			text += script[at];
			origins.push(at);
		}
		const origin = (at: number) => place(at === 0 ? from : origins[at - 1]! + 1);
		commands.push(...readCommands(text, syntax, origin, depth + 1, parameters, false, inside(), joined));
		bare = false;
		word = `${word ?? ""}\0`;
		i = stop + 1;
	};
	/** Read the substitution or arithmetic at `i`, if one starts there, perhaps inside `quoted` text. */
	const expansion = (quoted: Expandable | null): boolean => {
		if (!powershell && script[i] === "`") {
			const escapable = quoted ? '\\`$"' : "\\`$";
			resubstitute(i + 1, backtick(script, i + 1), (at) => script[at] === "\\" && escapable.includes(script[at + 1]!));
			return true;
		}
		if (script[i] !== "$") return false;
		if (script[i + 1] !== "(") {
			if (parameters && !powershell) {
				const name = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(script.slice(i))?.[1];
				if (name) parameters.add(name);
			}
			return false;
		}
		if (powershell && quoted) {
			// The string's own escape of a quote is gone before the text inside is read, so `\`"` there opens a string.
			const double = QUOTES.powershell.double;
			resubstitute(
				i + 2,
				balanced(script, i + 2),
				(at) =>
					quoted.doubled && (script[at] === "`" || isQuote(script, at, double)) && isQuote(script, at + 1, double),
			);
			return true;
		}
		const sum = powershell ? -1 : arithmetic(script, i);
		// Arithmetic runs only its substitutions.
		if (sum !== -1) {
			substitute(i + 3, sum, true);
			i++;
		} else substitute(i + 2, scan(script, i + 2, syntax));
		return true;
	};
	/** Whether the character at `at` inside double quotes escapes the next. */
	const escapes = (at: number) =>
		!powershell && script[at] === "\\" && at + 1 < n && DOUBLE_ESCAPED.includes(script[at + 1]!);
	/** Read double-quoted text, whose literal text stays data while a substitution inside runs commands. */
	const expand = (quoted: Expandable) => {
		word ??= "";
		bare = false;
		i = quoted.from;
		while (i < n && !quoted.closes(i)) {
			if (expansion(quoted)) continue;
			if (!powershell && script[i] === "\\" && pastBreak(script, i + 1) > i + 1) i = pastBreak(script, i + 1);
			else if (powershell && script[i] === "`") {
				const [text, next] = verbatim(script, i, syntax)!;
				word += text ?? "\n";
				i = next;
			} else {
				if (escapes(i) || (quoted.doubled && isQuote(script, i, QUOTES[syntax].double))) i++;
				word += script[i];
				i++;
			}
		}
		i += quoted.length;
	};
	/** Read a redirection's target from `i`, running what it substitutes. */
	const target = (): string => {
		while (script[i] === " " || script[i] === "\t") i++;
		if (/[<>]/.test(script[i] ?? "") && script[i + 1] === "(") substitute(i + 2, scan(script, i + 2, syntax));
		while (i < n && !(powershell ? /[\s;&|()<>{}]/ : /[\s;&|()<>]/).test(script[i]!)) {
			const literal = verbatim(script, i, syntax);
			const quoted = expandable(script, i, syntax);
			if (literal !== null) {
				word = (word ?? "") + (literal[0] ?? "");
				i = literal[1];
			} else if (quoted !== null) expand(quoted);
			else if (!expansion(null)) word = (word ?? "") + script[i++];
		}
		const text = word ?? "";
		word = null;
		return text;
	};
	/** Whether the `(` at `i` is a function's, after its name. */
	const definition = (): boolean => {
		const words = word === null ? current : [...current, word];
		return (
			/^\([ \t]*\)/.test(script.slice(i)) &&
			words.length > 0 &&
			!words.at(-1)!.includes("=") &&
			words.slice(0, -1).every((each) => LEADS.has(each) || each === "function")
		);
	};
	if (data) {
		expand({ from: 0, closes: () => false, length: 0, doubled: false });
		return commands;
	}
	while (i < n) {
		const c = script[i]!;
		const literal = verbatim(script, i, syntax);
		const quoted = expandable(script, i, syntax);
		if (pastBreak(script, i) > i) {
			endCommand();
			i = skipBodies(script, pastBreak(script, i), heredocs, (from, to) =>
				commands.push(
					...readCommands(
						script.slice(from, to),
						syntax,
						(at) => place(from + at),
						depth + 1,
						parameters,
						true,
						blocks(),
					),
				),
			);
			// A line break after an operator goes on with the list, which a later `&` takes whole.
			if (joined === undefined) list = commands.length;
		} else if (c === " " || c === "\t") {
			endWord();
			i++;
		} else if (c === "#" && word === null) {
			while (i < n && script[i] !== "\n") i++;
		} else if (powershell && script.startsWith("<#", i)) {
			endWord();
			i = pastBlockComment(script, i);
		} else if (literal !== null) {
			markStart();
			const opens = word === null && c !== "`";
			if (literal[0] !== null) {
				word = (word ?? "") + literal[0];
				bare = false;
			}
			i = literal[1];
			// A quote that opens a PowerShell word also ends it. A path after one is no command there, but goes on in cmd.
			if (powershell && opens && script[i] !== "\\") endWord();
		} else if (quoted !== null) {
			markStart();
			const opens = word === null;
			expand(quoted);
			if (powershell && opens && script[i] !== "\\") endWord();
		} else if (powershell && c === "$" && script[i + 1] === "{") {
			markStart();
			const close = script.indexOf("}", i);
			word = (word ?? "") + script.slice(i, close === -1 ? n : close + 1);
			i = close === -1 ? n : close + 1;
		} else if (
			powershell &&
			assignment(script, i) !== null &&
			current.length === (word === null ? 1 : 0) &&
			VARIABLE.test(word ?? current[0]!)
		) {
			markStart();
			endWord();
			word = assignment(script, i)!;
			i += word.length;
			endWord();
		} else if ((c === "<" || c === ">") && script[i + 1] === "(") {
			markStart();
			// A process substitution stands as a file name in its word.
			substitute(i + 2, scan(script, i + 2, syntax));
		} else if (c === "<" || c === ">" || (c === "&" && script[i + 1] === ">")) {
			markStart();
			// A redirection: a file descriptor before it, its operator, and its target are no part of the command.
			let fd = 0;
			if (word !== null && (/^\d+$/.test(word) || (powershell && word === "*"))) {
				// PowerShell's `*` is every output stream, none of them stdin.
				fd = word === "*" ? 1 : Number(word);
				word = null;
			}
			endWord();
			// Redirection operators are a small, ordered grammar. Consuming arbitrary punctuation here makes
			// `2>&- git` look like a redirection whose file is `git`, dropping the command from the hook view.
			const op =
				["<<<", "<<-", ">>", ">|", "<>", ">&", "<&", "&>", "<<", ">", "<"].find((candidate) =>
					script.startsWith(candidate, i),
				) ?? "";
			i += op.length;
			if (op === "<<<") {
				target();
				if (fd === 0) stdin = "text";
			} else if (op.startsWith("<<")) {
				const from = i;
				const delimiter = target();
				heredocs.push({ tabs: op === "<<-", delimiter, literal: /['"\\]/.test(script.slice(from, i)) });
				if (fd === 0) stdin = "text";
			} else if (op === ">&" || op === "<&") {
				// Duplication targets are digits or the close-fd marker. A close marker has no filename,
				// and the next word is a new command argument rather than redirection data.
				while (script[i] === " " || script[i] === "\t") i++;
				if (script[i] === "-") i++;
				else {
					const start = i;
					while (/\d/.test(script[i] ?? "")) i++;
					if (i === start) writes.push(target());
					else if (script[i] === "-") i++;
				}
			} else {
				const file = target();
				if (op === "<") {
					if (fd === 0) stdin = { file };
				} else writes.push(file);
			}
		} else if (expansion(null)) {
			// Read as part of its word.
		} else if (open.at(-1)?.patterns && "(|)".includes(c)) {
			// A pattern is no command.
			word = null;
			bare = true;
			current = [];
			if (c === ")") {
				open.at(-1)!.patterns = false;
				begin("maybe");
			}
			i++;
		} else if (
			!powershell &&
			/^;(?:;&?|&)/.test(script.slice(i, i + 3)) &&
			open.some((each) => each.closes === "esac")
		) {
			endCommand();
			open[within("esac")]!.patterns = true;
			list = commands.length;
			i += script.startsWith(";;&", i) ? 3 : 2;
		} else if (!powershell && c === "(" && definition()) {
			endCommand();
			defines = true;
			i = script.indexOf(")", i) + 1;
		} else if ((powershell ? ";&|(){}" : ";&|()").includes(c)) {
			endCommand();
			const pair = script.slice(i, i + 2);
			if (pair === "&&" || pair === "||") joined = pair;
			else if (c === "|") joined = c;
			if (powershell) {
				if (c === "(") headers.push(header);
				else if (c === "{") begin(scriptBlock(header), "}");
				else if (c === "}") finish(within("}"));
				header = c === ")" ? (headers.pop() ?? []) : c === "&" ? [c] : [];
			} else {
				if (c === "(") begin("subshell", ")");
				else if (c === ")") finish(within(")"));
				else if (joined === "|" && commands.length) commands.at(-1)!.detached = true;
				else if (c === "&" && joined === undefined) for (const each of commands.slice(list)) each.detached = true;
				if (joined === undefined) list = commands.length;
			}
			// `|&` pipes stderr too.
			i += joined === pair || pair === "|&" ? 2 : 1;
		} else {
			markStart();
			word = (word ?? "") + c;
			i++;
		}
	}
	endCommand();
	return commands;
}

/** Text after which a Bash word is a command's first. */
const COMMAND = /(?:^|[;&|(){\n]|(?:^|\s)(?:if|then|elif|else|while|until|do|!|time|coproc))\s*$/;

/**
 * The index of the delimiter closing the substitution whose text starts at `from`, past nested ones, quotes, comments, and
 * here-document bodies, where a parenthesis is data; or -1. In arithmetic mode, it reads
 * arithmetic, where `<<` shifts and `#` names a base. `sums` keeps what `arithmetic` found so far.
 */
function scan(
	script: string,
	from: number,
	syntax: ShellSyntax,
	sums = new Map<number, number>(),
	inArithmetic = false,
): number {
	let depth = 1;
	const heredocs: Heredoc[] = [];
	// The depth of each open `case`, whose patterns each end in a `)` that opens nothing.
	const cases: number[] = [];
	for (let i = from; i < script.length; i++) {
		const c = script[i]!;
		const wordStart = i === from || /[\s;&|()]/.test(script[i - 1]!);
		const literal = verbatim(script, i, syntax);
		const quoted = expandable(script, i, syntax);
		const sum = syntax === "posix" && c === "$" ? arithmetic(script, i, sums) : -1;
		if (literal !== null) i = literal[1] - 1;
		else if (quoted !== null) {
			for (i = quoted.from; i < script.length && !quoted.closes(i); i++) {
				if (
					script[i] === (syntax === "powershell" ? "`" : "\\") ||
					(quoted.doubled && isQuote(script, i, QUOTES[syntax].double))
				)
					i++;
				else if (syntax === "posix" && script[i] === "`") {
					const close = backtick(script, i + 1);
					if (close === -1) {
						i = script.length;
						break;
					}
					i = close;
				} else if (script[i] === "$" && script[i + 1] === "(") {
					const nestedSum = syntax === "posix" ? arithmetic(script, i, sums) : -1;
					if (syntax === "powershell") i = balanced(script, i + 2);
					else i = nestedSum !== -1 ? nestedSum + 1 : scan(script, i + 2, syntax, sums);
					if (i === -1) return -1;
				}
			}
			i += quoted.length - 1;
		} else if (syntax === "powershell" && script.startsWith("<#", i)) {
			i = pastBlockComment(script, i) - 1;
		} else if (sum !== -1) i = sum + 1;
		else if (inArithmetic && c === "$" && script[i + 1] === "(" && script[i + 2] !== "(") {
			i = scan(script, i + 2, syntax, sums);
			if (i === -1) return -1;
		} else if (inArithmetic && c !== "(" && c !== ")") {
			// A number, name, or operator.
		} else if (c === "#" && wordStart) {
			while (i + 1 < script.length && script[i + 1] !== "\n") i++;
		} else if (script.startsWith("<<<", i)) {
			// A here-string, whose word follows on its line, opens no here-document.
			i += 2;
		} else if (c === "<" && script.startsWith("<<", i)) {
			const tabs = script[i + 2] === "-";
			const match = /^[ \t]*(?:'([^']*)'|"([^"]*)"|([^\s;&|()<>]+))/.exec(script.slice(i + (tabs ? 3 : 2)));
			if (match) {
				heredocs.push({ delimiter: (match[1] ?? match[2] ?? match[3]!).replace(/\\/g, ""), tabs, literal: true });
				i += (tabs ? 3 : 2) + match[0].length - 1;
			}
		} else if (c === "\n" && heredocs.length) {
			const at = skipBodies(script, i + 1, heredocs);
			if (heredocs.length) return -1;
			i = at - 1;
		} else if (
			syntax === "posix" &&
			wordStart &&
			/^case\s/.test(script.slice(i, i + 5)) &&
			COMMAND.test(script.slice(from, i))
		)
			cases.push(depth);
		else if (cases.length && wordStart && /^esac(?![^\s;&|()])/.test(script.slice(i, i + 5))) cases.pop();
		else if (syntax === "posix" && c === "`") {
			i = backtick(script, i + 1);
			if (i === -1) return -1;
		} else if (c === ")" && cases.at(-1) === depth) continue;
		else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i;
	}
	return -1;
}

/**
 * The index of the first `)` closing the Bash arithmetic `$((…))` that starts at `at`, or -1 when none does, as when
 * `$((` opens a subshell in a substitution. `sums` keeps each answer, so nesting costs no repeated reads.
 */
function arithmetic(script: string, at: number, sums = new Map<number, number>()): number {
	if (!script.startsWith("$((", at)) return -1;
	const known = sums.get(at);
	if (known !== undefined) return known;
	const close = scan(script, at + 3, "posix", sums, true);
	const sum = close !== -1 && script[close + 1] === ")" ? close : -1;
	sums.set(at, sum);
	return sum;
}

/** The index past the PowerShell block comment that starts at `at`. */
function pastBlockComment(script: string, at: number): number {
	const close = script.indexOf("#>", at + 2);
	return close === -1 ? script.length : close + 2;
}

/** The index of the `)` closing a substitution inside a PowerShell string, which counts even those in quotes or comments, or -1. */
function balanced(script: string, from: number): number {
	let depth = 1;
	for (let i = from; i < script.length; i++) {
		if (script[i] === "(") depth++;
		else if (script[i] === ")" && --depth === 0) return i;
	}
	return -1;
}

/** The first unescaped backtick closing a Bash command substitution. */
function backtick(script: string, from: number): number {
	for (let i = from; i < script.length; i++) {
		if (script[i] === "\\") i++;
		else if (script[i] === "`") return i;
	}
	return -1;
}
