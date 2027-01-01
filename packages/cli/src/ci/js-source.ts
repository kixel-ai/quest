// What one JavaScript or TypeScript source names outside itself: the modules it imports, its relative literals, and the
// paths it builds from its own location. Read without running it.

import { posix } from "node:path";

/** A path a source builds from its own location, such as `join(import.meta.dir, "../..", name)`. */
export interface BuiltPath {
	/** As much of it as literals spell, from the repository root: the whole path, or the directory the rest lies under. */
	path: string;
	/** Whether a part known only at run time follows, so it may lead to any file under `path`. */
	open: boolean;
	line: number;
}

export interface JsSource {
	/** Every module specifier it imports, requires, resolves, or mocks. */
	specifiers: string[];
	/** Each quoted relative path, wherever it stands, such as a fixture's or one in a script it writes. */
	relative: string[];
	built: BuiltPath[];
	/** The literal start of each specifier that ends in a part known only at run time, such as `@shared/`. */
	prefixes: {
		text: string;
		/** Whether a `..` follows that part, so the specifier may lead above what `text` names. */
		climbs: boolean;
		line: number;
	}[];
}

/** A quoted relative path. What follows a `?`, a `${`, or a space is no part of it. */
const RELATIVE = /["'`](\.\.?\/[^"'`$?\s]*)/g;
/** An import or re-export statement, including one of types alone, which Bun erases but a type checker reads. */
const STATEMENT = /^\s*(?:import|export)\b[^"'`;=()]*\bfrom\s*["']([^"'\n]+)["']/gm;
/** What only a source that builds a path from its own location, or loads a module by a call, holds. */
const LOCATED =
	/import\.meta|__dirname|__filename|import\s*\(|require\s*\(|require\.resolve|mock\.module|jest\.mock|vi\.mock/;

/** Read the source `text` of the file at `file`, a path from the repository root. */
export function jsSource(file: string, text: string): JsSource {
	const specifiers = new Set([...text.matchAll(STATEMENT)].map(([, specifier]) => specifier!));
	try {
		for (const { path } of transpiler(file).scanImports(text)) specifiers.add(path);
	} catch {
		// Bun cannot load a source it cannot parse, so none of its imports runs.
	}
	const reader = new Reader(file, specifiers);
	if (LOCATED.test(text)) {
		// A last line that is a comment ends like any other.
		const { tokens } = lex(`${text}\n`, 0, false)!;
		reader.read(tokens);
		// A name can be used above its definition, so the paths are read again once every name is known.
		if (reader.names.size > 0) reader.read(tokens);
	}
	const lineOf = (at: number) => text.slice(0, at).split("\n").length;
	const built = new Map<string, BuiltPath>();
	for (const { text: path, at, open } of reader.built) {
		const normal = posix.normalize(path).replace(/\/$/, "");
		const known = built.get(normal);
		if (known === undefined) built.set(normal, { path: normal, open, line: lineOf(at) });
		else known.open ||= open;
	}
	return {
		specifiers: [...specifiers],
		relative: [...new Set([...text.matchAll(RELATIVE)].map(([, path]) => path!))],
		built: [...built.values()],
		prefixes: reader.prefixes.map(({ text, climbs = false, at }) => ({ text, climbs, line: lineOf(at) })),
	};
}

const transpilers = new Map<"ts" | "tsx", Bun.Transpiler>();

function transpiler(file: string): Bun.Transpiler {
	// JSX and a generic arrow function read differently, so only a `.ts` source is read without JSX.
	const loader = /\.[mc]?ts$/.test(file) ? "ts" : "tsx";
	let found = transpilers.get(loader);
	if (found === undefined) {
		found = new Bun.Transpiler({ loader });
		transpilers.set(loader, found);
	}
	return found;
}

type Token =
	| { kind: "word" | "mark"; text: string; at: number }
	| { kind: "string"; text: string; at: number }
	/** A template literal's text between substitutions, and each substitution's tokens. */
	| { kind: "template"; text: string[]; parts: Token[][]; at: number };

/** Whitespace and comments, then a word, a quoted string, or another character. */
const TOKEN =
	/(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*(?:([\w$\u0080-\uffff]+)|("(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*')|([\s\S]))/y;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
/** Words an expression follows, so a `/` after one opens a regular expression. */
const OPERATORS = new Set(
	"return typeof case in of delete void throw new else do instanceof yield await default".split(" "),
);

/**
 * The tokens of `text` from `at`, to its end or, in a template's substitution, to the brace closing it, which null says
 * is missing. A quote that opens no string, as in JSX text, is a mark like any other.
 */
function lex(text: string, at: number, nested: boolean): { tokens: Token[]; at: number } | null {
	const tokens: Token[] = [];
	let depth = 0;
	for (;;) {
		TOKEN.lastIndex = at;
		const match = TOKEN.exec(text);
		if (match === null) return nested ? null : { tokens, at };
		const [, word, quoted, mark] = match;
		at = TOKEN.lastIndex;
		if (word !== undefined) {
			tokens.push({ kind: "word", text: word, at: at - word.length });
			continue;
		}
		if (quoted !== undefined) {
			tokens.push({ kind: "string", text: unescaped(quoted.slice(1, -1)), at: at - quoted.length });
			continue;
		}
		const start = at - 1;
		if (mark === "`") {
			const literal = template(text, start);
			if (literal !== null) {
				tokens.push(literal.token);
				at = literal.at;
				continue;
			}
		} else if (mark === "/" && opensRegex(tokens.at(-1))) {
			REGEX.lastIndex = start;
			if (REGEX.test(text)) {
				// A value that is no path.
				tokens.push({ kind: "word", text: "RegExp", at: start });
				at = REGEX.lastIndex;
				continue;
			}
		} else if (mark === "{") depth++;
		else if (mark === "}" && depth-- === 0 && nested) return { tokens, at };
		tokens.push({ kind: "mark", text: mark!, at: start });
	}
}

function opensRegex(before: Token | undefined): boolean {
	if (before === undefined) return true;
	if (before.kind === "word") return OPERATORS.has(before.text);
	// `</b>` closes a JSX element.
	return before.kind === "mark" && !/[)\]}<]/.test(before.text);
}

function template(text: string, from: number): { token: Token; at: number } | null {
	const token = { kind: "template" as const, text: [] as string[], parts: [] as Token[][], at: from };
	let start = from + 1;
	for (;;) {
		TEMPLATE_TEXT.lastIndex = start;
		TEMPLATE_TEXT.test(text);
		const end = TEMPLATE_TEXT.lastIndex;
		if (end >= text.length) return null;
		token.text.push(unescaped(text.slice(start, end)));
		if (text[end] === "`") return { token, at: end + 1 };
		const part = lex(text, end + 2, true);
		if (part === null) return null;
		token.parts.push(part.tokens);
		start = part.at;
	}
}

/** A template literal's text, up to its end or a substitution. */
const TEMPLATE_TEXT = /(?:[^\\`$]+|\\[\s\S]|\$(?!\{))*/y;
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** A literal's value, its Windows separators as `/`. */
function unescaped(raw: string): string {
	if (!raw.includes("\\")) return raw;
	return raw
		.replace(/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|(\r\n|[\s\S]))/gi, (_, point, unit, byte, one) => {
			const code = Number.parseInt(point ?? unit ?? byte ?? "", 16);
			if (!Number.isNaN(code)) return code <= 0x10ffff ? String.fromCodePoint(code) : "";
			return /[\r\n]/.test(one) ? "" : (ESCAPES[one] ?? one);
		})
		.replaceAll("\\", "/");
}

/** What literals say of an expression's value. */
interface Value {
	/** Its text so far, which when `located` is a path from the repository root. */
	text: string;
	/** Whether it starts from the module's own location. */
	located: boolean;
	/** Whether a part known only at run time follows `text`, which then ends at a directory. */
	open: boolean;
	/** All literals say before that part, which a specifier need not end at a slash, as `@shared-` in `@shared-${name}`. */
	start?: string;
	/** Whether a `..` stands in or after that part, which `start` leaves out. */
	climbs?: boolean;
	at: number;
}

const unknown = (at: number): Value => ({ text: "", located: false, open: true, at });

/** `value`, once something known only at run time follows it: the directory holding what it names. */
function opened(value: Value): Value {
	if (value.open) return value;
	const slash = value.text.lastIndexOf("/") + 1;
	const last = value.text.slice(slash);
	return { ...value, open: true, start: value.text, text: last === ".." ? value.text : value.text.slice(0, slash) };
}

/** `value` followed by `next`, as a path segment of its own or by concatenation. */
function followed(value: Value, next: Value, segment: boolean): Value {
	if (next.located) return next;
	const climbs = next.text.split("/").filter((each) => each === "..").length;
	// What follows an unknown part can only climb above what came before it.
	if (value.open) return { ...value, text: `${value.text}${"/..".repeat(climbs)}`, climbs: value.climbs || climbs > 0 };
	const joined = { ...value, text: `${value.text}${segment ? "/" : ""}${next.text}` };
	return next.open ? { ...opened(joined), climbs: climbs > 0 } : joined;
}

/** A glob names what lies under its literal directory. */
function globbed(value: Value): Value {
	const glob = value.located ? value.text.search(/[*{[]/) : -1;
	return glob < 0 ? value : opened({ ...value, text: value.text.slice(0, glob), open: false });
}

/** Where a module finds itself. */
const LOCATION = /^(?:import\.meta\.(dirname|dir|url|path|filename)|__(dirname|filename))(?:\.|$)/;
/** What loads its first argument as a module, from the module calling it. */
const LOADS =
	/(?:^|\.)(?:import|require|require\.resolve|import\.meta\.resolve(?:Sync)?|(?:mock\.module)|(?:jest|vi)\.mock)$/;
/** What returns its first argument's path. */
const SAME = new Set(["fileURLToPath", "pathToFileURL", "realpathSync", "normalize", "String"]);
const CLOSES: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** Walks a source's tokens, evaluating the path expressions it knows and recording where each leads. */
class Reader {
	/** What each variable holding a path from the module's location holds. */
	readonly names = new Map<string, Value>();
	built: Value[] = [];
	prefixes: Value[] = [];
	private tokens: Token[] = [];
	private pos = 0;

	constructor(
		private readonly file: string,
		private readonly specifiers: Set<string>,
	) {}

	read(tokens: Token[]): void {
		this.built = [];
		this.prefixes = [];
		this.within(tokens, () => this.use(this.group(null)));
	}

	private within<T>(tokens: Token[], work: () => T): T {
		const outer = [this.tokens, this.pos] as const;
		[this.tokens, this.pos] = [tokens, 0];
		const result = work();
		[this.tokens, this.pos] = outer;
		return result;
	}

	/** Record the paths among `operands`, which leave what this reader follows. */
	private use(operands: Value[][]): void {
		for (const value of operands.flat()) if (value.located) this.built.push(value);
	}

	/** One value standing for any of an operand's, such as a conditional's branches, each of which is recorded too. */
	private either(values: readonly Value[]): Value {
		if (values.length < 2) return values[0] ?? unknown(0);
		const located = values.filter((each) => each.located);
		if (located.length > 0) {
			const depth = (value: Value) => posix.normalize(value.text).split("/").length;
			const shallowest = located.reduce((a, b) => (depth(b) < depth(a) ? b : a));
			this.built.push(...located.filter((each) => each !== shallowest));
			return { ...shallowest, text: `${shallowest.text}/`, open: true };
		}
		const climbs = values.map((each) => each.text.split("/").filter((part) => part === "..").length);
		return { ...unknown(values[0]!.at), text: "../".repeat(Math.max(...climbs)) };
	}

	private marked(text: string, ahead = 0): boolean {
		const token = this.tokens[this.pos + ahead];
		return token?.kind === "mark" && token.text === text;
	}

	/** The comma-separated operands up to `close`, each as the values of the expressions in it, in order. */
	private group(close: string | null): Value[][] {
		const operands: Value[][] = [[]];
		let declared: string | null = null;
		while (this.pos < this.tokens.length) {
			const token = this.tokens[this.pos]!;
			if (close !== null && this.marked(close)) {
				this.pos++;
				break;
			}
			if (this.marked(",") || this.marked(";")) {
				operands.push([]);
				if (this.marked(";")) declared = null;
				this.pos++;
				continue;
			}
			if (token.kind === "word") {
				const next = this.tokens[this.pos + 1];
				if (next?.kind === "word" && /^(?:const|let|var)$/.test(token.text)) {
					declared = next.text;
					this.pos += 2;
					continue;
				}
			}
			if (this.assigns()) {
				const before = this.tokens[this.pos - 1];
				const name = declared ?? (before?.kind === "word" ? before.text : null);
				declared = null;
				this.pos++;
				const value = this.expression();
				if (name !== null && value.located) this.name(name, value);
				operands.at(-1)!.push(value);
				continue;
			}
			operands.at(-1)!.push(this.expression());
		}
		return operands.filter((each) => each.length > 0);
	}

	private assigns(): boolean {
		const mark = (ahead: number) => {
			const token = this.tokens[this.pos + ahead];
			return token?.kind === "mark" ? token.text : "";
		};
		return this.marked("=") && !/[=>]/.test(mark(1)) && !/[=<>!+\-*/%&|^?]/.test(mark(-1));
	}

	/** Scopes are not told apart, so a name two of them define stands for either path. */
	private name(name: string, value: Value): void {
		const known = this.names.get(name);
		this.names.set(name, known === undefined || known.text === value.text ? value : this.either([known, value]));
	}

	private expression(): Value {
		let value = this.operand();
		while (this.marked("+") && !this.marked("+", 1) && !this.marked("=", 1)) {
			this.pos++;
			value = this.concatenated(value, this.operand());
		}
		return value;
	}

	private concatenated(value: Value, next: Value): Value {
		if (value.located && next.located) this.built.push(value);
		return globbed(followed(value, next, false));
	}

	private operand(): Value {
		const token = this.tokens[this.pos++];
		if (token === undefined) return unknown(0);
		if (token.kind === "string") return { text: token.text, located: false, open: false, at: token.at };
		if (token.kind === "template") return this.template(token);
		if (token.kind === "word") {
			if (/^(?:new|await)$/.test(token.text)) return this.operand();
			return this.suffixed(this.named(token));
		}
		const close = CLOSES[token.text];
		if (close === undefined) return unknown(token.at);
		const operands = this.group(close);
		if (token.text === "(" && operands.length === 1) return this.suffixed(this.either(operands[0]!));
		this.use(operands);
		return unknown(token.at);
	}

	private template(token: Token & { kind: "template" }): Value {
		let value: Value = { text: token.text[0]!, located: false, open: false, at: token.at };
		for (const [index, part] of token.parts.entries()) {
			value = this.concatenated(value, this.either(this.within(part, () => this.group(null)).flat()));
			const text = token.text[index + 1]!;
			// The path ends where a template goes on to something else, as in `--config=${path} --quiet`.
			const end = value.located ? text.search(/[\s"'`:;,|&<>()?]/) : -1;
			const literal = { text: end < 0 ? text : text.slice(0, end), located: false, open: false, at: token.at };
			value = this.concatenated(value, literal);
			if (end < 0) continue;
			this.built.push(value);
			value = { text: text.slice(end), located: false, open: false, at: token.at };
		}
		return value;
	}

	/** The value of a name, a member of one, or a call to either. */
	private named(first: Token & { kind: "word" | "mark" }): Value {
		let name = first.text;
		for (;;) {
			const at = this.marked("?") && this.marked(".", 1) ? 2 : this.marked(".") ? 1 : 0;
			const member = this.tokens[this.pos + at];
			if (at === 0 || member?.kind !== "word") break;
			name += `.${member.text}`;
			this.pos += at + 1;
		}
		if (LOADS.test(name) && this.marked("(")) return this.call(name, first.at);
		const location = LOCATION.exec(name);
		if (location !== null) {
			const directory = /^dir/.test(location[1] ?? location[2]!);
			const value = {
				text: directory ? posix.dirname(this.file) : this.file,
				located: true,
				open: false,
				at: first.at,
			};
			// A method's result, as of `import.meta.url.replace(...)`, is taken for the location itself.
			if (this.marked("(")) this.arguments();
			return value;
		}
		if (this.marked("(")) return this.call(name, first.at);
		const known = this.names.get(name.replace(/\.(?:pathname|href)$/, ""));
		return known === undefined ? unknown(first.at) : { ...known, at: first.at };
	}

	/** What follows a value: a member or method of it, whose result is taken for it, or a non-null assertion. */
	private suffixed(value: Value): Value {
		for (;;) {
			if (this.marked("!") && !this.marked("=", 1)) this.pos++;
			else if (this.marked(".") && this.tokens[this.pos + 1]?.kind === "word") {
				this.pos += 2;
				if (this.marked("(")) this.arguments();
			} else return value;
		}
	}

	/** A call's arguments, which the reader follows no further. */
	private arguments(): void {
		this.pos++;
		this.use(this.group(")"));
	}

	private call(name: string, at: number): Value {
		this.pos++;
		const operands = this.group(")");
		const callee = name.slice(name.lastIndexOf(".") + 1);
		const args = operands.map((each) => this.either(each));
		const [first, ...rest] = args;
		if (first === undefined) return unknown(at);
		if (LOADS.test(name)) {
			this.use(operands.slice(1));
			if (first.located) this.built.push(first);
			else if (!first.open) this.specifiers.add(first.text);
			else if (/^\.\.?(?:\/|$)/.test(first.text))
				this.built.push(followed({ text: posix.dirname(this.file), located: true, open: false, at }, first, true));
			else if (first.start) this.prefixes.push({ ...first, text: first.start, at });
			return unknown(at);
		}
		if (callee === "join" || callee === "resolve")
			return globbed(rest.reduce((value, next) => followed(value, next, true), first));
		if (callee === "dirname" && first.located) return { ...first, text: `${first.text}/..` };
		if (SAME.has(callee)) return first;
		if (callee === "URL") {
			const base = rest[0];
			if (first.located || !base?.located) return first;
			// Relative to the directory of a file's URL, or to a directory's own, which ends in a slash.
			const directory = base.text.endsWith("/") ? base : { ...base, text: `${base.text}/..` };
			// A URL to `.` or `..` is a directory's own.
			const path = !first.open && /(?:^|\/)\.\.?$/.test(first.text) ? { ...first, text: `${first.text}/` } : first;
			return globbed(followed(directory, path, true));
		}
		this.use(operands);
		return unknown(at);
	}
}
