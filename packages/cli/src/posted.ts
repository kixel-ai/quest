// The `Agent:` entries a session introduced into PR bodies it posted itself, read from its own transcript alone. Every
// tool call's input is text the session wrote, and every tool output or prompt is text it was given. A post is a
// `gh pr` or `quest pr` create or edit, a `gh api` pulls write, or a forge tool's pull request create or update that
// did not fail; it carries the entries of its inline body, or of the calls that wrote its body file and that no later
// write removed, that the session was not given before writing them, nor rewords. So an entry a session carries from a
// body it read counts for whoever first posted it, wherever that ran, with no body history or time window to read.
import { basename } from "node:path";

import { type SimpleCommand, questCommand, shellScript, simpleCommands, unwrap } from "@kixel-ai/quest-core/core";
import { eachLine, parseLine } from "./transcript-parse";

/** One post of a PR body by the session, and the `Agent:` entries it introduced, in the order it wrote them. */
export interface Posted {
	/** When the session made the call, epoch ms. */
	at: number;
	/** The PR it names, or null for one its branch names, as a bare `gh pr edit` posts to. */
	number: number | null;
	entries: string[];
}

/** A tool call: the text it writes and removes, and what its output returned, once read. */
interface Call {
	id: string | null;
	at: number;
	name: string;
	text: string[];
	/** The files it writes by path, as an edit or patch names them; none for a command, which may write any it names. */
	paths: string[];
	/** The entries it removes from a file: an edit's replaced ones it does not keep, or a patch's `-` lines. */
	dropped: string[];
	/** The file it writes whole, and the entries it leaves there. */
	whole: { path: string; entries: string[] } | null;
	/** The shell command lines it runs, where it runs any. */
	commands: string[];
	/** A Codex `exec` script's source, which may call forge tools as functions. */
	script: string | null;
	/** The `number` and `repository` arguments of a forge tool's call, as the tool takes them. */
	forge: Forge | null;
	output: string;
	/** Whether it failed, as a command exiting nonzero does, so it posted nothing. */
	failed: boolean;
}

interface Forge {
	number: number | null;
	repository: string | null;
}

type Step = { kind: "call"; call: Call } | { kind: "given"; text: string };

/**
 * The posts in `files`, the transcript of session `id` of `harness` (`claude` or `codex`; any other has none), each
 * with the entries it introduced in `repository`, lowercase `owner/repo`. A post naming another repository is left out.
 */
export function postedEntries(harness: string, id: string, files: string[], repository: string): Posted[] {
	const steps =
		harness === "claude"
			? files.flatMap((path) => claudeSteps(path, id))
			: harness === "codex"
				? files.flatMap(codexSteps)
				: [];
	return claim(steps, repository);
}

/** What claiming finds in one call: its new entries, and the body it posts, if any. */
interface Post {
	call: Call;
	/** The body file the post reads, or null for one whose body is the call's own text. */
	file: string | null;
	number: number | null;
	create: boolean;
	/** Whether it posts to another repository, so its entries count for none of this one's PRs. */
	elsewhere: boolean;
}

/**
 * Walk `steps` in order, claiming each entry for the first post carrying it. An entry counts where the session wrote it
 * before it was given it, or another it rewords, and wrote none it rewords before.
 */
