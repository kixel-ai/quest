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
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do"]);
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

/** Windows shells consume the rest of the command line, POSIX shells take one script argument. */
export function shellScript(argv: string[]): string | undefined {
	const name = programName(argv[0] ?? "");
	const powershell = POWERSHELL_SHELLS.has(name);
	if (!powershell && name !== "cmd" && !SHELLS.has(name)) return undefined;
	for (let i = 1; i < argv.length; i++) {
		const option = argv[i]!;
		if (name === "cmd") {
			if (/^\/{1,2}[ck]$/i.test(option)) return argv.slice(i + 1).join(" ");
			if (!option.startsWith("/")) break;
			continue;
		}
		if (!option.startsWith("-") || option === "--" || option === "-") break;
		if (powershell) {
			if (/^--?(?:command|c)$/i.test(option)) return argv.slice(i + 1).join(" ");
			if (/^-(?:file|f)$/i.test(option)) break;
			if (/^-(?:executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|wd|version)$/i.test(option))
				i++;
		} else {
			if (/^-[a-z]*c[a-z]*$/.test(option)) return argv[i + 1];
			if (/^-[a-z]*[oO]$/.test(option) || option === "--rcfile" || option === "--init-file") i++;
		}
	}
	return undefined;
}

/** Windows paths keep their backslashes in both PowerShell and cmd. */
export function shellScriptSyntax(argv: string[]): "posix" | "powershell" {
	const name = programName(argv[0] ?? "");
	return POWERSHELL_SHELLS.has(name) || name === "cmd" ? "powershell" : "posix";
}

/** The installable `nix run` runs `quest` from: this repository's flake at any revision, or a flake's `quest` output. */
const QUEST_FLAKE = /^github:kixel-ai\/quest(?:[/?#]|$)|#quest$/i;

/** The command after wrappers, with any wrapper options the caller collects; `quest` gets its arguments past the global options, then all of them. */
export function unwrap(
	argv: string[],
	options: { env?: Set<string>; wrappers?: Set<string>; quest?(args: string[], all: string[]): void } = {},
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
		else if (PREFIXES.has(name) && args.length) {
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
			args[0] === "run" &&
			programName(dropOptions(args.slice(1), OPTION_VALUES.bun)[0] ?? "") === "quest"
		)
			rest = dropOptions(args.slice(1), OPTION_VALUES.bun);
		else if (name === "nix" && (args[0] === "develop" || args[0] === "shell")) {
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
		description: "Time from admission, such as 90m, 2h, or 250ms (default: 55m; none for a nested gate)",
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
