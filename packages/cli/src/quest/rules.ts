// The rules from `quest context` that a program can check, enforced on an
// agent's tool calls and turn ends by `quest hook` instead of read as prose.
// Each check judges only what the call or stop itself shows.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { type ScriptSyntax, type ShellSyntax, type SimpleCommand, simpleCommands } from "@kixel-ai/quest-core/command";
import { isReference, lines } from "@kixel-ai/quest-core/init";
import { maintainerDecision } from "@kixel-ai/quest-core/land-pick";
import {
	assigns,
	gateBoundary,
	programName,
	questCommand,
	shellScript,
	shellScriptSyntax,
	unwrap,
} from "@kixel-ai/quest-core/wrappers";
import { GitError, git as runGit } from "../sys/git";
import { checkoutRoot } from "../sys/path";
import { type CommandInput, namedText, STDIN_FILES } from "./command-input";
import { type Directory, enter, follow, isRelative, known, moves, readings } from "./directory";
import {
	apiGraphqlText,
	apiInput,
	externalGhWrite,
	externalOwner,
	externalQuestWrite,
	ghFields,
	ghHasOption,
	ghOptionValues,
	parseGhArguments,
	UNREADABLE_FILE,
} from "./github-writes";

/**
 * The prefix with which an agent attests that the user asked, in their own words, for a force-push, rebase, push to the default branch, single job log,
 * push past its hook, external GitHub write, global install, or clone into a temp directory.
 */
export const USER_ASKED = "QUEST_USER_ASKED=1";

/** The statement that attests the same in PowerShell, which has no assignment prefix, for the command right after it. */
export const POWERSHELL_USER_ASKED = "$env:QUEST_USER_ASKED = '1';";

/** How a command written in `syntax` attests that the user asked for it, as a denial tells the agent. */
const askedPrefix = (syntax: ShellSyntax) => `\`${syntax === "powershell" ? POWERSHELL_USER_ASKED : USER_ASKED}\``;

/** `RULES.ghJobLogs`, for a command written in `syntax`. */
const ghJobLogsRule = (syntax: ShellSyntax) =>
	`Fetching logs per job with \`gh run view --job\` (\`-j\`) and \`--log\` or \`--log-failed\` drains the shared GitHub REST quota. Download once with \`gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip\` and search locally, or use \`gh run view <run-id> --log-failed\`. Prefix with ${askedPrefix(syntax)} only if the user explicitly requested one job's log.`;

const NO_GLOBAL_INSTALL =
	"Never install packages globally with `apt`, `dnf`, `brew`, `npm -g`, `pip --user`, or `nix profile`.";

/** `globalInstall` as `quest hook` gives it, by whether the checkout's root has a `flake.nix`. */
export const GLOBAL_INSTALL = {
	flake: `${NO_GLOBAL_INSTALL} Use the repository's Nix dev shell, adding tools its builds need to the flake, or \`nix shell nixpkgs#<tool>\` for a one-off.`,
	other: `${NO_GLOBAL_INSTALL} Use the repository's local toolchain or environment, or ask the user before installing globally.`,
} as const;

/** Each checked rule, as `quest hook` gives it when denying a call that breaks it, but for `GLOBAL_INSTALL`. */
export const RULES = {
	refspec:
		"Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it. Where the Quest hook is installed, Claude Code and Codex rewrite a safe chained push of the current branch to its own name. Every other harness and unrewritten command must include the explicit refspec.",
	base: "Never push to the repository's default branch, by name or with `--all` or `--mirror`; push a feature branch and open a pull request instead.",
	rewrite:
		"Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.",
	noVerify: "Push without `--no-verify`, and fix what the pre-push hook reports instead.",
	pkill:
		"Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.",
	load: "Never load the host's CPU to reproduce a flake, as with `stress-ng` or `stress`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.",
	ghJobLogs: ghJobLogsRule("posix"),
	externalOrg:
		"Ask before writing GitHub issues or pull requests outside the checkout's `origin` owner and the `authorizedOrgs` in `$XDG_CONFIG_HOME/quest/config.json`.",
	landPick:
		"Use `quest pr land` for automatic landing. Only the user can authorize `--pick`, `--direct`, `--allow-unreviewed`, `gh pr merge`, `review accept --user-asked`, `pr hold --interrupt-queue`, or recording a maintainer decision (including settling AFK choices and posting `Maintainer decision:` comments).",
	ghBodyFile:
		"`gh` reads `--body-file <path>` from that file and ignores stdin, so a here-document or `<` beside it is lost and whatever the file held is posted. Pass `--body-file -` to post stdin, or drop the redirection to post the file.",
	ghPrEdit:
		"Do not rewrite a pull request body with `gh pr edit --body`, `--body-file`, `-b`, or `-F`: use `quest pr edit` so governance sections and concurrent edits are checked, or use `quest pr decide`, `quest pr caused-by`, or `quest pr ready` for their dedicated sections.",
	globalInstall: `${NO_GLOBAL_INSTALL} With a \`flake.nix\`, use its dev shell, adding tools builds need, or \`nix shell nixpkgs#<tool>\` for a one-off; otherwise use the repository's local toolchain, or ask the user first.`,
	tempClone:
		"Never clone into a system temp directory such as `/tmp` or `$TMPDIR`; put a throwaway clone under your checkout's `.tmp/`.",
	recommend:
		'In a question dialog, start or end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options, except a yes/no question of fact such as "Is the screen on?".',
	sleepPoll:
		"Do not poll with `sleep` or `Start-Sleep` for 5 seconds or more, or from a shell loop. Use a blocking command, `quest wait`, or background the long wait or gate and end the turn so the harness wakes you.",
} as const;

/**
 * The checked rules as a section of `quest context`, for an agent no hook
 * checks them for, such as one whose user never ran `quest setup`. The hook
 * leaves it out of the context it adds.
 */
export const CHECKED_CONTEXT = `## Checked\n\n${Object.values(RULES)
	.map((rule) => `- ${rule}`)
	.join("\n")}\n`;

/**
 * Whether the checkout holding `cwd` points its agents at `quest context`:
 * its root `AGENTS.md` or `CLAUDE.md` has Quest's reference line
 * (`isReference`). Found without running git, since every session waits on it.
 */
function usesQuest(cwd: string): boolean {
	return questRoot(cwd) !== null;
}

/** Whether the root agent instructions in `dir` hold Quest's reference line. */
export function referencesQuest(dir: string): boolean {
	return ["AGENTS.md", "CLAUDE.md"].some((name) => {
		try {
			return lines(readFileSync(join(dir, name), "utf8")).some(isReference);
		} catch {
			return false;
		}
	});
}

/** The root of the checkout holding `cwd` when it uses Quest, as `usesQuest` decides, or null. */
export function questRoot(cwd: string): string | null {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return referencesQuest(dir) ? dir : null;
		if (dirname(dir) === dir) return null;
	}
}

/**
 * The `CLAUDE_CODE_ENTRYPOINT` values of Claude Code sessions someone attends,
 * which keep their background commands across turns and wake when each ends.
 * Print mode (`sdk-cli`), the Agent SDK, and any other
 * entrypoint end with the turn.
 */
const ATTENDED = new Set(["cli", "claude-desktop", "claude-vscode", "t3-code"]);

