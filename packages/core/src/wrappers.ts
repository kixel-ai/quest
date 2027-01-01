import { CMD_SCRIPT, cmdScript } from "./cmd";
import type { ScriptSyntax } from "./command";

/** Quest's dev-shell shim forwards its positional arguments without shifting them. */
export const SHIM_FIRST = 'export PATH="$MBX_CARGO_SHIM_DIR:$PATH"; exec "$@"';

/** The executable name, independent of path syntax, Windows launch extensions, and case, which Windows ignores. */
export function programName(path: string): string {
	return path
		.split(/[\\/]/)
		.at(-1)!
		.replace(/\.(?:exe|cmd|bat|com)$/i, "")
		.toLowerCase();
}

/** Whether words `simpleCommands` read from PowerShell start by assigning a variable, perhaps of a given type. */
export function assigns([variable = "", operator = ""]: string[]): boolean {
	return /^(?:\[[^$]+\])?\$/.test(variable) && /^(?:[-+*/%]|\?\?)?=$/.test(operator);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do", "coproc"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const POWERSHELL_SHELLS = new Set(["pwsh", "powershell"]);
const PREFIXES = new Set(["command", "exec", "nohup", "setsid", "time", "builtin", "env", "nice", "sudo"]);
const OPTION_VALUES: Record<string, string[]> = {
	bun: ["-C", "--cwd"],
	env: ["-u", "-C", "--unset", "--chdir"],
	exec: ["-a"],
	nice: ["-n", "--adjustment"],
	sudo: ["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-R", "-D", "--user", "--group", "--chdir", "--chroot"],
	time: ["-f", "-o", "--format", "--output"],
	timeout: ["-s", "-k", "--signal", "--kill-after"],
};

/** PowerShell's options that take a value: a pattern of each one's aliases and of the prefixes that stand for it. */
const POWERSHELL_VALUES = prefixes(
	"ex|ecutionpolicy",
	"w|indowstyle",
	"inp|utformat",
	"o|utputformat",
	"wo|rkingdirectory",
	"con|figurationname",
	"configurationf|ile",
	"cu|stompipename",
	"se|ttingsfile",
	"p|sconsolefile",
	"e|ncodedcommand",
	"encodeda|rguments",
	"v|ersion",
	"ep|",
	"if|",
	"of|",
	"wd|",
	"ec|",
	"ea|",
);
const POWERSHELL_COMMAND = prefixes("c|ommand", "cwa|", "commandw|ithargs");
const POWERSHELL_FILE = prefixes("f|ile");

/** Every word each of `names` can be cut to, no shorter than its part before the `|`. */
function prefixes(...names: string[]): ReadonlySet<string> {
	return new Set(
		names.flatMap((name) => {
			const [least, rest] = name.split("|") as [string, string];
			return Array.from({ length: rest.length + 1 }, (_, length) => least + rest.slice(0, length));
		}),
	);
}

/** Windows shells consume the rest of the command line, POSIX shells take one script argument. */
export function shellScript(argv: string[]): string | undefined {
	const name = programName(argv[0] ?? "");
	const powershell = POWERSHELL_SHELLS.has(name);
	if (!powershell && name !== "cmd" && !SHELLS.has(name)) return undefined;
	for (let i = 1; i < argv.length; i++) {
		const option = argv[i]!;
		if (name === "cmd") {
			if (CMD_SCRIPT.test(option)) return cmdScript(argv.slice(i));
			if (!option.startsWith("/")) break;
			continue;
		}
		if (powershell) {
			const [, word, attached] = /^(?:--?|\/)([a-z]+)(?::(.*))?$/is.exec(option) ?? [];
			const key = word?.toLowerCase();
			// Only Windows PowerShell takes a bare operand as a command, not a script file.
			if (key === undefined) return name === "powershell" ? argv.slice(i).join(" ") : undefined;
			if (POWERSHELL_FILE.has(key)) return undefined;
			if (POWERSHELL_COMMAND.has(key)) return attached ?? argv.slice(i + 1).join(" ");
			// Alone, this one means `-Interactive` to PowerShell 7.
			const input = name === "powershell" && (key === "i" || key === "in");
			if (attached === undefined && (input || POWERSHELL_VALUES.has(key))) i++;
			continue;
		}
		if ((!option.startsWith("-") && !option.startsWith("+")) || option === "--" || option === "-") break;
		if (/^-[a-z]*c[a-z]*$/i.test(option)) {
			const cluster = option.slice(1).toLowerCase();
			i += cluster.split("").filter((flag) => flag === "o").length;
			for (let at = i + 1; at < argv.length; at++) {
				const next = argv[at]!;
				if (next === "--" || next === "-") return argv[at + 1];
				if (/^[+-][a-z]/i.test(next)) {
					if (/^[+-][a-z]*o$/i.test(next) || next === "--rcfile" || next === "--init-file") at++;
					continue;
				}
				return next;
			}
			return undefined;
		}
		if (/^[+-][a-z]*[oO]$/.test(option) || option === "--rcfile" || option === "--init-file") i++;
	}
	return undefined;
}

/** The syntax of the script `shellScript` finds. */
export function shellScriptSyntax(argv: string[]): ScriptSyntax {
	const name = programName(argv[0] ?? "");
	return name === "cmd" ? "cmd" : POWERSHELL_SHELLS.has(name) ? "powershell" : "posix";
}

/** The installable `nix run` runs `quest` from: this repository's flake at any revision, or a flake's `quest` output. */
const QUEST_FLAKE = /^github:kixel-ai\/quest(?:[/?#]|$)|#quest$/i;

/** The command after wrappers, with any wrapper options the caller collects; `quest` gets its arguments past the global options, then all of them, and `bun` its own before the `quest` script it runs. */
export function unwrap(
	argv: string[],
	options: {
		env?: Set<string>;
		wrappers?: Set<string>;
		quest?(args: string[], all: string[]): void;
		bun?(args: string[]): void;
	} = {},
): { argv: string[] } {
	let rest = argv;
	for (;;) {
		const [path, ...args] = rest;
		if (path === undefined) break;
		const name = programName(path);
		if (ASSIGNMENT.test(path)) {
			options.env?.add(path);
			rest = args;
			continue;
		}
		// PowerShell keeps a command's output with `$out = <command>`.
		if (assigns(rest)) {
			rest = args.slice(1);
			continue;
		}
		if (KEYWORDS.has(path)) rest = args;
		// `command -v` only looks the name up.
		else if (
			name === "command" &&
			args.slice(0, args.length - dropOptions(args).length).some((arg) => /^-p*[vV]/.test(arg))
		)
			return { argv: [] };
		else if (name === "env" && args.length) {
			let splitAt = -1;
			for (let at = 0; at < args.length; at++) {
				const arg = args[at]!;
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
				if (SPLIT_STRING.test(arg)) {
					splitAt = at;
					break;
				}
				if (arg === "--") break;
				if (!arg.startsWith("-")) break;
				if (["-u", "-C", "--unset", "--chdir"].includes(arg)) at++;
			}
			if (splitAt >= 0) {
				const attached = SPLIT_STRING.exec(args[splitAt]!)![1] || undefined;
				const split = attached ?? args[splitAt + 1];
				if (split === undefined) break;
				const parsed = splitEnvString(split);
				if (!parsed.length) break;
				// The string can start with options and assignments of `env`'s own.
				rest = [path, ...parsed, ...args.slice(splitAt + (attached === undefined ? 2 : 1))];
			} else rest = dropOptions(args, OPTION_VALUES[name]);
		} else if (PREFIXES.has(name) && args.length) {
			rest = dropOptions(args, OPTION_VALUES[name]);
		} else if (name === "timeout" && args.length) rest = dropOptions(args, OPTION_VALUES.timeout).slice(1);
		else if (name === "taskset" && args.length) {
			const next = tasksetCommand(args);
			if (!next.length) break;
			rest = next;
		} else if (name === "xargs" && args.length) rest = dropXargsOptions(args);
		else if (name === "direnv" && args[0] === "exec" && args.length >= 3) rest = args.slice(2);
		else if (
			name === "bun" &&
			dropOptions(args, OPTION_VALUES.bun)[0] === "run" &&
			programName(dropOptions(dropOptions(args, OPTION_VALUES.bun).slice(1), OPTION_VALUES.bun)[0] ?? "") === "quest"
		) {
			rest = dropOptions(dropOptions(args, OPTION_VALUES.bun).slice(1), OPTION_VALUES.bun);
			options.bun?.(args.slice(0, args.length - rest.length));
		} else if (name === "nix" && (args[0] === "develop" || args[0] === "shell")) {
			const at = nixCommand(args, false);
			if (at < 0 || args[at + 1] === undefined) break;
			rest = args.slice(at + 1);
		} else if (name === "nix" && args[0] === "run") {
			const at = args.findIndex((arg) => arg === "--" || QUEST_FLAKE.test(arg));
			if (at < 0 || args[at] === "--") break;
			// Nix takes its own options up to a `--`.
			const end = args.indexOf("--", at);
			rest = ["quest", ...args.slice((end < 0 ? at : end) + 1)];
		} else if (name === "nix-shell") {
			const at = nixCommand(args, true);
			if (at < 0 || args[at + 1] === undefined) break;
			rest = ["sh", "-c", args[at + 1]!];
		} else if (name === "quest") {
			const command = questCommand(args);
			options.quest?.(command, args);
			if (command[0] === "gate") {
				const next = gateCommand(command.slice(1));
				if (!next.length) break;
				rest = next;
			} else break;
		} else if (name === "sh" && args[0] === "-c" && args[1] === SHIM_FIRST && args[3] !== undefined)
			rest = args.slice(3);
		else break;
		options.wrappers?.add(name);
	}
	return { argv: rest };
}

/** A flag used as option data must never become an execution boundary. */
function nixCommand(args: string[], legacy: boolean): number {
	for (let i = 0; i < args.length; i++) {
		const flag = args[i]!;
		if (flag === "--command" || flag === "-c" || (legacy && flag === "--run")) return i;
		if (flag === "--") break;
		if (["--arg", "--argstr", "--option", "--override-input", "--redirect"].includes(flag)) i += 2;
		else if (["--keep", "--log-format", "-I", "--include"].includes(flag)) i++;
		else if (!legacy && ["--expr", "-E", "--file", "-f", "-k", "--unset", "-u", "--profile"].includes(flag)) i++;
	}
	return -1;
}

/** Every option of `quest gate`, by name. The CLI registers these, and `gateBoundary` reads past them. */
export const GATE_OPTIONS = {
	timeout: {
		value: "duration",
		description:
			"Time from admission, such as 90m, 2h, or 250ms (default 55m, none for nested gates or ungated quest test)",
	},
	cpus: {
		value: "count",
		description: "CPUs to reserve while it runs (default: 4, or 1 with --memory of at most 1G)",
	},
	memory: {
		value: "size",
		description: "Most memory it will use, reserved while it runs, such as 512M or 20G (default: 4G)",
	},
	tail: { value: "lines", description: "Print only the last lines of the command's output, once it ends" },
} as const satisfies Record<string, { value: string; description: string }>;

/** The options before a gated executable, each of which takes a value: `quest gate`'s and the global `--root`. */
const GATE_VALUES = ["root", ...Object.keys(GATE_OPTIONS)].map((name) => `--${name}`);

/** The first argument owned by the executable in `quest gate`, or null for its own `status`. */
export function gateBoundary(args: string[], index: number): number | null {
	for (;;) {
		const arg = args[index];
		const option = GATE_VALUES.find((name) => arg === name || arg?.startsWith(`${name}=`));
		if (option !== undefined) index += arg === option ? 2 : 1;
		else return arg === "status" ? null : index;
	}
}

function gateCommand(args: string[]): string[] {
	const index = gateBoundary(args, 0);
	if (index === null) return [];
	if (args[index] === "--") return args.slice(index + 1);
	return args[index]?.startsWith("-") ? [] : args.slice(index);
}

/** `args` past its leading options, using the current wrapper's value-taking options. */
function dropOptions(args: string[], values: string[] = []): string[] {
	let i = 0;
	while (i < args.length && args[i]!.startsWith("-") && args[i] !== "-") {
		if (args[i] === "--") return args.slice(i + 1);
		i += values.includes(args[i]!) ? 2 : 1;
	}
	return args.slice(i);
}

/** `env`'s `-S`, alone or after options that take no value, and a string attached to it. */
const SPLIT_STRING = /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s;

/** What a backslash makes of these letters in `env -S`; before any other but the punctuation below, `env` refuses it. */
const ENV_ESCAPES: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", _: " " };

/**
 * The words `env -S` splits its string into, none when it refuses the string and so runs nothing. It is no shell: an
 * operator is text, and `$` only starts a `${NAME}`, which stays as written here.
 */
function splitEnvString(input: string): string[] {
	const words: string[] = [];
	let word: string | null = null;
	let quote = "";
	for (let i = 0; i < input.length; i++) {
		const c = input[i]!;
		const next = input[i + 1] ?? "";
		if (quote === "'" && c !== "'") {
			// Single quotes escape only themselves and a backslash.
			if (c === "\\" && /['\\]/.test(next)) i++;
			word += input[i]!;
		} else if (c === quote) quote = "";
		else if (c === "\\") {
			i++;
			if (next === "c" && !quote) break;
			if (next === "_" && !quote) {
				if (word !== null) words.push(word);
				word = null;
			} else if (/["#$'\\]/.test(next)) word = (word ?? "") + next;
			else if (ENV_ESCAPES[next] !== undefined) word = (word ?? "") + ENV_ESCAPES[next];
			else return [];
		} else if (c === "$" && !/^\$\{[A-Za-z_]\w*\}/.test(input.slice(i))) return [];
		else if (!quote && (c === "'" || c === '"')) {
			quote = c;
			word ??= "";
		} else if (!quote && /\s/.test(c)) {
			if (word !== null) words.push(word);
			word = null;
		} else if (!quote && c === "#" && word === null) break;
		else word = (word ?? "") + c;
	}
	if (quote) return [];
	return word === null ? words : [...words, word];
}

/** The launched command in `taskset [options] <mask|cpu-list> <cmd> [args...]`, or empty when targeting a PID or help. */
function tasksetCommand(args: string[]): string[] {
	let i = 0;
	while (i < args.length && args[i]!.startsWith("-") && args[i] !== "-") {
		const arg = args[i]!;
		if (arg === "--") {
			i++;
			break;
		}
		if (
			arg === "--pid" ||
			arg === "--help" ||
			arg === "--version" ||
			(!arg.startsWith("--") && /[phV]/.test(arg.slice(1)))
		)
			return [];
		i++;
	}
	// One positional CPU mask or list precedes the launched command.
	return args.slice(i + 1);
}

/** `args` past `xargs`'s leading options, stopping at `--` or the launched command. */
function dropXargsOptions(args: string[]): string[] {
	let i = 0;
	while (i < args.length) {
		const arg = args[i]!;
		if (arg === "--") return args.slice(i + 1);
		if (!arg.startsWith("-") || arg === "-") break;
		if (
			/^-[adEILnPsJR]$/.test(arg) ||
			/^--(arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var)$/.test(arg)
		)
			i += 2;
		else i += 1;
	}
	return args.slice(i);
}

/** `quest`'s arguments past its global options: `--root <path>` or `--root=<path>`. */
export function questCommand(args: string[]): string[] {
	let i = 0;
	while (args[i] === "--root" || args[i]?.startsWith("--root=")) i += args[i] === "--root" ? 2 : 1;
	return args.slice(i);
}