function claim(steps: Step[], repository: string): Posted[] {
	const known: Seen[] = [];
	const wrote = new Map<string, Call>();
	const claimed = new Set<string>();
	const posted: Posted[] = [];
	for (const step of steps) {
		if (step.kind === "given") {
			for (const entry of agentItems(unescape(step.text).replace(LINE_NUMBER, ""))) known.push(seen(entry));
			continue;
		}
		const { call } = step;
		const post = postOf(call, repository);
		// A failed call posted nothing. A failed inline post also leaves its entries to a retry, but a failed call's
		// writes to a body file stand, as a command exiting nonzero after writing it leaves the file there.
		if (call.failed && post !== null && post.file === null) continue;
		const written = [...new Set(call.text.flatMap((text) => [...writtenItems(text), ...quotedItems(text)]))];
		for (const entry of written) {
			const own = seen(entry);
			const reworded = known.some((other) => rewords(own, other));
			known.push(own);
			if (!reworded) wrote.set(entry, call);
		}
		// A draft entry a later write removes before any post carries it was never posted, but one it rewords there
		// passes to its new wording.
		const remove = (entry: string) => {
			if (claimed.has(entry) || !wrote.has(entry) || wrote.get(entry) === call) return;
			wrote.delete(entry);
			const reworded = written.find(
				(other) => !call.dropped.includes(other) && !wrote.has(other) && rewords(seen(other), seen(entry)),
			);
			if (reworded !== undefined && !claimed.has(reworded)) wrote.set(reworded, call);
		};
		for (const entry of call.dropped) remove(entry);
		if (call.whole !== null) {
			const { path, entries } = call.whole;
			for (const [entry, by] of [...wrote])
				if (!entries.includes(entry) && writes(by, basename(path))) remove(entry);
		}
		if (post === null || call.failed) continue;
		const file = post.file === null ? null : basename(post.file);
		const entries = [...wrote]
			.filter(([entry, by]) => !claimed.has(entry) && (by === call || (file !== null && writes(by, file))))
			.map(([entry]) => entry);
		for (const entry of entries) claimed.add(entry);
		if (entries.length > 0 && !post.elsewhere && Number.isFinite(call.at))
			posted.push({ at: call.at, number: post.number, entries });
	}
	return posted;
}

/** A Claude Code `Read` result's line-number gutter, which would hide the list items it shows. */
const LINE_NUMBER = /^ *\d+(?:→|\t)/gm;

/** Whether a call writes `file`: by its path where it names one, or by naming the file in a command it runs. */
function writes(call: Call, file: string): boolean {
	if (call.paths.some((path) => basename(path) === file)) return true;
	if (call.commands.length === 0 && call.script === null) return false;
	const named = new RegExp(`(?:^|[\\s'"\`=/<>(])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`);
	return call.text.some((text) => named.test(text));
}

/** The share of two entries' distinct words they must share for one to reword the other rather than decide anew. */
const REWORDED = 0.7;

/** The leading words two entries share for one to reword the other, as one rewriting a later sentence does. */
const LEADING = 8;

/** The fewest words two entries' shared start must have to make one reword the other, as two short entries may share. */
const PREFIX = 3;

/** An entry the session saw, and its words in order. */
interface Seen {
	entry: string;
	words: string[];
}

const seen = (entry: string): Seen => ({ entry, words: entry.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [] });

/**
 * Whether entry `a` rewords `b`: they share {@link REWORDED} of their distinct words, by Jaccard index, or their first
 * {@link LEADING} words, or the shorter's words, at least {@link PREFIX}, begin the longer's, as a script's search for the
 * entry it replaces does.
 */
function rewords(a: Seen, b: Seen): boolean {
	const lead = Math.min(LEADING, a.words.length, b.words.length);
	if (lead >= PREFIX && a.words.slice(0, lead).every((word, i) => word === b.words[i])) return true;
	const mine = new Set(a.words);
	const theirs = new Set(b.words);
	let shared = 0;
	for (const word of mine) if (theirs.has(word)) shared++;
	return shared >= REWORDED * (mine.size + theirs.size - shared);
}

/** The forge tools that create or update a pull request, whose body argument is the post's body. */
const FORGE_POST = /(?:^|_)pull_request_(create|update)$/;

/**
 * The post `call` makes, or null for none, read from a forge tool's arguments or a shell command's first `gh pr`,
 * `quest pr`, or `gh api` pulls write. A PR its output prints, a URL as `gh` prints or a forge tool's answer, names
 * the post's repository and number where its arguments name no number, or the same one.
 */
function postOf(call: Call, repository: string): Post | null {
	const post = postArguments(call);
	if (post === null) return null;
	const printed = target(call.output);
	const named =
		printed !== null && (post.number === null || printed.number === post.number)
			? printed
			: { repository: post.repository, number: post.number };
	const elsewhere = named.repository !== null && named.repository.toLowerCase() !== repository;
	return { call, file: post.file, number: named.number, create: post.create, elsewhere };
}