/** Whether a Claude Code hook running in `env` belongs to a session someone attends (see `ATTENDED`). */
export function attended(env: NodeJS.ProcessEnv): boolean {
	return ATTENDED.has(env.CLAUDE_CODE_ENTRYPOINT ?? "");
}

/** The fields of a Claude Code `Stop` or `SubagentStop` hook's JSON input that `runningTasks` reads. */
export interface StopInput {
	hook_event_name: string;
	cwd: string;
	/** Stop: the session's transcript. */
	transcript_path?: string;
	/** SubagentStop: the subagent's own transcript; empty where Claude Code keeps none. */
	agent_transcript_path?: string;
	/** The session's background work still in flight, its subagents' included. */
	background_tasks?: { id: string; type: string; command?: string }[];
}

/**
 * The `quest gate <command>`, `quest test` (which gates its own tasks), and `quest wait` commands still running in the
 * background that the agent ending its turn started, in a repository that uses
 * Quest, for a turn whose background commands end with it, as a subagent's or a
 * headless session's do, so ending on one loses its result (a session someone
 * attends keeps them across turns and wakes when each ends). Admission can run
 * in the background. Claude Code lists the whole session's background work,
 * subagents' included, so a command counts as this agent's when its transcript
 * holds the ID Claude Code gave the command on backgrounding it (`ID: <id>`).
 * Without a transcript, every gated command counts, since losing one loses a
 * whole build, but no wait does, since another agent's could hold this one for
 * hours. Claude Code lists a command only while it runs, so a refusal lasts no
 * longer than the command. Input without the list, from a Claude Code older
 * than it, has none.
 */
export function runningTasks(input: StopInput): string[] {
	const running = (input.background_tasks ?? []).flatMap((task) => {
		if (task.type !== "shell" || typeof task.command !== "string") return [];
		const calls = questCalls(task.command);
		const gate = calls.some((call) => call[0] === "test" || (call[0] === "gate" && gateBoundary(call, 1) !== null));
		const blocking = calls.some((call) => {
			if (call[0] !== "wait") return false;
			const args = questCommand(call.slice(1));
			return args[args[0] === "--" ? 1 : 0] !== "decisions";
		});
		return gate || blocking ? [{ id: task.id, command: task.command, gate }] : [];
	});
	if (running.length === 0 || !usesQuest(input.cwd)) return [];
	const path = input.hook_event_name === "SubagentStop" ? input.agent_transcript_path : input.transcript_path;
	let transcript: string | undefined;
	try {
		transcript = path ? readFileSync(path, "utf8") : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return running
		.filter((task) => (transcript === undefined ? task.gate : transcript.includes(`ID: ${task.id}`)))
		.map((task) => task.command);
}

/**
 * The arguments, past its global options, of each `quest` a shell command line
 * runs, through wrappers, `bun run`, and `sh -c`, and the command a `quest gate`
 * runs in turn. Words are matched once the shell's quoting is removed, so a
 * quoted argument, such as a `grep` pattern, runs nothing.
 */
function questCalls(line: string, syntax: ScriptSyntax = "posix"): string[][] {
	const calls: string[][] = [];
	for (const simple of simpleCommands(line, syntax)) {
		const command = unwrap(simple.argv, { quest: (args) => calls.push(args) });
		const script = shellScript(command.argv);
		if (script !== undefined) calls.push(...questCalls(script, shellScriptSyntax(command.argv)));
	}
	return calls;
}

/** The mark on an option an agent recommends, at either end: Antigravity's own tool description puts it first. */
export const RECOMMENDED = /^\s*\(recommended\)|\(recommended\)\s*$/i;

/** An answer that reports what someone saw, not a choice. */
const OBSERVED = /^\s*(?:(yes|no)|not sure|unsure|(?:i )?don['’]?t know|can['’]?t tell)\b/i;
/** How a question of fact opens. */
const FACT = /^(?:did|does|is|are|was|were|has|have|do you (?:see|hear)|can you (?:see|hear))\b/i;
/** Words that make a yes/no question ask for approval or a preference, as in "Is it OK to merge?". */
const APPROVAL =
	/\b(?:ok|okay|fine|good|acceptable|worth|better|best|should|want|prefer|like|approved?|ready to|safe to|allowed)\b/i;

/** Whether a question only asks what is so, with yes and no among its answers, so recommending one would be nonsense. */
function factual(question: unknown, labels: readonly unknown[]): boolean {
	if (typeof question !== "string") return false;
	const answers = labels.map((label) => (typeof label === "string" ? OBSERVED.exec(label) : null));
	if (answers.includes(null)) return false;
	const said = new Set(answers.map((answer) => answer![1]?.toLowerCase()));
	// Context may come first, so only the last sentence is the question.
	const asked = question
		.trim()
		.split(/(?<=[.!?:])\s+/)
		.at(-1)!;
	return said.has("yes") && said.has("no") && FACT.test(asked) && !APPROVAL.test(asked);
}

/** Whether a question tool's input asks for a choice between two or more options without marking one recommended. */
function unrecommended(input: Record<string, unknown>): boolean {
	if (!Array.isArray(input.questions)) return false;
	return input.questions.some((asked: unknown) => {
		const { question, options } = (asked ?? {}) as { question?: unknown; options?: unknown };
		if (!Array.isArray(options) || options.length < 2) return false;
		const labels = options.map((option: unknown) =>
			typeof option === "string" ? option : (option as { label?: unknown } | null)?.label,
		);
		return !labels.some((label) => typeof label === "string" && RECOMMENDED.test(label)) && !factual(question, labels);
	});
}

/** The rules whose denial adds `asked`. */
const ASKABLE: ReadonlySet<Rule> = new Set<Rule>([
	"base",
	"rewrite",
	"noVerify",
	"externalOrg",
	"landPick",
	"globalInstall",
	"tempClone",
	"ghPrEdit",
	"sleepPoll",
]);

/** The way through a denial, for a command written in `syntax` that the user asked for. */
const asked = (syntax: ShellSyntax) =>
	` If the user asked for this in their own words, prefix the command with ${askedPrefix(syntax)}.`;

/** The rules that turn on the directory a command runs in, so refuse one whose directory is unknown. */
const BY_DIRECTORY: ReadonlySet<Rule> = new Set<Rule>(["base", "externalOrg", "landPick", "ghPrEdit", "tempClone"]);

/** What the denial of a `BY_DIRECTORY` rule adds when the line runs a command in an unknown directory. */
export const UNKNOWN_DIRECTORY =
	" Part of this line runs in a directory that cannot be told from it, which is refused as if it broke the rule: start the line with `cd` to the literal absolute path of a directory already there and `&&`, or name the target with `git -C <path>` or `gh --repo`.";

/** A tool call as Claude Code, Codex, and Antigravity hand it to a `PreToolUse` hook. */
export interface ToolCall {
	tool: string;
	input: Record<string, unknown>;
	/** The shell its command line is written for, as `callSyntax` tells; the tool's own when absent. */
	syntax?: ShellSyntax;
}

/**
 * The shell a call of `tool` writes its command line for. Codex names its shell `Bash` on every platform, but runs
 * PowerShell on native Windows.
 */
export function callSyntax(tool: string, codex = false, platform: NodeJS.Platform = process.platform): ShellSyntax {
	return tool === "PowerShell" || (platform === "win32" && (codex || tool === "run_command")) ? "powershell" : "posix";
}

/** A shell tool's command line, the shell it is written for, and the directory it starts in. */
interface ShellCall {
	line: string;
	syntax: ShellSyntax;
	start: string;
}

/** What a shell tool's `call` runs, or null for any other call. */
function shellCall({ tool, input, syntax = callSyntax(tool) }: ToolCall, cwd: string): ShellCall | null {
	// Claude Code's and Codex's shells, and Antigravity's, whose arguments are capitalized.
	const line =
		tool === "Bash" || tool === "PowerShell" ? input.command : tool === "run_command" ? input.CommandLine : undefined;
	if (typeof line !== "string") return null;
	// Antigravity's call can name a directory of its own.
	return { line, syntax, start: resolve(cwd, typeof input.Cwd === "string" ? input.Cwd : "") };
}

/**
 * The root of the first checkout using Quest that `call`, made from a directory `cwd` outside any, enters or names with
 * `cd`, `git -C`, or `quest --root` in a command line that runs `git`, `gh`, or `quest`, so `broken` judges it too, or
 * null. Found without running git, since every tool call waits on it.
 */
export function reachedRoot(call: ToolCall, cwd: string): string | null {
	const run = shellCall(call, cwd);
	if (run === null || !/git|gh|quest/i.test(run.line)) return null;
	const targets = { dirs: new Set([run.start]), runs: false };
	collectTargets(run.line, run.syntax, known(run.start), targets);
	if (!targets.runs) return null;
	for (const dir of targets.dirs) {
		const root = questRoot(dir);
		if (root !== null) return root;
	}
	return null;
}

/**
 * Add each directory `line`, run from `from`, enters or names to `targets`, and whether it runs `git`, `gh`, or `quest`.
 * One named counts even where the shell may not get there, as with Git Bash's `/c/` in PowerShell, so none is lost.
 */
function collectTargets(
	line: string,
	syntax: ScriptSyntax,
	from: Directory,
	targets: { dirs: Set<string>; runs: boolean },
) {
	const commands = simpleCommands(line, syntax);
	const places = follow(commands, syntax, from);
	for (const [index, simple] of commands.entries()) {
		const named: string[] = [];
		const { argv } = unwrap(simple.argv, {
			quest: (_, all) => {
				targets.runs = true;
				for (const [i, arg] of all.entries()) {
					if (arg === "--") break;
					const root = arg === "--root" ? all[i + 1] : /^--root=(.*)$/s.exec(arg)?.[1];
					if (root !== undefined) named.push(root);
				}
			},
		});
		const cwd = places[index]!;
		if (cwd.known) targets.dirs.add(cwd.path);
		const script = shellScript(argv);
		if (script !== undefined) collectTargets(script, shellScriptSyntax(argv), cwd, targets);
		const [name = "", ...args] = argv;
		const program = programName(name);
		if (moves(argv, syntax)) {
			named.push(...args.filter((arg) => !arg.startsWith("-")));
			// Alone, pwsh's `cd` goes home, where Windows PowerShell's stays.
			if (args.length === 0 && syntax === "powershell") named.push("~");
		} else if (program === "git") {
			targets.runs = true;
			const { cwd: worksIn } = gitDirectory(args, cwd, syntax);
			if (worksIn.known) targets.dirs.add(worksIn.path);
			named.push(...args.filter((_, i) => args[i - 1] === "-C"));
		} else if (program === "gh") targets.runs = true;
		for (const path of named) {
			const here = readings(cwd, path);
			// On Windows one whose drive, or directory on it, is unknown could be in that of any directory so far.
			const found =
				here.length > 0 || isRelative(path) ? here : [...targets.dirs].flatMap((dir) => readings(known(dir), path));
			for (const dir of found) targets.dirs.add(dir);
		}
	}
}

/**
 * The rules `call`, made from the directory `cwd`, breaks, each said once, in the order of `RULES`. `reached` is the
 * checkout a call from outside any works in (see `reachedRoot`), whose owner its GitHub writes may name.
 */
export function broken(
	call: ToolCall,
	cwd: string,
	reached?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const found = new Set<Rule>();
	const globalInstallDirs: Directory[] = [];
	const run = shellCall(call, cwd);
	const checks: Checks = {
		start: run?.start ?? cwd,
		external: externalOwner(reached ?? run?.start ?? cwd, env),
		globalInstallDirs,
		lost: false,
	};
	if (run !== null)
		shell(
			run.line,
			run.syntax,
			found,
			known(run.start),
			checks,
			env.GH_REPO,
			call.tool === "Bash" || call.tool === "PowerShell",
		);
	switch (call.tool) {
		// Claude Code's question dialog, Codex's, and Antigravity's.
		case "AskUserQuestion":
		case "request_user_input":
		case "request_user_input_async":
		case "ask_question":
			if (unrecommended(call.input)) found.add("recommend");
			break;
	}
	return (Object.keys(RULES) as Rule[])
		.filter((key) => found.has(key))
		.map((key) => {
			const syntax = run?.syntax ?? "posix";
			if (key === "ghJobLogs") return ghJobLogsRule(syntax);
			const rule =
				key === "globalInstall"
					? globalInstall(globalInstallDirs)
					: RULES[key] + (checks.lost && BY_DIRECTORY.has(key) ? UNKNOWN_DIRECTORY : "");
			return ASKABLE.has(key) ? rule + asked(syntax) : rule;
		});
}

type Rule = keyof typeof RULES;

/** Find a help option while skipping operands of command-line options that consume the next word. */
function hasOptionValueAwareHelp(
	args: readonly string[],
	wanted: readonly string[],
	values: ReadonlySet<string> = new Set(),
) {
	const options = new Set(wanted);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (options.has(arg)) return true;
		const long = /^(--[^=]+)(?:=.*)?$/.exec(arg)?.[1];
		if (long !== undefined) {
			if (values.has(long) && !arg.includes("=")) i++;
			continue;
		}
		if (values.has(arg)) i++;
	}
	return false;
}

