/** Quest's dev-shell shim forwards its positional arguments without shifting them. */
export const SHIM_FIRST = 'export PATH="$MBX_CARGO_SHIM_DIR:$PATH"; exec "$@"';

/** The executable name, independent of path syntax and Windows launch extensions. */
export function programName(path: string): string {
	return path
		.split(/[\\/]/)
		.at(-1)!
		.replace(/\.(?:exe|cmd|bat|com)$/i, "");
}

const KEYWORDS = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const PREFIXES = new Set(["command", "exec", "nohup", "setsid", "time", "builtin", "env", "nice", "sudo"]);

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
): { argv: string[]; worktree?: string } {
	let worktree: string | undefined;
	let rest = argv;
	for (;;) {
		const [path, ...args] = rest;
		if (path === undefined) break;
		const name = programName(path);
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(path)) {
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
			return { argv: [], worktree };
		else if (PREFIXES.has(name) && args.length) rest = dropOptions(args);
		else if (name === "timeout" && args.length) rest = dropOptions(args).slice(1);
		else if (name === "xargs" && args.length) rest = dropXargsOptions(args);
		else if (name === "direnv" && args[0] === "exec" && args.length >= 3) rest = args.slice(2);
		else if (name === "bun" && args[0] === "run" && programName(dropOptions(args.slice(1))[0] ?? "") === "quest")
			rest = dropOptions(args.slice(1));
		else if (name === "nix" && (args[0] === "develop" || args[0] === "shell")) {
			const at = args.findIndex((arg) => arg === "--command" || arg === "-c");
			if (at < 0 || args[at + 1] === undefined) break;
			rest = args.slice(at + 1);
		} else if (name === "nix-shell") {
			const at = args.indexOf("--run");
			if (at < 0 || args[at + 1] === undefined) break;
			rest = ["sh", "-c", args[at + 1]!];
		} else if (name === "quest") {
			const command = questCommand(args);
			options.quest?.(command);
			if (command[0] === "gate") {
				const next = gateCommand(command.slice(1));
				if (!next.length) break;
				rest = next;
			} else if (command[0] === "worktree" && command[1] === "run" && command[3] === "--" && command[4]) {
				worktree = command[2];
				rest = command.slice(4);
			} else break;
		} else if (name === "sh" && args[0] === "-c" && args[1] === SHIM_FIRST && args[3] !== undefined)
			rest = args.slice(3);
		else break;
		options.wrappers?.add(name);
	}
	return { argv: rest, worktree };
}

/** The first argument owned by the executable in `quest gate`. */
export function gateBoundary(args: string[], index: number): number {
	for (;;) {
		const arg = args[index];
		if (arg === "--root" || arg === "--metrics-out") index += 2;
		else if (arg?.startsWith("--root=") || arg?.startsWith("--metrics-out=")) index++;
		else return index;
	}
}

function gateCommand(args: string[]): string[] {
	const index = gateBoundary(args, 0);
	if (args[index] === "--") return args.slice(index + 1);
	return args[index]?.startsWith("-") ? [] : args.slice(index);
}

/** `args` past its leading options, where `-n`, `-s`, `-k`, `-u`, and `-C` take a value. */
function dropOptions(args: string[]): string[] {
	let i = 0;
	while (i < args.length && args[i]!.startsWith("-") && args[i] !== "-") {
		if (args[i] === "--") return args.slice(i + 1);
		i += /^(?:-[nskuC]|--unset|--chdir)$/.test(args[i]!) ? 2 : 1;
	}
	return args.slice(i);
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
