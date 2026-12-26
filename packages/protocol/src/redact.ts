// biome-ignore-all lint/suspicious/noControlCharactersInRegex: handle ANSI terminal control sequences
/** GitHub tokens in generator, queue and fleet output. */
export function redactTokens(text: string): string {
	return text.replace(/(?:gh[oprsu]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted token]");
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
const ASSIGNMENT = String.raw`${FIELD}(?:\\?["'])?[ \t]*(?::=|=>|==|:(?!:)|=)[ \t]*`;
// Only a flag's value may follow a bare space: prose such as "unexpected token '}'" explains a failure.
const OPTION = String.raw`--?${FIELD}(?:\\?["'][ \t]*,[ \t]*|(?:\\?["'])?[ \t]+)`;

// A comma introducing another field ends a bare value, including [redacted] on the Worker's second pass.
// A quote after any other prefix (byte strings, debug wrappers) can still contain the secret.
const BARE = String.raw`[^\s"']+?(?=,[ \t]*["'][\w.-]+["'][ \t]*:|[\s"']|$)(?:[ \t]*["'][^\n]*)?`;
// Mask the rest of the line for lists and nested credentials. A logger like "moq_token_cli:"
// can consume the next field's name as its value, and a secret can itself look like an assignment.
const VALUE = String.raw`(?:(?:\[(?=[ \t]*["'])|${ASSIGNMENT}|${OPTION})[^\n]*|\\"(?:(?!\\")[^\n])*|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|${BARE})`;
const ASSIGNED = new RegExp(String.raw`((?<![\w-])${ASSIGNMENT})${VALUE}`, "gi");
const FLAG = new RegExp(String.raw`((?<![\w-])${OPTION})${VALUE}`, "gi");

function redactCredentials(text: string): string {
	return (
		text
			// First, since a field's value would swallow only the key's opening line. A truncated
			// private key has no reliable end marker, so withhold the rest of that task.
			.replace(
				/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g,
				"[private key]",
			)
			.replace(/\b((?:bearer|basic)[ \t]+)\S+/gi, "$1[redacted]")
			.replace(/\b((?:authorization|cookie|set-cookie)["']?[ \t]*[:=])[^\n]*/gi, "$1 [redacted]")
			// A netrc entry, whose tokens may have no recognizable prefix.
			.replace(/\b(login\s+\S+\s+password\s+)\S+/gi, "$1[redacted]")
			.replace(ASSIGNED, "$1[redacted]")
			.replace(FLAG, "$1[redacted]")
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
	// Only a private key removes lines, and nothing adds any, so equal counts line up. Restyle each line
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