/** The global-install denial for `dirs`, pointing at Nix only when every checkout has a `flake.nix`, and at either when one is unknown. */
function globalInstall(dirs: readonly Directory[]): string {
	const paths = dirs.flatMap((dir) => (dir.known ? [dir.path] : []));
	if (paths.length < dirs.length) return RULES.globalInstall;
	return paths.every((path) => existsSync(join(checkoutRoot(path), "flake.nix")))
		? GLOBAL_INSTALL.flake
		: GLOBAL_INSTALL.other;
}

/** What `shell` checks a command line with, and collects beside the rules it breaks. */
interface Checks {
	/** The directory the call starts in. */
	start: string;
	external: (owner: string) => boolean;
	globalInstallDirs: Directory[];
	/** Whether a `git`, `gh`, or `quest` on the line runs in an unknown directory. */
	lost: boolean;
	/** The names of files the lines around a script write. */
	written?: ReadonlySet<string>;
}

/**
 * Check each simple command in a shell command line run from `from`, following `sh -c` into its script, which inherits
 * `inherited`. A rule that turns on the repository, or a file named relative to the directory, refuses a command whose
 * directory is unknown (see `follow`).
 */
function shell(
	line: string,
	syntax: ScriptSyntax,
	found: Set<Rule>,
	from: Directory,
	checks: Checks,
	ghRepo: string | undefined,
	rewriteChained: boolean,
	inherited?: boolean,
) {
	const { start, external, globalInstallDirs } = checks;
	// Only a call's own command line can hold a push that `pinPush` reads, never a script's inside it.
	const pinned = inherited === undefined && syntax !== "cmd" ? pins(line, syntax, from, rewriteChained) : null;
	// PowerShell's statement attesting that the user asked for the command right after it.
	let attested: SimpleCommand | null = null;
	const commands = simpleCommands(line, syntax);
	const places = follow(commands, syntax, from);
	const written = new Set<string>(checks.written);
	for (const { writes = [] } of commands) for (const file of writes) written.add(basename(file));
	for (const [index, simple] of commands.entries()) {
		const env = new Set<string>();
		// A substitution's commands are listed before the command holding it, which the statement is for.
		const substituted = attested !== null && simple.depth > attested.depth;
		if (attested !== null && attested.depth === simple.depth) env.add(USER_ASKED);
		if (!substituted) attested = null;
		if (syntax === "powershell" && runsNothing(simple.argv)) {
			if (!substituted && attests(simple.argv)) attested = simple;
			if (/^\$\{?env:GH_REPO\}?$/i.test(simple.argv[0]!)) ghRepo = simple.argv[2];
			// An assignment moves no later command.
			continue;
		}
		const wrappers = new Set<string>();
		const quests: string[][] = [];
		const { argv } = unwrap(simple.argv, {
			wrappers,
			quest: (args) => quests.push(args),
			// PowerShell runs `NAME=value` as a program, so it attests nothing there.
			...(syntax === "posix" && { env }),
		});
		const cwd = places[index]!;
		const input: CommandInput = { dir: cwd, stdin: simple.stdin, line, written };
		let target = ghRepo;
		for (const word of env) if (word.startsWith("GH_REPO=")) target = word.slice("GH_REPO=".length);
		if (argv[0] === "export") {
			for (const word of argv.slice(1)) if (word.startsWith("GH_REPO=")) ghRepo = word.slice("GH_REPO=".length);
		}
		// A command's own assignment, whatever its value, replaces what it inherits.
		const own = [...env].filter((word) => word.startsWith("QUEST_USER_ASKED=")).at(-1);
		const asked = own === undefined ? inherited === true : own === USER_ASKED;
		if (!cwd.known && (quests.length > 0 || programName(argv[0] ?? "") === "gh")) checks.lost = true;
		if (!asked && quests.some((args) => externalQuestWrite(args, external))) found.add("externalOrg");
		if (!asked && quests.some((args) => questLandPick(args, input))) found.add("landPick");
		if (
			!asked &&
			(commandSleep(argv, syntax) ||
				(simple.blocks.some(({ kind }) => kind === "loop") && sleepInvocation(argv, syntax)))
		)
			found.add("sleepPoll");
		const script = shellScript(argv);
		if (script !== undefined) {
			const nested = { ...checks, written };
			shell(script, shellScriptSyntax(argv), found, cwd, nested, target, rewriteChained, asked);
			if (nested.lost) checks.lost = true;
			continue;
		}
		const [name, ...args] = argv;
		if (name === undefined) continue;
		const program = programName(name);
		const help = (...flags: string[]) =>
			program === "gh"
				? ghHasOption(args, ["--help", "-h", ...flags])
				: hasOptionValueAwareHelp(args, ["--help", "-h", ...flags]);
		if (["pkill", "killall"].includes(program)) {
			if (!help()) found.add("pkill");
		} else if (["stress", "stress-ng"].includes(program)) {
			if (!help("--version", "-V")) found.add("load");
		} else if (program === "gh") {
			if (help()) continue;
			if (!asked && externalGhWrite(args, cwd, target, external, input)) found.add("externalOrg");
			if (!asked && ghJobLogs(args)) found.add("ghJobLogs");
			if (!asked && ghLandPick(args, input)) found.add("landPick");
			// `xargs` reads the redirected stdin itself, for arguments.
			const directPrEdit = ghPrEdit(args, input);
			if (!wrappers.has("xargs") && ghIgnoresStdin(args, simple.stdin) && (asked || !directPrEdit))
				found.add("ghBodyFile");
			if (!asked && directPrEdit) found.add("ghPrEdit");
			if (!asked && args[0] === "repo" && args[1] === "clone" && clonesToTemp(args.slice(2), cwd, start))
				found.add("tempClone");
		} else if (program === "git") {
			git(args, asked, found, cwd, syntax, checks, simple.depth === 0 ? pinned?.branches.get(simple.start) : undefined);
		} else if (!asked && !help() && installsGlobally(program, args)) {
			found.add("globalInstall");
			globalInstallDirs.push(cwd);
		}
	}
}