/** What a call's arguments say of its post: the body file it reads, and the PR and repository they name, if any. */
interface Arguments {
	file: string | null;
	number: number | null;
	repository: string | null;
	create: boolean;
}

function postArguments(call: Call): Arguments | null {
	const forge = FORGE_POST.exec(call.name);
	if (forge && call.forge !== null) return { file: null, ...call.forge, create: forge[1] === "create" };
	// A Codex `exec` script calls forge tools as functions, with an object of their arguments.
	const scripted = call.script === null ? null : /pull_request_(create|update)\s*\(\s*\{([^}]*)/.exec(call.script);
	if (scripted) {
		const args = scripted[2]!;
		const number = /\bnumber\s*:\s*(\d+)/.exec(args)?.[1];
		return {
			file: null,
			number: number === undefined ? null : Number(number),
			repository: /\brepository\s*:\s*["'`]([\w.-]+\/[\w.-]+)/.exec(args)?.[1] ?? null,
			create: scripted[1] === "create",
		};
	}
	for (const command of call.commands) {
		const post = shellPost(command);
		if (post !== null) return post;
	}
	return null;
}

const STDIN = new Set(["-", "/dev/stdin", "/dev/fd/0"]);

/**
 * The first post a shell command line makes, read with core's shell tokenizer, so here-documents, quoting, line
 * continuations, wrappers, command substitutions (as `url=$(gh pr create …)` runs), and `sh -c` scripts read as the
 * shell runs them.
 */
function shellPost(line: string): Arguments | null {
	const commands = simpleCommands(line);
	for (const [i, simple] of commands.entries()) {
		const { argv } = unwrap(simple.argv);
		const [path, ...args] = argv;
		const script = shellScript(argv);
		const name = path === undefined ? undefined : basename(path);
		const post =
			script !== undefined
				? shellPost(script)
				: ghPost(
						name === "gh" ? ghCommand(args) : name === "quest" ? questCommand(args) : [],
						simple,
						commands.slice(0, i),
					);
		if (post !== null) return post;
	}
	return null;
}

/**
 * The values `args` gives the options in `names`, as `--name value`,
 * `--name=value`, or, for the short options in `attached`, `-nvalue`.
 */
function values(args: string[], names: string[], { attached = [] as string[] } = {}): string[] {
	const found: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const long = names.find((name) => name.startsWith("--") && arg.startsWith(`${name}=`));
		if (names.includes(arg) && i + 1 < args.length) found.push(args[++i]!);
		else if (long !== undefined) found.push(arg.slice(long.length + 1));
		else {
			const short = attached.find((name) => arg.startsWith(name) && arg.length > name.length);
			if (short !== undefined) found.push(arg.slice(short.length));
		}
	}
	return found;
}

/**
 * `gh`'s arguments with any `-R`/`--repo` before `gh pr`'s or `gh issue`'s subcommand moved after it, where
 * `gh pr -R OWNER/REPO view 3` is `gh pr view -R OWNER/REPO 3`, since the flag is persistent there.
 */
function ghCommand(args: string[]): string[] {
	const [group, ...rest] = args;
	if (group !== "pr" && group !== "issue") return args;
	let i = 0;
	while (rest[i] === "-R" || rest[i] === "--repo" || /^(-R.|--repo=)/.test(rest[i] ?? ""))
		i += rest[i] === "-R" || rest[i] === "--repo" ? 2 : 1;
	if (i === 0 || i >= rest.length) return args;
	return [group, rest[i]!, ...rest.slice(0, i), ...rest.slice(i + 1)];
}

/**
 * The post a `gh` or `quest` command's arguments make: a `pr create` or `pr edit` with a body, or a `gh api` write to
 * a pull request with a `body` field. `before` holds the commands before it, which include its own command
 * substitutions, such as a `$(cat FILE)` body, and may end with a `cat` piping its body.
 */
function ghPost(args: string[], simple: SimpleCommand, before: SimpleCommand[]): Arguments | null {
	const [group, command, ...rest] = args;
	if (group === "api") {
		const fields = [command ?? "", ...rest];
		const path = fields
			.map((field) => /^\/?repos\/([\w.-]+\/[\w.-]+)\/pulls(?:\/(\d+))?$/.exec(field))
			.find((match) => match !== null);
		const body = [
			...values(fields, ["-f", "--raw-field"], { attached: ["-f"] }),
			...values(fields, ["-F", "--field"], { attached: ["-F"] }),
		].find((field) => field.startsWith("body="));
		if (!path || body === undefined) return null;
		const file = body.startsWith("body=@") ? body.slice("body=@".length) : null;
		return {
			file: file === null || STDIN.has(file) ? null : file,
			number: path[2] ? Number(path[2]) : null,
			repository: path[1]!,
			create: !path[2],
		};
	}
	if (group !== "pr" || (command !== "create" && command !== "edit")) return null;
	const inline = values(rest, ["-b", "--body"], { attached: ["-b"] }).at(-1);
	const read = values(rest, ["-F", "--body-file"], { attached: ["-F"] }).at(-1);
	if (inline === undefined && read === undefined) return null;
	const target = command === "edit" ? editTarget(firstPositional(rest)) : null;
	return {
		file: read === undefined ? catFile(inline!, before) : bodyFile(read, simple, before),
		number: target?.number ?? null,
		repository: target?.repository ?? values(rest, ["-R", "--repo"], { attached: ["-R"] }).at(-1) ?? null,
		create: command === "create",
	};
}

/**
 * The file a `--body "$(cat FILE)"` word reads, or null for a body given inline. The tokenizer leaves each substitution
 * as a lone NUL and lists its commands just before the command holding it, so the trailing nested commands of `before`
 * are the command's own substitutions. It reads FILE only when exactly one of them is a `cat FILE`, since it cannot
 * tell which substitution a word held, as in `--body "$(cat FILE)" --title "$(git log …)"`.
 */
function catFile(word: string, before: SimpleCommand[]): string | null {
	if (word !== "\0") return null;
	let start = before.length;
	while (start > 0 && before[start - 1]!.nested) start--;
	const cats = before
		.slice(start)
		.filter((command) => command.argv[0] === "cat" && command.argv.length === 2 && command.stdin === undefined);
	return cats.length === 1 ? cats[0]!.argv[1]! : null;
}

/**
 * The file a `--body-file` post reads: the file it names, or for stdin, the file redirected into it or piped from the
 * `cat` before it, or null for a here-document in the call's own text.
 */
function bodyFile(read: string, simple: SimpleCommand, before: SimpleCommand[]): string | null {
	if (!STDIN.has(read)) return read;
	if (simple.stdin !== undefined) return simple.stdin === "text" ? null : simple.stdin.file;
	// The command before it at its own level, past its own command substitutions.
	const previous = before.filter((command) => command.nested === simple.nested).at(-1);
	const [name, ...files] = previous === undefined ? [] : unwrap(previous.argv).argv;
	return name === "cat" && files.length === 1 ? files[0]! : null;
}

/** `gh pr edit`'s options that take the next word. */
const EDIT_VALUED = new Set(
	["assignee", "label", "project", "reviewer"]
		.flatMap((what) => [`--add-${what}`, `--remove-${what}`])
		.concat([
			"-B",
			"--base",
			"-b",
			"--body",
			"-F",
			"--body-file",
			"-m",
			"--milestone",
			"-R",
			"--repo",
			"-t",
			"--title",
		]),
);

/** The first word of `args` that is no option nor an option's value. */
function firstPositional(args: string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		if (EDIT_VALUED.has(args[i]!)) i++;
		else if (!args[i]!.startsWith("-")) return args[i];
	}
	return undefined;
}

