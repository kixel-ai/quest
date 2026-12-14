/** Quest's dev-shell shim forwards its positional arguments without shifting them. */
export const SHIM_FIRST = 'export PATH="$MBX_CARGO_SHIM_DIR:$PATH"; exec "$@"';

/** The executable name, independent of path syntax and Windows launch extensions. */
export function programName(path: string): string {
	return path
		.split(/[\\/]/)
		.at(-1)!
		.replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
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

interface NixWrapper {
	/** Where to observe the shell, after any PATH-restoring shim, in the original vector. */
	start: number;
	argv: string[];
	worktree?: string;
}

/** A recognized shell's script flag, stopping at a script filename or the option boundary. */
function shellFlag(argv: string[]): number {
	if (!SHELLS.has(programName(argv[0] ?? ""))) return -1;
	for (let i = 1; i < argv.length; i++) {
		const option = argv[i]!;
		if (!option.startsWith("-") || option === "--" || option === "-") break;
		if (/^-[a-z]*c[a-z]*$/.test(option)) return i;
		if (/^-[a-z]*[oO]$/.test(option) || option === "--rcfile" || option === "--init-file") i++;
	}
	return -1;
}

/** The script a shell executes via `-c`, when present. */
export function shellScript(argv: string[]): string | undefined {
	const flag = shellFlag(argv);
	return flag < 0 ? undefined : argv[flag + 1];
}

/** The command after wrappers, with the last worktree it enters and any wrapper options the caller collects. */
export function unwrap(
	argv: string[],
	options: { env?: Set<string>; wrappers?: Set<string>; quest?(args: string[]): void } = {},
): { argv: string[]; worktree?: string; nix?: NixWrapper } {
	let worktree: string | undefined;
	let nix: NixWrapper | undefined;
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
		if (KEYWORDS.has(path)) rest = args;
		// `command -v` only looks the name up.
		else if (
			name === "command" &&
			args.slice(0, args.length - dropOptions(args).length).some((arg) => /^-p*[vV]/.test(arg))
		)
			return { argv: [], worktree, nix };
		else if (PREFIXES.has(name) && args.length) {
			const observe = name === "env" && nix && nix.start === argv.length - rest.length;
			rest = dropOptions(args, OPTION_VALUES[name]);
			if (observe) {
				// env applies PATH and cwd before the task starts. With no program it just prints the environment.
				const program = rest.findIndex((word) => !ASSIGNMENT.test(word));
				if (program >= 0) nix.start = argv.length - rest.length + program;
			}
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
			nix ??= { start: argv.length - args.length + at + 1, argv: [path, args[0]], worktree };
			rest = args.slice(at + 1);
		} else if (name === "nix-shell") {
			const at = nixCommand(args, true);
			if (at < 0 || args[at + 1] === undefined) break;
			nix ??= { start: argv.length - args.length + at + 1, argv: [path], worktree };
			rest = ["sh", "-c", args[at + 1]!];
		} else if (name === "quest") {
			const command = questCommand(args);
			options.quest?.(command);
			if (command[0] === "gate") {
				const next = gateCommand(command.slice(1));
				if (!next.length) break;
				rest = next;
			} else if (command[0] === "worktree" && command[1] === "run" && command[2] && command[3]) {
				const first = command[3] === "--" ? 4 : 3;
				if (!command[first] || (first === 3 && command.slice(first).some((word) => /^-.+/.test(word)))) break;
				worktree = command[2];
				rest = command.slice(first);
			} else break;
		} else if (name === "sh" && args[0] === "-c" && args[1] === SHIM_FIRST && args[3] !== undefined) {
			if (nix && nix.start === argv.length - rest.length) nix.start += 4;
			rest = args.slice(3);
		} else break;
		options.wrappers?.add(name);
	}
	return { argv: rest, worktree, nix };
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

/** The options of `quest gate` (and the global `--root`) that take a value. */
const GATE_VALUES = ["--root", "--metrics-out", "--timeout", "--tmpfs"];

/** The first argument owned by the executable in `quest gate`. */
export function gateBoundary(args: string[], index: number): number {
	for (;;) {
		const arg = args[index];
		const option = GATE_VALUES.find((name) => arg === name || arg?.startsWith(`${name}=`));
		if (option !== undefined) index += arg === option ? 2 : 1;
		else return index;
	}
}

function gateCommand(args: string[]): string[] {
	const index = gateBoundary(args, 0);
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