/**
 * Whether PowerShell words run nothing themselves: one word assigned, such as `$env:NAME = 'value'`, or the assignment
 * or cast before a command read apart from it, as in `$out += & git push` and `[void](git push)`. A string joined to
 * the value with `+` reads as more words.
 */
function runsNothing(argv: string[]): boolean {
	if (argv.length === 1) return /^\[[\w.[\]]+\]$/.test(argv[0]!);
	if (!assigns(argv)) return false;
	return argv.length <= 3 || (argv.length === 4 && argv[3]!.startsWith("+"));
}

/** Whether a PowerShell assignment is `POWERSHELL_USER_ASKED`; Windows ignores a variable's case. */
function attests(argv: string[]): boolean {
	const [variable, operator, value] = argv;
	return (
		argv.length === 3 &&
		operator === "=" &&
		/^(?:\$env:QUEST_USER_ASKED|\$\{env:QUEST_USER_ASKED\})$/i.test(variable!) &&
		value === "1"
	);
}

/** Options of the package managers below that take the next word and can precede a subcommand. */
const INSTALL_VALUE_OPTIONS = new Set(
	`-c -C -j -o -t -w -x --cache --config --config-file --disablerepo --enablerepo --experimental-features
	--extra-experimental-features --location --max-jobs --prefix --profile --registry --repo --setopt
	--target-release --workspace`.split(/\s+/),
);

/** A package manager's `args` from its first word that is neither an option nor an option's value. */
function pastOptions(program: string, args: string[]): string[] {
	let i = 0;
	while (args[i]?.startsWith("-")) {
		// Nix's `--option` takes a name and a value, and apt's one word.
		if (args[i] === "--option") i += program === "nix" ? 3 : 2;
		else i += INSTALL_VALUE_OPTIONS.has(args[i]!) ? 2 : 1;
	}
	return args.slice(i);
}

/** Whether a package manager's command installs or upgrades packages outside any repository. */
function installsGlobally(program: string, args: string[]): boolean {
	if (/^python[\d.]*$/.test(program) && args[0] === "-m" && args[1] === "pip")
		return installsGlobally("pip", args.slice(2));
	const [sub = "", ...rest] = pastOptions(program, args);
	switch (program) {
		case "apt":
		case "apt-get":
			return ["install", "upgrade", "dist-upgrade", "full-upgrade"].includes(sub);
		case "dnf":
			return ["install", "upgrade"].includes(sub);
		case "brew":
			return ["install", "reinstall", "upgrade"].includes(sub);
		case "npm": {
			const global = args.some(
				(arg, i) =>
					["-g", "--global", "--location=global"].includes(arg) || (arg === "--location" && args[i + 1] === "global"),
			);
			return global && ["install", "i", "add"].includes(sub);
		}
		case "pip":
		case "pip3":
			return sub === "install" && rest.includes("--user");
		case "nix":
			return sub === "profile" && ["install", "add", "upgrade"].includes(pastOptions(program, rest)[0] ?? "");
	}
	return false;
}