/** The PR a `gh pr edit`'s argument names by number or URL, or null for none, as a bare edit of the branch's PR. */
function editTarget(first: string | undefined): { number: number; repository: string | null } | null {
	if (first === undefined) return null;
	if (/^\d+$/.test(first)) return { number: Number(first), repository: null };
	const url = PULL_URL.exec(first);
	return url ? { number: Number(url[2]), repository: url[1]! } : null;
}

/** A GitHub PR URL: its `owner/repo` and number. */
export const PULL_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;

/** The PR an output names: the first PR URL in it, as `gh` prints, or a forge tool's answer naming its repository and number. */
function target(output: string): { repository: string; number: number } | null {
	const url = PULL_URL.exec(output);
	if (url) return { repository: url[1]!, number: Number(url[2]) };
	const answer = /"repository"\s*:\s*"([\w.-]+\/[\w.-]+)"\s*,\s*"number"\s*:\s*(\d+)/.exec(unescape(output));
	return answer ? { repository: answer[1]!, number: Number(answer[2]) } : null;
}

/** The `Agent:` list items in `text`, wherever they are, each with its continuation lines and whitespace collapsed. */
export function agentItems(text: string): string[] {
	const items: string[] = [];
	let open: string[] | null = null;
	for (const line of text.split(/\r?\n/)) {
		const item = /^[-*+][ \t]+(.*)$/.exec(line);
		if (item) {
			open = /^Agent:/.test(item[1]!) ? [item[1]!.replace(/^Agent:/, "")] : null;
			if (open) items.push("");
		} else if (open && /^[ \t]+\S/.test(line) && !/^[ \t]+[-*+][ \t]/.test(line)) open.push(line);
		else open = null;
		if (open) items[items.length - 1] = open.join(" ").replace(/\s+/g, " ").trim();
	}
	return [...new Set(items.filter((entry) => entry !== ""))];
}

