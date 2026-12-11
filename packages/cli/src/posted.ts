// The `Agent:` entries a session introduced into PR bodies it posted itself, read from its own transcript alone. Every
// tool call's input is text the session wrote, and every tool output or prompt is text it was given. A post is a
// `gh pr` or `quest pr` create or edit, a `gh api` pulls write, or a forge tool's pull request create or update; it
// carries the entries of its inline body, or of the calls that wrote its body file, that the session was not given
// before writing them. So an entry a session carries from a body it read counts for whoever first posted it, wherever
// that ran, with no body history or time window to read.
import { basename } from "node:path";

import { section } from "@kixel-ai/quest-core/core";
import { eachLine, parseLine } from "./messages";

/** One post of a PR body by the session, and the `Agent:` entries it introduced, in the order it wrote them. */
export interface Posted {
	/** When the session made the call, epoch ms. */
	at: number;
	/** The PR it names, or null for one its branch names, as a bare `gh pr edit` posts to. */
	number: number | null;
	entries: string[];
}

/** A tool call: the text it writes, and what its output returned, once read. */
interface Call {
	id: string | null;
	at: number;
	name: string;
	text: string[];
	/** The shell command lines it runs, where it runs any. */
	commands: string[];
	/** A Codex `exec` script's source, which may call forge tools as functions. */
	script: string | null;
	/** The `number` and `repository` arguments of a forge tool's call, as the tool takes them. */
	forge: Forge | null;
	output: string;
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
export function postedEntries(
	harness: string,
	id: string,
	files: string[],
	repository: string,
): Posted[] {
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
}

/**
 * Walk `steps` in order, claiming each entry for the first post carrying it. An entry counts where the session wrote it
 * before it was given it, or another it rewords, and wrote none it rewords before.
 */
function claim(steps: Step[], repository: string): Posted[] {
	const seen: Seen[] = [];
	const wrote = new Map<string, Call>();
	const claimed = new Set<string>();
	const posts: { post: Post; entries: string[] }[] = [];
	for (const step of steps) {
		if (step.kind === "given") {
			for (const entry of agentItems(unescape(step.text)))
				seen.push({ entry, words: words(entry) });
			continue;
		}
		const { call } = step;
		for (const entry of new Set(
			call.text.flatMap((text) => [...agentItems(text), ...quotedItems(text)]),
		)) {
			const own = { entry, words: words(entry) };
			if (seen.some((other) => rewords(own, other))) continue;
			wrote.set(entry, call);
			seen.push(own);
		}
		const post = postOf(call, repository);
		if (post === null) continue;
		const file = post.file === null ? null : basename(post.file);
		const entries = [...wrote]
			.filter(
				([entry, by]) =>
					!claimed.has(entry) &&
					(by === call || (file !== null && mentions(by, file))),
			)
			.map(([entry]) => entry);
		for (const entry of entries) claimed.add(entry);
		posts.push({ post, entries });
	}
	return posts.flatMap(({ post, entries }) => {
		if (entries.length === 0) return [];
		// `gh pr create` prints the URL of the PR it opened.
		const opened = post.create ? pullUrl(post.call.output, repository) : null;
		if (opened === undefined) return [];
		return [{ at: post.call.at, number: post.number ?? opened, entries }];
	});
}

/** Whether a call names `file`, as a write to it or a command reading or writing it does. */
const mentions = (call: Call, file: string) =>
	call.text.some((text) => text.includes(file));

/** The share of two entries' distinct words they must share for one to reword the other rather than decide anew. */
const REWORDED = 0.6;

const words = (entry: string) =>
	new Set(entry.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);

/** An entry the session saw, and its words. */
interface Seen {
	entry: string;
	words: Set<string>;
}

/**
 * Whether entry `a` rewords `b`: they share {@link REWORDED} of their words, by Jaccard index, or `a` begins `b`, as a
 * script's search for the entry it replaces does.
 */
function rewords(a: Seen, b: Seen): boolean {
	if (b.entry.startsWith(a.entry)) return true;
	let shared = 0;
	for (const word of a.words) if (b.words.has(word)) shared++;
	return shared >= REWORDED * (a.words.size + b.words.size - shared);
}

/** The forge tools that create or update a pull request, whose body argument is the post's body. */
const FORGE_POST = /(?:^|_)pull_request_(create|update)$/;

/**
 * The post `call` makes in `repository`, or null for none: one naming another repository is none. A shell post is
 * read from its first `gh pr`, `quest pr`, or `gh api` pulls command.
 */
function postOf(call: Call, repository: string): Post | null {
	const forge = FORGE_POST.exec(call.name);
	if (forge && call.forge !== null) {
		if (
			call.forge.repository !== null &&
			call.forge.repository.toLowerCase() !== repository
		)
			return null;
		return {
			call,
			file: null,
			number: call.forge.number,
			create: forge[1] === "create",
		};
	}
	// A Codex `exec` script calls forge tools as functions, with an object of their arguments.
	const scripted =
		call.script === null
			? null
			: /\bpull_request_(create|update)\s*\(\s*\{(.*)/s.exec(call.script);
	if (scripted) {
		const args = scripted[2]!;
		const repo = /\brepository\s*:\s*["'`]([\w.-]+\/[\w.-]+)/.exec(args)?.[1];
		if (repo !== undefined && repo.toLowerCase() !== repository) return null;
		const number = /\bnumber\s*:\s*(\d+)/.exec(args)?.[1];
		return {
			call,
			file: null,
			number: number === undefined ? null : Number(number),
			create: scripted[1] === "create",
		};
	}
	for (const text of call.commands) {
		const pr = new RegExp(
			`${COMMAND}(?:gh|(?:bun run (?:--silent )?)?\\S*quest(?:\\s+--root\\s+\\S+)?)\\s+pr\\s+(create|edit)\\b(.*)`,
		).exec(text);
		if (pr) {
			const args = pr[2]!;
			const repo = /(?:^|\s)(?:-R|--repo)[\s=]['"]?([\w.-]+\/[\w.-]+)/.exec(
				args,
			)?.[1];
			if (repo !== undefined && repo.toLowerCase() !== repository) return null;
			const named = pr[1] === "edit" ? editTarget(args, repository) : null;
			if (named === undefined) return null;
			const file = bodyFile(
				args,
				/(?:^|\s)(?:--body-file|-F)(?:=|\s*)(['"]?)([^\s'"]+)\1/,
			);
			if (file === undefined && !/(?:^|\s)(?:--body|-b)\b/.test(args))
				return null;
			return {
				call,
				file: file ?? null,
				number: named,
				create: pr[1] === "create",
			};
		}
		const api = new RegExp(`${COMMAND}gh\\s+api\\b(.*)`).exec(text);
		const path =
			api && /\brepos\/([\w.-]+\/[\w.-]+)\/pulls(?:\/(\d+))?\b/.exec(api[1]!);
		if (api && path && /\bbody=/.test(api[1]!)) {
			if (path[1]!.toLowerCase() !== repository) return null;
			const file = bodyFile(api[1]!, /\bbody=@(['"]?)([^\s'"]+)\1/);
			return {
				call,
				file: file ?? null,
				number: path[2] ? Number(path[2]) : null,
				create: !path[2],
			};
		}
	}
	return null;
}

/** Where a command line starts a command: its start, after a separator or `$(`, then any variable assignments. */
const COMMAND = String.raw`(?:^|[;&|(\n]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*`;

/** The body file `args` names by `pattern`, or `undefined` for none; stdin reads the call's own text. */
function bodyFile(args: string, pattern: RegExp): string | null | undefined {
	const file = pattern.exec(args)?.[2];
	if (file === undefined) return undefined;
	return ["-", "/dev/stdin", "/dev/fd/0"].includes(file) ? null : file;
}

/** The PR a `gh pr edit`'s arguments name, null for none, or `undefined` for one in another repository. */
function editTarget(
	args: string,
	repository: string,
): number | null | undefined {
	const first = /^\s+(\S+)/.exec(args)?.[1];
	if (first === undefined) return null;
	if (/^\d+$/.test(first)) return Number(first);
	return /\/pull\/\d+/.test(first)
		? (pullUrl(first, repository) ?? undefined)
		: null;
}

/** The PR number of the first PR URL in `text`, null for none, or `undefined` where it is in another repository. */
function pullUrl(text: string, repository: string): number | null | undefined {
	const url = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(text);
	if (!url) return null;
	return url[1]!.toLowerCase() === repository ? Number(url[2]) : undefined;
}

/** The `Agent:` entries a PR body lists under `## Decisions`, each with its whitespace collapsed. */
export function agentEntries(body: string): string[] {
	const bounds = section(body, "Decisions");
	return bounds === null
		? []
		: agentItems(body.slice(bounds.start, bounds.end));
}

/** The `Agent:` list items in `text`, wherever they are, each with its continuation lines and whitespace collapsed. */
export function agentItems(text: string): string[] {
	const items: string[] = [];
	let open: string[] | null = null;
	for (const line of text.split(/\r?\n/)) {
		const item = /^[-*+][ \t]+(.*)$/.exec(line);
		if (item) {
			open = /^Agent:/.test(item[1]!)
				? [item[1]!.replace(/^Agent:/, "")]
				: null;
			if (open) items.push("");
		} else if (
			open &&
			/^[ \t]+\S/.test(line) &&
			!/^[ \t]+[-*+][ \t]/.test(line)
		)
			open.push(line);
		else open = null;
		if (open)
			items[items.length - 1] = open.join(" ").replace(/\s+/g, " ").trim();
	}
	return [...new Set(items.filter((entry) => entry !== ""))];
}

/**
 * The `Agent:` list items in `text`'s one-line quoted string literals, decoded, as a script that edits a body writes
 * them, such as `s.replace(old, "- Agent: new\\n- Agent: next")`.
 */
export function quotedItems(text: string): string[] {
	const literals = text.matchAll(
		/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g,
	);
	return [
		...new Set(
			[...literals].flatMap((match) =>
				agentItems(unescape(match[1] ?? match[2]!)),
			),
		),
	];
}

/** `text` with JSON and JavaScript string escapes decoded, as `gh --json` prints a body and a Codex `exec` script quotes its commands. */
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

/**
 * The text a tool input writes: every string in it, and an `apply_patch` envelope's `+` lines apart, whose marks
 * would hide the list items they add. A `script`, as Codex's `exec` input is, has its string literals decoded.
 */
function inputText(input: unknown, script = false): string[] {
	if (typeof input === "string") {
		const text = script ? unescape(input) : input;
		if (!text.includes("*** Begin Patch")) return [text];
		const added = text
			.split("\n")
			.flatMap((l) => (l.startsWith("+") ? [l.slice(1)] : []));
		return [text, added.join("\n")];
	}
	if (Array.isArray(input)) return input.flatMap((each) => inputText(each));
	return typeof input === "object" && input !== null
		? Object.values(input).flatMap((each) => inputText(each))
		: [];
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
	if (!FORGE_POST.test(name) || typeof input !== "object" || input === null)
		return null;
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
const RELEVANT =
	/Agent:|\bpr\s+(?:create|edit)\b|\bgh\s+api\b|pull_request_|github\.com\//;

/** `call`, with its text dropped unless it may add an entry or post one, as most calls do neither. */
function kept(call: Call): Call {
	if (
		FORGE_POST.test(call.name) ||
		call.text.some((text) => RELEVANT.test(text))
	)
		return call;
	return { ...call, text: [], commands: [], script: null };
}

/** Add given `text` to `steps`, when it holds an entry an authored one could match. */
function given(steps: Step[], text: string): void {
	if (/Agent:/.test(text)) steps.push({ kind: "given", text });
}

const timeOf = (record: Record<string, unknown>) =>
	typeof record.timestamp === "string"
		? Date.parse(record.timestamp)
		: Number.NaN;

/** A Claude Code log's tool calls, outputs, and prompts, in order; a sub-agent's sidechain turns are its own. */
function claudeSteps(path: string, id: string): Step[] {
	const steps: Step[] = [];
	const calls = new Map<string, Call>();
	eachLine(path, (line, complete) => {
		const record = parseLine(path, line, complete);
		if (!record) return;
		// A sub-agent's turns carry its parent's session ID beside its own agent ID.
		const own =
			record.agentId === id ||
			(record.isSidechain !== true && (record.sessionId ?? id) === id);
		if (!own) return;
		const content = (record.message as { content?: unknown } | undefined)
			?.content;
		if (record.type === "assistant" && Array.isArray(content)) {
			for (const block of content as Record<string, unknown>[]) {
				if (block?.type !== "tool_use") continue;
				const name = String(block.name);
				const input = block.input as Record<string, unknown> | undefined;
				const command =
					name === "Bash" && typeof input?.command === "string"
						? [input.command]
						: [];
				const call = kept({
					id: String(block.id),
					at: timeOf(record),
					name,
					text: inputText(input),
					commands: command,
					script: null,
					forge: forgeOf(name, input),
					output: "",
				});
				calls.set(call.id!, call);
				steps.push({ kind: "call", call });
			}
		} else if (record.type === "user") {
			for (const block of Array.isArray(content)
				? (content as Record<string, unknown>[])
				: [])
				if (block?.type === "tool_result") {
					const call = calls.get(String(block.tool_use_id));
					if (call && call.text.length > 0)
						call.output += contentText(block.content);
				}
			given(steps, contentText(content));
		}
	});
	return steps;
}

/** The command line a Codex shell tool call runs: `exec_command`'s `cmd`, or `shell`'s argv, whose last word is a script. */
function codexCommand(name: string, input: unknown): string[] {
	const args = input as Record<string, unknown> | null;
	if (name === "exec_command" && typeof args?.cmd === "string")
		return [args.cmd];
	if (name === "shell" && Array.isArray(args?.command))
		return [args.command.map(String).join(" ")];
	return [];
}

/** The command lines a Codex `exec` script passes as `cmd` string literals, decoded. */
function scriptCommands(script: string): string[] {
	return [...script.matchAll(/\bcmd\s*:\s*(["'`])((?:[^\\]|\\.)*?)\1/gs)].map(
		(match) => unescape(match[2]!),
	);
}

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
	eachLine(path, (line, complete) => {
		const record = parseLine(path, line, complete);
		const item = record?.payload as Record<string, unknown> | undefined;
		if (!record || !item) return;
		if (
			record.type === "session_meta" &&
			typeof item.forked_from_id === "string"
		)
			forked = timeOf(record);
		if (record.type !== "response_item") return;
		const at = timeOf(record);
		if (item.type === "function_call" || item.type === "custom_tool_call") {
			let input: unknown =
				item.type === "function_call" ? item.arguments : item.input;
			if (item.type === "function_call" && typeof input === "string") {
				try {
					input = JSON.parse(input);
				} catch {
					// Arguments that are not JSON are read as the text they are.
				}
			}
			const text = inputText(input, item.type === "custom_tool_call");
			if (forked !== null && !(at >= forked + FORK_COPY)) {
				given(steps, text.join("\n"));
				return;
			}
			const name = String(item.name);
			const script =
				item.type === "custom_tool_call" &&
				name === "exec" &&
				typeof input === "string"
					? input
					: null;
			const call = kept({
				id: typeof item.call_id === "string" ? item.call_id : null,
				at,
				name,
				text,
				commands:
					script === null ? codexCommand(name, input) : scriptCommands(script),
				script,
				forge: forgeOf(name, input),
				output: "",
			});
			if (call.id !== null) calls.set(call.id, call);
			steps.push({ kind: "call", call });
		} else if (
			item.type === "function_call_output" ||
			item.type === "custom_tool_call_output"
		) {
			const text = contentText(item.output);
			const call = calls.get(String(item.call_id));
			if (call && call.text.length > 0) call.output += text;
			given(steps, text);
		} else if (item.type === "message" && item.role !== "assistant") {
			given(steps, contentText(item.content));
		}
	});
	return steps;
}