/**
 * A system temp directory, or a path in one, by its usual paths or the variables naming it. PowerShell's may be
 * followed by anything, since a POSIX shell drops an unquoted backslash.
 */
const TEMP =
	/^(\/(private\/|var\/)?tmp(\/|$)|\$(TMPDIR|TEMP|TMP)(\/|$)|\$\{(TMPDIR|TEMP|TMP)(:?-[^}]*)?\}|%(TEMP|TMP)%|(?i:\$\{?env:(TEMP|TMP)))/;

/**
 * `path` as a shell in `cwd` reads it, with `/` separators, where an absolute path, a variable, `~`, or a drive starts
 * afresh.
 */
function within(cwd: string, path: string): string {
	const [from, to] = [cwd, path].map((dir) => dir.replaceAll("\\", "/")) as [string, string];
	const joined = from === "" || /^([/$%~]|[A-Za-z]:)/.test(to) ? to : `${from}/${to}`;
	// Normalizing would make a Windows share's `\\server` a directory on the current drive.
	const share = joined === to ? path.startsWith("\\\\") : from.startsWith("//");
	return (share ? "/" : "") + posix.normalize(joined);
}

/** `git clone` and `gh repo clone` options that take the next word. */
const CLONE_VALUE_OPTIONS = new Set(
	`-b -c -j -o -u --branch --bundle-uri --config --depth --filter --jobs --origin --ref-format --reference
	--reference-if-able --revision --separate-git-dir --server-option --shallow-exclude --shallow-since --template
	--upload-pack --upstream-remote-name`.split(/\s+/),
);

/** Whether the clone `args` describe, run in `cwd` by a call that starts in `start`, lands in a system temp directory. */
function clonesToTemp(args: string[], cwd: Directory, start: string): boolean {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (CLONE_VALUE_OPTIONS.has(args[i]!)) i++;
		else if (!args[i]!.startsWith("-")) positionals.push(args[i]!);
	}
	const [source, destination = "."] = positionals;
	if (source === undefined) return false;
	if (!isRelative(destination)) return TEMP.test(within("", destination)) || inWindowsTemp(cwd, destination);
	if (!cwd.known) return true;
	// A call already working in a temp directory may clone beside its work.
	const entered = relative(start, cwd.path);
	if (!/^\.\.(?:[\\/]|$)/.test(entered) && !isAbsolute(entered)) return TEMP.test(within(entered, destination));
	return TEMP.test(within(cwd.path, destination)) || inWindowsTemp(cwd, destination);
}

/**
 * Whether `path` in `cwd` is in Windows' temp directory, which is under the user's own rather than at a `TEMP` path. One
 * whose drive, or directory on it, is unknown could be in the temp directory's.
 */
function inWindowsTemp(cwd: Directory, path: string): boolean {
	// As `TEMP` does, take a home directory for none.
	if (process.platform !== "win32" || path.startsWith("~")) return false;
	const here = readings(cwd, path);
	return (here.length > 0 ? here : readings(known(tmpdir()), path)).some((to) => {
		// Only what is there resolves to one spelling, of short names, case, and links.
		while (!existsSync(to) && dirname(to) !== to) to = dirname(to);
		return `${canonicalPath(to)}/`.startsWith(`${canonicalPath(tmpdir())}/`);
	});
}

function ghJobLogs(args: string[]): boolean {
	const [group, command] = parseGhArguments(args).words;
	return (
		group === "run" &&
		command === "view" &&
		ghHasOption(args, ["--job", "-j"]) &&
		ghHasOption(args, ["--log", "--log-failed"])
	);
}

/** Whether a Quest command exercises a maintainer override or posts a maintainer decision. */
function questLandPick(args: string[], input: CommandInput): boolean {
	const [group, ...tail] = args;
	const [command, ...rest] = questCommand(tail);
	if (rest.includes("--help") || rest.includes("-h")) return false;
	if (group === "review") return command === "accept" && rest.includes("--user-asked");
	if (group !== "pr") return false;
	if (command === "land") return rest.some((arg) => ["--pick", "--direct", "--allow-unreviewed"].includes(arg));
	if (command === "hold") return rest.includes("--interrupt-queue");
	if (command === "decide") {
		if (rest.some((arg) => /^--settle(?:=|$)/.test(arg))) return settlesAsMaintainer(rest);
		if (rest.includes("--settle-afk")) return rest.some((arg) => /^--index(?:=|$)/.test(arg));
		return optionValues(rest, /^--by$/, /^--by=(.*)$/).includes("maintainer");
	}
	if (command !== "comment") return false;
	const operands = rest.filter((_, i) => !/^(?:-b|--body)$/.test(rest[i - 1] ?? ""));
	return postsDecision(rest, optionValues(operands, /^(?:-F|--body-file)$/, /^(?:-F=?|--body-file=)(.+)$/s), input);
}

/** Whether `quest pr decide --settle` with these arguments settles a decision as the maintainer, rather than listing them. */
function settlesAsMaintainer(args: string[]): boolean {
	let by = "maintainer";
	let names = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--by") by = args[++i] ?? by;
		else if (arg.startsWith("--by=")) by = arg.slice("--by=".length);
		else if (arg === "--text" || arg === "--index") i++;
		else if (arg.startsWith("--settle=")) names = true;
		// Whatever follows names a decision to the command, even one the shell has yet to expand.
		else if (arg === "--settle" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) names = true;
	}
	// A list needs the flag itself, not the value of another option.
	const lists = args.some((arg, i) => arg === "--settle" && args[i - 1] !== "--text" && args[i - 1] !== "--by");
	return by === "maintainer" && (names || !lists);
}

function graphqlEndpoint(arg: string): boolean {
	return /^(?:https:\/\/api\.github\.com)?\/?graphql(?:[/?]|$)/i.test(arg);
}

