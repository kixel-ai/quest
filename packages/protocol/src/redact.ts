// biome-ignore-all lint/suspicious/noControlCharactersInRegex: handle ANSI terminal control sequences
/** GitHub tokens in generator, queue and fleet output. */
export function redactTokens(text: string): string {
	return text.replace(/(?:gh[oprsu]_|github_pat_)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, "[redacted token]");
}

/** An absolute path, also as a file URL or after a flag, but no part of a URL or relative path. */
const ABSOLUTE = /(?:file:\/\/|(?<![\w.…~/-])|(?<=(?<!\S)-[A-Za-z]))\/[^\s/:'"`<>()][^\s:'"`<>()]*/g;

export function redactPaths(text: string): string {
	return (
		text
			// Drives first, or the POSIX pattern takes what follows `C:`.
			.replace(/(?<![\w.…~/-])[A-Za-z]:[\\/][^\s:"'`<>|()]+/g, (path) => {
				const parts = path.split(/[\\/]/).filter(Boolean).slice(1);
				if (parts.length < 2) return path;
				return parts.length === 2 && /^Users$/i.test(parts[0]!) ? "…" : `…\\${parts.at(-1)}`;
			})
			.replace(ABSOLUTE, (path) => {
				const parts = path
					.replace(/^file:\/\//, "")
					.split("/")
					.filter(Boolean);
				if (parts.length < 2) return path;
				// A home directory's own name is its user's.
				return parts.length === 2 && /^(?:home|Users)$/.test(parts[0]!) ? "…" : `…/${parts.at(-1)}`;
			})
	);
}

export const SGR = /\x1b\[([0-9;]*)m/g;

// Scan each hyphenated identifier once for a sensitive name, including scoped suffixes like SIGNING_KEY_PRIVATE.
// A separate lookahead keeps repeated keywords in a long identifier from rescanning all possible suffixes.
const FIELD = String.raw`(?=[\w-]*(?:token|password|passwd|pwd|passphrase|secret|[_-]key|(?:api|access|private|secret|signing)key|access[_-]?signature|x-amz-(?:credential|signature))s?(?:[_-]|(?![\w-])))[\w-]+`;
const ASSIGNMENT = String.raw`${FIELD}(?:\\?["'])?[ \t]*(?::=|=>|==|:(?!:)|=)[ \t]*(?:(?:(?:\r?\n)[ \t]*)+(?=[\["'])|(?:(?:\r?\n)[ \t]+)+(?=\{))?`;
// Only a flag's value may follow a bare space: prose such as "unexpected token '}'" explains a failure.
const OPTION = String.raw`--?${FIELD}(?:\\?["'][ \t]*,[ \t]*(?:\r?\n[ \t]*)?|(?:\\?["'])?[ \t]+)`;

// A comma introducing another field ends a bare value, including [redacted] on the Worker's second pass.
// A quote after any other prefix (byte strings, debug wrappers) can still contain the secret.
const BARE = String.raw`[^\s"']+?(?=,[ \t]*["'][\w.-]+["'][ \t]*:|[\s"']|$)(?:(?:[ \t]+|(?<=[([=:b]))(?:"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?))?`;
const VALUE = String.raw`\\"(?:(?!\\")[^\n])*|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|${BARE}`;

// A credential can be an entire pretty-printed object or list. Ignore brackets inside
// strings and withhold the rest of a task when a value is truncated.
function containerEnd(text: string, start: number): number {
	let depth = 0;
	let quote = "";
	for (let i = start; i < text.length; i++) {
		const char = text[i]!;
		if (quote) {
			if (char === "\\") i++;
			else if (char === quote) quote = "";
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "[" || char === "{") depth++;
		else if ((char === "]" || char === "}") && --depth === 0) return i + 1;
	}
	return text.length;
}

function multilineQuotedEnd(text: string, start: number): number | undefined {
	const lineEnd = text.indexOf("\n", start);
	const first = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
	const wrapper = /^(?:b|[A-Za-z][\w]*\([^\n]*?)(["'])/.exec(first);
	const quoteStart = text[start] === '"' || text[start] === "'" ? start : wrapper ? start + wrapper[0].length - 1 : -1;
	if (quoteStart < 0) return undefined;
	const quote = text[quoteStart]!;
	for (let i = quoteStart + 1; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === quote) return i + 1;
	}
	return text.length;
}

/** Bound an incomplete multiline value to its line and any continuation lines. */
function indentedBlockEnd(text: string, start: number, sameIndentItems = false): number {
	const lineStart = text.lastIndexOf("\n", start - 1) + 1;
	const prefix = text.slice(lineStart, start);
	const baseIndent = /^[ \t]*/.exec(prefix)?.[0].length ?? 0;
	const firstEnd = text.indexOf("\n", start);
	if (firstEnd < 0) return text.length;
	let cursor = firstEnd + 1;
	let end = firstEnd;
	let included = false;
	while (cursor < text.length) {
		const lineEnd = text.indexOf("\n", cursor);
		const next = lineEnd < 0 ? text.length : lineEnd;
		const line = text.slice(cursor, next);
		if (!line.trim()) {
			if (included) end = next;
			if (lineEnd < 0) break;
			cursor = lineEnd + 1;
			continue;
		}
		const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
		if (
			indent < baseIndent ||
			(indent === baseIndent && !(sameIndentItems && /^(?:[-*]|\d+[.)])[ \t]+/.test(line.slice(indent))))
		)
			break;
		included = true;
		end = next;
		if (lineEnd < 0) break;
		cursor = lineEnd + 1;
	}
	return included ? end : firstEnd;
}

function redactFields(text: string): string {
	// Scan names independently of values. A logger like "moq_token_cli:" can take
	// "auth.token:" as its value, but must never hide that second field from the scan.
	const fields = new RegExp(String.raw`(?<![\w-])(?:${ASSIGNMENT}|${OPTION})`, "gi");
	const value = new RegExp(VALUE, "y");
	let clean = "";
	let end = 0;
	for (let field = fields.exec(text); field; field = fields.exec(text)) {
		const start = fields.lastIndex;
		let next: number;
		if (text[start] === "(" || text.startsWith("vec![", start)) {
			next = text.indexOf("\n", start);
			if (next < 0) next = text.length;
			fields.lastIndex = next;
		} else if (text[start] === "[" || text[start] === "{") {
			// Even when the opener was masked as part of a bare value (auth.tokens=[),
			// the container can extend onto subsequent lines.
			next = containerEnd(text, start);
			fields.lastIndex = next;
			// An attached suffix can be a wrapped value or another field name.
			if (next >= end && next < text.length && !/[\s,;\]}]/.test(text[next]!)) {
				value.lastIndex = next;
				if (value.test(text)) next = value.lastIndex;
			}
		} else if ((text[start] === "|" || text[start] === ">") && /^[|>][+-]?(?:\r?\n|$)/.test(text.slice(start))) {
			next = indentedBlockEnd(text, start, true);
			fields.lastIndex = next;
		} else if (text[start] === "\r" || text[start] === "\n") {
			const declaration = text.slice(field.index, start);
			const afterBreak = start + (text[start] === "\r" && text[start + 1] === "\n" ? 2 : 1);
			const nextLine = afterBreak + (text.slice(afterBreak).match(/^[ \t]*/)?.[0].length ?? 0);
			if (declaration.includes(":") && (text[nextLine] === "[" || text[nextLine] === "{")) {
				next = containerEnd(text, nextLine);
			} else {
				next = indentedBlockEnd(text, start, true);
			}
			if (next === start) continue;
			fields.lastIndex = next;
		} else {
			if (start < end) continue;
			if (/^["'][\w.-]+["'][ \t]*:/.test(text.slice(start))) {
				next = text.indexOf("\n", start);
				if (next < 0) next = text.length;
				fields.lastIndex = next;
				if (field.index >= end) clean += `${text.slice(end, start)}[redacted]`;
				end = Math.max(end, next);
				continue;
			}
			const multiline = multilineQuotedEnd(text, start);
			if (multiline !== undefined && text.indexOf("\n", start) < multiline) {
				next = multiline;
				fields.lastIndex = next;
				if (field.index >= end) clean += `${text.slice(end, start)}[redacted]`;
				end = Math.max(end, next);
				continue;
			}
			value.lastIndex = start;
			if (!value.test(text)) continue;
			next = value.lastIndex;
			if (text[next] === "'" && /[\p{L}\p{N}_]/u.test(text[next + 1] ?? "")) {
				const lineEnd = text.indexOf("\n", next);
				next = lineEnd < 0 ? text.length : lineEnd;
			}
		}
		// Overlapping fields share a single replacement.
		if (field.index >= end) clean += `${text.slice(end, start)}[redacted]`;
		end = Math.max(end, next);
	}
	return clean + text.slice(end);
}

function redactCredentials(text: string): string {
	return redactFields(
		text
			// First, since a field's value would swallow only the key's opening line. A truncated
			// private key has no reliable end marker, so withhold the rest of that task.
			.replace(
				/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g,
				"[private key]",
			)
			.replace(
				/\b((?:bearer|basic)[ \t]+)(?:\\?"[^"\r\n]*\\?"|\\?'[^'\r\n]*\\?'|[^ \t\r\n"'`,\]}>)]+)/gi,
				"$1[redacted]",
			)
			.replace(/\b((?:authorization|cookie|set-cookie)["']?[ \t]*[:=])[^\n]*/gi, "$1 [redacted]")
			// A netrc entry, whose tokens may have no recognizable prefix.
			.replace(/\b(login\s+\S+\s+password\s+)\S+/gi, "$1[redacted]"),
	);
}

/** Strip terminal instructions, retaining only SGR for the HTML viewer. Match secrets against
 * the plain text so color changes and invisible controls can't split a token. */
export function redactCiText(input: string, color: boolean): string {
	const styled = input
		.replace(/\r\n?/g, "\n")
		.replace(/\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?/g, "")
		.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, (code) =>
			code.endsWith("m") && /^\x1b\[[0-9;]*m$/.test(code) ? code : "",
		)
		.replace(/[^\P{C}\n\t\x1b]/gu, "")
		.replace(/\x1b(?!\[[0-9;]*m)/g, "");
	const plain = styled.replace(SGR, "");
	const clean = redactPaths(
		redactTokens(
			redactCredentials(plain)
				.replace(/(:\/\/)[^\s/@]+@/g, "$1")
				.replace(
					/(?:AKIA|ASIA)[0-9A-Z]{16}|(?:bws_|cfat_|cfut_|cf_)[\w-]+(?:[=:][^\s]+)?|0\.[\da-f-]{36}\.[\w-]+:[\w+/=-]+|(?:(?<![\w-])|(?<=\\[nrt])|(?<=%[\da-f]{2}))eyJ[\w-]+\.[\w-]+\.[\w-]+/gi,
					"[redacted]",
				),
		),
	);

	if (!color) return clean;
	// Redaction can remove lines but never adds them, so equal counts line up. Restyle each line
	// redaction left alone, and keep a redacted line's codes at its end so its color carries on as before.
	const [codes, before, after] = [styled, plain, clean].map((text) => text.split("\n")) as [
		string[],
		string[],
		string[],
	];
	if (after.length !== before.length) return clean;
	return after
		.map((line, i) => (line === before[i] ? codes[i] : line + (codes[i]!.match(SGR) ?? []).join("")))
		.join("\n");
}