/**
 * The `Agent:` list items in `text`'s one-line quoted string literals, decoded, as a script that edits a body writes
 * them, such as `s.replace(old, "- Agent: new\\n- Agent: next")`.
 */
function quotedItems(text: string): string[] {
	const literals = text.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g);
	return [...new Set([...literals].flatMap((match) => writtenItems(unescape(match[1] ?? match[2]!))))];
}

/** The `Agent:` list items `text` writes, an `apply_patch` envelope's in its `+` lines, whose marks would hide them. */
function writtenItems(text: string): string[] {
	return agentItems(text.includes(PATCH) ? patchLines(text, "+") : text);
}

const PATCH = "*** Begin Patch";

/** The lines of an `apply_patch` envelope marked `mark`, without it. */
const patchLines = (patch: string, mark: "+" | "-") =>
	patch
		.split("\n")
		.flatMap((line) => (line.startsWith(mark) ? [line.slice(1)] : []))
		.join("\n");

/** The files an `apply_patch` envelope adds, updates, or moves to. */
const patchPaths = (patch: string) =>
	[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map((match) => match[1]!.trim());

/** `text` with JSON and JavaScript string escapes decoded, as `gh --json` prints a body and a script quotes its strings. */
function unescape(text: string): string {
	if (!text.includes("\\")) return text;
	return text.replace(/\\(u[0-9a-fA-F]{4}|[nrt"'`\\/])/g, (_, c: string) =>
		c[0] === "u"
			? String.fromCharCode(Number.parseInt(c.slice(1), 16))
			: c === "n"
				? "\n"
				: c === "r"
					? "\r"
					: c === "t"
						? "\t"
						: c,
	);
}

/** Every string in a tool input, as the text it writes. */
function inputText(input: unknown): string[] {
	if (typeof input === "string") return [input];
	if (Array.isArray(input)) return input.flatMap(inputText);
	return typeof input === "object" && input !== null ? Object.values(input).flatMap(inputText) : [];
}

/** The text of a tool output or message content: a string, or the text of its parts. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const p = part as Record<string, unknown> | null;
			if (typeof p?.text === "string") return p.text;
			return p?.type === "tool_result" ? contentText(p.content) : "";
		})
		.join("\n");
}

/** A forge tool call's target, from its raw input, or null for a call of any other tool. */
function forgeOf(name: string, input: unknown): Forge | null {
	if (!FORGE_POST.test(name) || typeof input !== "object" || input === null) return null;
	const { number, repository } = input as Record<string, unknown>;
	return {
		number:
			typeof number === "number"
				? number
				: typeof number === "string" && /^\d+$/.test(number)
					? Number(number)
					: null,
		repository: typeof repository === "string" ? repository : null,
	};
}

/** Whether text may hold an entry or a post, which is all claiming reads of it. */
const RELEVANT = /Agent:|\bpr\s+(?:(?:-R|--repo)[\s=]\S+\s+)?(?:create|edit)\b|\bgh\s+api\b|pull_request_/;

/** The fields of a call its harness reads from its input. */
type Input = Pick<Call, "id" | "at" | "name" | "text" | "commands" | "script" | "forge"> &
	Partial<Pick<Call, "paths" | "dropped" | "whole">>;

/** A call from what its harness read of `input`, or null for one that can neither write an entry nor post one. */
function call(input: Input): Call | null {
	// A whole write matters even with no entry left, for those it removes.
	if (!FORGE_POST.test(input.name) && !input.whole && !input.text.some((text) => RELEVANT.test(text))) return null;
	const patches = input.text.filter((text) => text.includes(PATCH));
	return {
		paths: patches.flatMap(patchPaths),
		dropped: patches.flatMap((patch) => agentItems(patchLines(patch, "-"))),
		whole: null,
		...input,
		output: "",
		failed: false,
	};
}

/** Record `output` for `made`, and whether it failed without printing the PR it posted, as a later command may. */
function answer(made: Call, output: string, failed: boolean): void {
	made.output += output;
	made.failed = (made.failed || failed) && target(made.output) === null;
}

/** Add given `text` to `steps`, when it holds an entry an authored one could match. */
function given(steps: Step[], text: string): void {
	if (/Agent:/.test(text)) steps.push({ kind: "given", text });
}

const timeOf = (record: Record<string, unknown>) =>
	typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;

/**
 * Visit each record of the transcript at `path` whose line `wanted` keeps, as most lines hold nothing claiming reads,
 * skipping a line that is not JSON as the other transcript readers do.
 */
function eachRecord(path: string, wanted: (line: string) => boolean, visit: (record: Record<string, unknown>) => void) {
	eachLine(path, (line, complete) => {
		if (!wanted(line)) return;
		const record = parseLine(path, line, complete, () => {});
		if (record) visit(record);
	});
}

/** Whether a line may hold an entry, a post, or the output of a call in `calls`, under `key`. */
const wanted = (calls: Map<string, Call>, key: string) => (line: string) =>
	line.includes("Agent:") ||
	RELEVANT.test(line) ||
	line.includes('"name":"Write"') ||
	(calls.size > 0 &&
		[...line.matchAll(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "g"))].some((match) => calls.has(match[1]!)));

/** A Claude Code log's tool calls, outputs, and prompts, in order; a sub-agent's sidechain turns are its own. */
function claudeSteps(path: string, id: string): Step[] {
	const steps: Step[] = [];
	const calls = new Map<string, Call>();
	eachRecord(path, wanted(calls, "tool_use_id"), (record) => {
		// A sub-agent's turns carry its parent's session ID beside its own agent ID.
		const own = record.agentId === id || (record.isSidechain !== true && (record.sessionId ?? id) === id);
		if (!own) return;
		const content = (record.message as { content?: unknown } | undefined)?.content;
		if (record.type === "assistant" && Array.isArray(content)) {
			for (const block of content as Record<string, unknown>[]) {
				if (block?.type !== "tool_use") continue;
				const name = String(block.name);
				const input = (block.input ?? {}) as Record<string, unknown>;
				const file = typeof input.file_path === "string" ? input.file_path : null;
				const made = call({
					id: String(block.id),
					at: timeOf(record),
					name,
					text: inputText(input),
					commands: name === "Bash" && typeof input.command === "string" ? [input.command] : [],
					script: null,
					forge: forgeOf(name, input),
					paths: file === null ? [] : [file],
					dropped: replaced(input),
					whole:
						name === "Write" && file !== null && typeof input.content === "string"
							? { path: file, entries: agentItems(input.content) }
							: null,
				});
				if (made === null) continue;
				calls.set(made.id!, made);
				steps.push({ kind: "call", call: made });
			}
		} else if (record.type === "user") {
			for (const block of Array.isArray(content) ? (content as Record<string, unknown>[]) : []) {
				const made = block?.type === "tool_result" ? calls.get(String(block.tool_use_id)) : undefined;
				if (made) answer(made, contentText(block.content), block.is_error === true);
			}
			given(steps, contentText(content));
		}
	});
	return steps;
}

/** The entries an `Edit` or `MultiEdit` replaces and does not write back. */
function replaced(input: Record<string, unknown>): string[] {
	const edits = (Array.isArray(input.edits) ? input.edits : [input]) as Record<string, unknown>[];
	const items = (key: string) => edits.flatMap((edit) => agentItems(String(edit?.[key] ?? "")));
	const kept = items("new_string");
	return items("old_string").filter((entry) => !kept.includes(entry));
}

/** The command line a Codex shell tool call runs: `exec_command`'s `cmd`, or `shell`'s argv, a `sh -c` script's last word. */
function codexCommand(name: string, input: unknown): string[] {
	const args = input as Record<string, unknown> | null;
	if (name === "exec_command" && typeof args?.cmd === "string") return [args.cmd];
	if (name !== "shell" || !Array.isArray(args?.command)) return [];
	const argv = args.command.map(String);
	return [argv.length >= 3 && /^-\w*c$/.test(argv.at(-2)!) ? argv.at(-1)! : argv.join(" ")];
}

/** The command lines a Codex `exec` script passes as `cmd` string literals, decoded. */
function scriptCommands(script: string): string[] {
	return [...script.matchAll(/\bcmd\s*:\s*(["'`])((?:[^\\]|\\.)*?)\1/gs)].map((match) => unescape(match[2]!));
}

/** Decode a Codex call without running any of its JavaScript. */
export function codexCall(item: Record<string, unknown>) {
	let input: unknown = item.type === "function_call" ? item.arguments : item.input;
	if (item.type === "function_call" && typeof input === "string") {
		try {
			input = JSON.parse(input);
		} catch {
			// Arguments that are not JSON are read as the text they are.
		}
	}
	const name = String(item.name);
	const script = item.type === "custom_tool_call" && name === "exec" && typeof input === "string" ? input : null;
	return { name, input, script, commands: script === null ? codexCommand(name, input) : scriptCommands(script) };
}

/** A Codex tool output's nonzero exit code, as a command's answer or an `exec` script's result reports it. */
const FAILED = /\\?"exit_code\\?"\s*:\s*[1-9]|\bProcess exited with code [1-9]/;

/** How long after a fork's first instant Codex may still be stamping the history it copied from its parent. */
export const FORK_COPY = 1_000;

/**
 * A Codex rollout's tool calls, outputs, and prompts, in order. A fork copies its parent's history, stamped with the
 * fork's own instant, so the calls in it are given text, as its parent's to claim.
 */
function codexSteps(path: string): Step[] {
	const steps: Step[] = [];
	const calls = new Map<string, Call>();
	let forked: number | null = null;
	const relevant = wanted(calls, "call_id");
	eachRecord(
		path,
		(line) => line.includes('"session_meta"') || relevant(line),
		(record) => {
			const item = record.payload as Record<string, unknown> | undefined;
			if (!item) return;
			if (record.type === "session_meta" && typeof item.forked_from_id === "string") forked = timeOf(record);
			if (record.type !== "response_item") return;
			const at = timeOf(record);
			if (item.type === "function_call" || item.type === "custom_tool_call") {
				const { name, input, script, commands } = codexCall(item);
				const text = inputText(input);
				if (forked !== null && !(at >= forked + FORK_COPY)) {
					given(steps, text.join("\n"));
					return;
				}
				const made = call({
					id: typeof item.call_id === "string" ? item.call_id : null,
					at,
					name,
					text,
					commands,
					script,
					forge: forgeOf(name, input),
				});
				if (made === null) return;
				if (made.id !== null) calls.set(made.id, made);
				steps.push({ kind: "call", call: made });
			} else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
				const text = contentText(item.output);
				const made = calls.get(String(item.call_id));
				if (made) answer(made, text, FAILED.test(text));
				given(steps, text);
			} else if (item.type === "message" && item.role !== "assistant") {
				given(steps, contentText(item.content));
			}
		},
	);
	return steps;
}