function apiInputBody(args: string[], input: CommandInput): boolean {
	const { stdin, line } = input;
	const file = ghOptionValues(args, ["--input"])[0];
	if (file === undefined) return ghHasOption(args, ["--input"]);
	if (stdin === "text") {
		// Here-documents and here-strings are represented by the complete shell line,
		// not their expanded stdin text. A body key is enough to deny the edit. An
		// unresolved here-string expansion could contain one, so deny that too.
		return /\bbody(?:\[\])?\b/i.test(line) || /<<<\s*(?:["'][^"']*\$|\$\{?\w+)/.test(line);
	}
	const text = STDIN_FILES.has(file) && stdin === undefined ? null : apiInput(file, input);
	if (text === null) return true;
	try {
		const value = JSON.parse(text);
		return (
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			Object.keys(value).some((name) => /^body(?:\[\])?$/i.test(name))
		);
	} catch {
		return true;
	}
}

/** Whether a raw API call names the REST endpoint and method in `kind`. */
function apiRestMutation(args: string[], kind: "merge" | "body", input: CommandInput): boolean {
	const parsed = parseGhArguments(args);
	const path = parsed.words[1];
	const method = (parsed.method ?? (parsed.hasBody ? "POST" : "GET")).toUpperCase();
	if (path === undefined) return false;
	if (kind === "merge")
		return (
			/^(?:https:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?(?:\?.*)?$/i.test(path) &&
			method === "PUT"
		);
	if (method !== "PATCH") return false;
	if (/^(?:https:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/?(?:\?.*)?$/i.test(path)) return true;
	if (!/^(?:https:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/issues\/[^/]+\/?(?:\?.*)?$/i.test(path)) return false;
	return parsed.fields.some(({ name }) => /^body(?:\[\])?$/i.test(name)) || apiInputBody(args, input);
}

/** Whether a raw GraphQL call contains one of the protected mutation names. */
function apiGraphqlMutation(args: string[], names: readonly string[], input: CommandInput): boolean {
	return (
		args.some(graphqlEndpoint) &&
		apiGraphqlText(args, input).some(
			(text) => text === UNREADABLE_FILE || names.some((name) => new RegExp(`\\b${name}\\b`).test(text)),
		)
	);
}

/** Whether `--disable-auto` is a real merge flag, rather than another option's value. */
function mergeDisableAuto(args: string[]): boolean {
	return ghHasOption(args, ["--disable-auto"]);
}

/** Whether gh merges a PR or posts a maintainer decision. */
function ghLandPick(args: string[], input: CommandInput): boolean {
	const [group, command] = parseGhArguments(args).words;
	if (group === "pr" && command === "merge") return !mergeDisableAuto(args);
	if (group === "api") {
		if (apiRestMutation(args, "merge", input)) return true;
		if (apiGraphqlMutation(args, ["mergePullRequest", "enablePullRequestAutoMerge"], input)) return true;
	}
	const comments =
		group === "api"
			? args.some((arg) => /(?:^|\/)comments(?:[/?]|$)/.test(arg)) || args.some(graphqlEndpoint)
			: (group === "pr" || group === "issue") && command === "comment";
	if (!comments) return false;
	const files = ghOptionValues(args, group === "api" ? ["--input"] : ["--body-file", "-F"]);
	return args.some((arg) => arg.startsWith("query=") && writtenDecision(arg)) || postsDecision(args, files, input);
}

/** A quoted string or the first line of a here-document may supply the body. */
const writtenDecision = (text: string): boolean => {
	if (text.split(/["']/).some((part) => maintainerDecision(part.split(/\r?\n/, 1)[0] ?? ""))) return true;
	const blockStrings = text.split('"""');
	for (let i = 1; i < blockStrings.length; i += 2)
		if (maintainerDecision(blockStrings[i]!.trimStart().split(/\r?\n/, 1)[0] ?? "")) return true;
	const lines = text.split(/\r?\n/);
	return lines.some((part, index) => {
		const opener = lines[index - 1] ?? "";
		if (index === 0 || !/<<-?\s*["']?[^"'\s]+["']?/.test(opener)) return false;
		return maintainerDecision(/<<-/.test(opener) ? part.replace(/^\t+/, "") : part);
	});
};

/** Whether a complete body, including JSON supplied to `gh api --input`, opens with a maintainer decision. */
const commentDecision = (text: string): boolean => {
	if (!text.trimStart().startsWith("{")) return maintainerDecision(text);
	try {
		const hasDecision = (value: unknown, key?: string): boolean =>
			typeof value === "string"
				? key === "query"
					? writtenDecision(value)
					: maintainerDecision(value)
				: Array.isArray(value)
					? value.some((item) => hasDecision(item))
					: typeof value === "object" && value !== null
						? Object.entries(value).some(([name, item]) => hasDecision(item, name))
						: false;
		return hasDecision(JSON.parse(text));
	} catch {
		return writtenDecision(text);
	}
};

/** Whether a command posts a maintainer decision: in `args`, in a body file of `bodyFiles`, or in what stdin gives it. */
function postsDecision(args: string[], bodyFiles: string[], input: CommandInput): boolean {
	const { stdin, line } = input;
	const field = /^(?:-[a-zA-Z]|--[a-z-]+=)?(?:body=)?/;
	if (args.some((arg) => maintainerDecision(arg.replace(field, "")))) return true;
	const files = [...bodyFiles];
	const queryFiles = new Set<string>();
	for (const { name, value, typed } of ghFields(args)) {
		if (value.startsWith("@") && typed && (name === "body" || args.some(graphqlEndpoint))) {
			files.push(value.slice(1));
			if (name === "query") queryFiles.add(value.slice(1));
		} else if (name === "query" ? writtenDecision(value) : maintainerDecision(value)) return true;
	}
	const readsStdin = files.some((file) => STDIN_FILES.has(file));
	if ((stdin === "text" || readsStdin) && writtenDecision(line)) return true;
	const redirected = typeof stdin === "object" && !STDIN_FILES.has(stdin.file) ? stdin.file : undefined;
	return [...files.filter((file) => !STDIN_FILES.has(file)), ...(redirected === undefined ? [] : [redirected])].some(
		(file) => {
			// GitHub takes no comment that is empty or over the limit.
			const text = namedText(file, input, "");
			// A file the hook cannot read could hold a decision, but not when `gh` ignores the stdin it comes from, which
			// has a rule of its own.
			if (text === null)
				return !(["pr", "issue"].includes(args[0]!) && args[1] === "comment" && ghIgnoresStdin(args, stdin));
			const query =
				queryFiles.has(file) || (file === redirected && [...queryFiles].some((name) => STDIN_FILES.has(name)));
			// `gh api --input` reads JSON.
			return query ? writtenDecision(text) : commentDecision(text);
		},
	);
}

/** The values of the option `flag` matches alone, or `joined` captures with its value attached, in `args`. */
function optionValues(args: string[], flag: RegExp, joined: RegExp): string[] {
	return args.flatMap((arg, i) => {
		if (flag.test(arg)) return args[i + 1] === undefined ? [] : [args[i + 1]!];
		const value = joined.exec(arg)?.[1];
		return value === undefined ? [] : [value];
	});
}

/** Whether a `gh pr` or `gh issue` command reads its body from a file while a redirection gives it text on stdin. */
function ghIgnoresStdin(args: string[], stdin: SimpleCommand["stdin"]): boolean {
	// Redirecting from `/dev/null` closes stdin on purpose and loses nothing.
	if (stdin === undefined || (stdin !== "text" && stdin.file === "/dev/null")) return false;
	const [group] = parseGhArguments(args).words;
	const file = ghOptionValues(args, ["--body-file", "-F"]).at(-1);
	// Elsewhere `-F` is another option, such as `gh api`'s field.
	if (group !== "pr" && group !== "issue") return false;
	return file !== undefined && !["-", "/dev/stdin", "/dev/fd/0"].includes(file);
}

/** Whether a PR body edit bypasses Quest's governance checks. */
function ghPrEdit(args: string[], input: CommandInput): boolean {
	const positions = parseGhArguments(args).words;
	if (positions[0] === "api") {
		return apiRestMutation(args, "body", input) || apiGraphqlMutation(args, ["updatePullRequest"], input);
	}
	if (positions[0] !== "pr" || positions[1] !== "edit") return false;
	return ghHasOption(args, ["--body", "--body-file", "-b", "-F"]);
}

/** Options of `git` itself that take the next word. */
const GIT_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--exec-path",
	"--config-env",
]);

/** Where `git argv`, run in `cwd` by the shell reading `syntax`, works once its `-C` options apply, and its arguments from the subcommand on. */
function gitDirectory(argv: string[], cwd: Directory, syntax: ScriptSyntax): { cwd: Directory; rest: string[] } {
	let i = 0;
	while (i < argv.length && argv[i]!.startsWith("-")) {
		const option = argv[i]!;
		if (option === "-C" && argv[i + 1] !== undefined) cwd = enter(cwd, argv[i + 1]!, syntax, true);
		else if (option.startsWith("-C") && option.length > 2) cwd = enter(cwd, option.slice(2), syntax, true);
		i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
	}
	return { cwd, rest: argv.slice(i) };
}

/** Check `git argv`, run in `from`, where `pinned` is the branch `pinPush` names for a push that names none. */
function git(
	argv: string[],
	asked: boolean,
	found: Set<Rule>,
	from: Directory,
	syntax: ScriptSyntax,
	checks: Checks,
	pinned: string | undefined,
) {
	const { cwd, rest } = gitDirectory(argv, from, syntax);
	if (!cwd.known) checks.lost = true;
	const [sub, ...args] = rest;
	// Help is an option, never a value passed to `--push-option` or another value-taking flag.
	if (hasOptionValueAwareHelp(argv, ["--help", "-h"], PUSH_VALUE_OPTIONS)) return;
	if (sub === "push") {
		push(args, asked, found, cwd, pinned);
	} else if (sub === "clone") {
		if (!asked && clonesToTemp(args, cwd, checks.start)) found.add("tempClone");
	} else if (sub === "rebase") {
		if (!asked && !args.some((arg) => ["--abort", "--quit", "--show-current-patch"].includes(arg)))
			found.add("rewrite");
	} else if (sub === "pull") {
		const rebase = args.some((arg) => /^(-r|--rebase(=(true|merges|interactive|i))?)$/.test(arg));
		if (rebase && !asked) found.add("rewrite");
	}
}

/** `git push` options that take the next word. */
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function push(args: string[], asked: boolean, found: Set<Rule>, dir: Directory, pinned: string | undefined) {
	const positionals: string[] = [];
	const flags: string[] = [];
	let repo = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") positionals.push(...args.slice(i + 1));
		if (arg === "--") break;
		if (arg === "--repo" || arg.startsWith("--repo=")) repo = true;
		if (PUSH_VALUE_OPTIONS.has(arg)) i++;
		else if (arg.startsWith("-")) flags.push(arg);
		else positionals.push(arg);
	}
	// `--repo` names the remote, so every positional is a refspec.
	const refspecs = repo ? positionals : positionals.slice(1);
	const forced =
		refspecs.some((spec) => spec.startsWith("+")) ||
		flags.some((flag) => /^(--force|--force-with-lease(=.*)?|--mirror|-[a-zA-Z]*f[a-zA-Z]*)$/.test(flag));
	if (forced && !asked) found.add("rewrite");
	// `-n` is `--dry-run` here, unlike `git commit`'s.
	if (flags.includes("--no-verify") && !asked) found.add("noVerify");
	const deleting = flags.some((flag) => flag === "--delete" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(flag));
	const whole = flags.some((flag) => ["--all", "--branches", "--mirror"].includes(flag));
	// `--tags` pushes every tag beside any refspecs given, which still need a `:`.
	const tagsOnly = flags.includes("--tags") && refspecs.length === 0;
	const implicit = refspecs.length === 0 || refspecs.some((spec) => !spec.includes(":"));
	if (!whole && !deleting && !tagsOnly && implicit && pinned === undefined) found.add("refspec");
	if (asked) return;
	const targets = refspecs.map((spec) => spec.replace(/^\+/, "").replace(/^[^:]*:/, ""));
	if (pinned !== undefined) targets.push(pinned);
	// Asking git for the default branch is worth it only when a target could be one. `:` alone pushes every
	// branch both sides have.
	if (whole || targets.includes("")) found.add("base");
	else if (targets.length > 0) {
		if (!dir.known) return found.add("base");
		const base = defaultBranch(dir.path);
		if (targets.some((target) => targetsBranch(target, base))) found.add("base");
	}
}

/** Whether a refspec's `target`, in which one `*` can stand for any text, takes in `branch`. */
function targetsBranch(target: string, branch: string): boolean {
	const ref = `refs/heads/${branch}`;
	const full = target.startsWith("refs/") ? target : `refs/heads/${target.replace(/^heads\//, "")}`;
	const [before, after] = full.split("*");
	if (after === undefined) return full === ref;
	return ref.length >= before!.length + after.length && ref.startsWith(before!) && ref.endsWith(after);
}

function canonicalPath(path: string): string {
	const normalize = (value: string) => {
		const result = value.replaceAll("\\", "/");
		return process.platform === "win32" ? result.toLowerCase() : result;
	};
	try {
		return normalize(realpathSync.native(path));
	} catch {
		return normalize(resolve(path));
	}
}

/** What git prints for `args` in `dir`, or "" when it fails, as outside a repository or on a detached HEAD. */
function gitOutput(dir: string, args: string[]): string {
	try {
		return runGit(dir, args);
	} catch (error) {
		if (error instanceof GitError) return "";
		throw error;
	}
}

/** The default branch of the repository at `dir`, as its clone of `origin` recorded it, or `main`. */
function defaultBranch(dir: string): string {
	return (
		gitOutput(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).replace(/^refs\/remotes\/origin\//, "") ||
		"main"
	);
}

/** The branch each rewritten `git push` sends, by where the push starts, and the command line naming them all. */
interface Pins {
	branches: Map<number, string>;
	command: string;
}

/** Whether a parsed command invokes a long sleep. Loop membership is supplied by the command parser. */
function commandSleep(argv: string[], syntax: ScriptSyntax): boolean {
	const program = programName(argv[0] ?? "");
	if (syntax === "posix" ? program !== "sleep" : !["start-sleep", "sleep"].includes(program)) return false;
	const args = argv.slice(1);
	if (syntax === "posix") {
		let total = 0;
		for (const arg of args) {
			if (/^infinity$/i.test(arg)) return true;
			const match = /^(\d*(?:\.\d+)?)([smhd]?)$/i.exec(arg);
			if (!match) return false;
			total += Number(match[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2]!.toLowerCase()] ?? 0);
		}
		return total >= 5;
	}
	let positional = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const parameter = /^-([a-z]+)(?::(.*))?$/i.exec(arg);
		const name = parameter?.[1]?.toLowerCase();
		const value = parameter?.[2] ?? args[++i] ?? "";
		if (name !== undefined && ("seconds".startsWith(name) || name === "s")) return Number(value) >= 5;
		if (name !== undefined && ("milliseconds".startsWith(name) || name === "ms" || name === "m"))
			return Number(value) >= 5000;
		if (name !== undefined && "duration".startsWith(name)) {
			const time = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
			if (time) return Number(time[1] ?? 0) * 3600 + Number(time[2]) * 60 + Number(time[3]) >= 5;
			if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) >= 5;
			return true;
		}
		if (!arg.startsWith("-") && !positional) {
			positional = true;
			if (Number(arg) >= 5) return true;
		}
	}
	return false;
}

function sleepInvocation(argv: string[], syntax: ScriptSyntax): boolean {
	const program = programName(argv[0] ?? "");
	return syntax === "powershell" ? ["start-sleep", "sleep"].includes(program) : program === "sleep";
}

/** `git push` options that take no value and change no target. */
const PLAIN_PUSH_OPTIONS = new Set(
	`-u --set-upstream -q --quiet -v --verbose -n --dry-run --porcelain --progress --no-progress --atomic
	--follow-tags --no-follow-tags --no-verify`.split(/\s+/),
);

/** A remote or branch name any shell reads as written. */
const PLAIN_WORD = /^[\w./:@+-]+$/;

/**
 * The command line `line`, written in `syntax` and run from `cwd`, with an explicit refspec in each top-level `git push`
 * that names no more than a remote and a branch, and the first branch so pushed; or null when there is none to rewrite.
 * Each must run in a known directory whose configuration sends the branch to its own name: a branch tracking one of
 * another name is left alone, since its own could make a stray remote branch. Without `chained`, only a push of the
 * current branch that starts the line counts.
 */
export function pinPush(
	line: string,
	cwd: string,
	syntax: ShellSyntax = "posix",
	chained = true,
): { branch: string; command: string } | null {
	const found = pins(line, syntax, known(cwd), chained);
	return found && { branch: found.branches.values().next().value!, command: found.command };
}

function pins(line: string, syntax: ShellSyntax, from: Directory, chained: boolean): Pins | null {
	const commands = simpleCommands(line, syntax);
	const places = follow(commands, syntax, from);
	const pushes: { start: number; end: number; text: string; branch: string }[] = [];
	// Whether the commands so far leave the branch checked out, the repository git finds, and every tag as they were.
	let headKept = true;
	let repositoryKept = true;
	let tagsKept = true;
	let first: number | undefined;
	for (const [index, { argv, start, end, depth, blocks }] of commands.entries()) {
		if (depth > 0) continue;
		const cwd = places[index]!;
		first ??= start;
		const at = argv.findIndex((word) => !(syntax === "posix" ? /^QUEST_\w+=/.test(word) : word === "&"));
		const [name = "", ...args] = argv.slice(Math.max(at, 0));
		const program = programName(name);
		if (program === "git" && args[0] === "push") {
			const text = line.slice(start, end);
			const pushed = /^.*?\bpush(?=\s)|^.*\bpush$/i.exec(text)?.[0];
			// A push in a loop or a function can run after a later command checks out another branch.
			if (blocks.some(({ kind }) => ["subshell", "loop", "later"].includes(kind))) continue;
			// A continuation or a redirection among the arguments leaves the text unlike what git gets.
			if (pushed === undefined || /[<>]|[\\`]\r?\n|\$'/.test(text)) continue;
			if (!cwd.known || !repositoryKept) continue;
			const pin = pinCandidate(args.slice(1), cwd.path, headKept, chained, tagsKept);
			if (pin !== null) pushes.push({ start, end, text: `${pushed} ${pin.args.join(" ")}`, branch: pin.branch });
			continue;
		}
		if (moves(unwrap(argv).argv, syntax)) continue;
		if (argv.some((word) => /^(?:\$env:)?(?:GH_REPO|GIT_DIR|GIT_WORK_TREE|PWD)(?:=|$)/i.test(word)))
			repositoryKept = false;
		if (!safePrefix(argv, syntax)) headKept = false;
		if (program === "git" && args[0] === "tag") tagsKept = false;
	}
	if (pushes.length === 0 || (!chained && (pushes.length > 1 || pushes[0]!.start !== first))) return null;
	return {
		branches: new Map(pushes.map(({ start, branch }) => [start, branch])),
		command: pushes.reduceRight((text, push) => text.slice(0, push.start) + push.text + text.slice(push.end), line),
	};
}

function safePrefix(argv: string[], syntax: ShellSyntax): boolean {
	if (argv.some((word) => word.includes("\0"))) return false;
	let index = 0;
	if (syntax === "posix") {
		while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index] ?? "")) {
			if (!/^QUEST_\w+=/.test(argv[index]!)) return false;
			index++;
		}
	}
	if (index === argv.length) return true;
	const [name, ...args] = argv.slice(index);
	const program = programName(name ?? "");
	if (program === "echo" || program === "true") return true;
	if (syntax === "powershell" && runsNothing(argv))
		return attests(argv) || /^\$\{?env:QUEST_\w+\}?$/i.test(argv[0] ?? "");
	if (program === "quest") return args[0] === "check";
	if (program !== "git") return false;
	return ["add", "rm", "commit", "status", "diff", "fetch"].includes(args[0] ?? "");
}

/**
 * The branch `git push args` sends from `dir`, and its arguments with that branch's refspec, or null when it may send
 * another, or a tag. Only while `headKept` is the branch now checked out the one pushed, only when `chained` may another
 * be named, and only while `tagsKept` can a name be told to be no tag's.
 */
function pinCandidate(
	args: string[],
	dir: string,
	headKept: boolean,
	chained: boolean,
	tagsKept: boolean,
): { branch: string; args: string[] } | null {
	const options: string[] = [];
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("-")) {
			if (!PLAIN_PUSH_OPTIONS.has(arg)) return null;
			options.push(arg);
		} else positionals.push(arg);
	}
	if (positionals.length > 2 || positionals.some((arg) => !PLAIN_WORD.test(arg))) return null;
	const [remoteArg, branchArg] = positionals;
	const branch = gitOutput(dir, ["symbolic-ref", "--quiet", "HEAD"]).replace(/^refs\/heads\//, "");
	if (!PLAIN_WORD.test(branch)) return null;
	const config = new Map<string, string>();
	for (const entry of gitOutput(dir, ["config", "-z", "--get-regexp", "^(push|remote|branch)\\."]).split("\0")) {
		const at = entry.indexOf("\n");
		if (entry) config.set(at === -1 ? entry : entry.slice(0, at), at === -1 ? "true" : entry.slice(at + 1));
	}
	const merge = config.get(`branch.${branch}.merge`);
	if (merge !== undefined && merge !== `refs/heads/${branch}`) return null;
	const remotes = [...config.keys()].flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
	const remote =
		remoteArg ??
		config.get(`branch.${branch}.pushremote`) ??
		config.get("remote.pushdefault") ??
		config.get(`branch.${branch}.remote`) ??
		(remotes.length === 1 ? remotes[0]! : "origin");
	if (
		!PLAIN_WORD.test(remote) ||
		remote === "." ||
		config.has(`remote.${remote}.push`) ||
		config.has(`remote.${remote}.mirror`)
	)
		return null;
	const named = branchArg === "@" ? "HEAD" : branchArg;
	const refspec = (name: string) => `refs/heads/${name}:refs/heads/${name}`;
	if (named !== undefined && named !== "HEAD") {
		if (/[:+]|^refs\//.test(named)) return null;
		// Git takes a name that is also a tag's for either.
		if (!tagsKept || gitOutput(dir, ["show-ref", "--verify", `refs/tags/${named}`])) return null;
	}
	if (named !== undefined && named !== "HEAD" && !(named === branch && headKept)) {
		const upstream = config.get(`branch.${named}.merge`);
		if (!chained || (upstream !== undefined && upstream !== `refs/heads/${named}`)) return null;
		return { branch: named, args: [...options, remote, refspec(named)] };
	}
	if (!headKept) return null;
	if (named === undefined) {
		if (["nothing", "matching"].includes(config.get("push.default") ?? "")) return null;
		// Git sets up tracking for `push.autoSetupRemote` only when the push names no refspec.
		if (merge === undefined && config.get("push.autosetupremote") === "true") options.push("-u");
	}
	return { branch, args: [...options, remote, refspec(branch)] };
}
