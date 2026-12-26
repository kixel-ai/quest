// biome-ignore-all lint/suspicious/noControlCharactersInRegex: handle ANSI terminal control sequences
/** GitHub tokens in generator, queue and fleet output. */
export function redactTokens(text: string): string {
	return text.replace(/(?:gh[oprsu]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted token]");
}

/** An absolute path, also as a file URL or after a flag, but no part of a URL or relative path. */
const ABSOLUTE = /(?:file:\/\/|(?<![\w.…~/-])|(?<=(?<!\S)-[A-Za-z]))\/[^\s/:'"`<>()][^\s:'"`<>()]*/g;

export function redactPaths(text: string): string {
	return text
		.replace(ABSOLUTE, (path) => {
			const parts = path
				.replace(/^file:\/\//, "")
				.split("/")
				.filter(Boolean);
			if (parts.length < 2) return path;
			// A home directory's own name is its user's.
			return parts.length === 2 && /^(?:home|Users)$/.test(parts[0]!) ? "…" : `…/${parts.at(-1)}`;
		})
		.replace(/\b[A-Za-z]:[\\/][^\r\n"'<>|]+/g, "[path]");
}

export const SGR = /\x1b\[([0-9;]*)m/g;

function redactCredentials(text: string): string {
	// Anchor field matches at word boundaries. Scanning a long identifier from every suffix is quadratic.
	return text
		.replace(/\b((?:bearer|basic)[ \t]+)\S+/gi, "$1[redacted]")
		.replace(/\b((?:authorization|cookie|set-cookie)["']?[ \t]*[:=])[^\n]*/gi, "$1 [redacted]")
		.replace(
			/\b(\w*(?:token|password|secret|[_-]key|access[_-]?signature)s?["']?(?:[ \t]*[:=][ \t]*|[ \t]+))("(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?|[^\s"']+)/gi,
			"$1[redacted]",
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
				.replace(
					/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
					"[private key]",
				)
				.replace(/(:\/\/)[^\s/@]+@/g, "$1")
				.replace(
					/(?:AKIA|ASIA)[0-9A-Z]{16}|(?:bws_|cfat_|cfut_|cf_)[\w-]+(?:[=:][^\s]+)?|0\.[\da-f-]{36}\.[\w-]+:[\w+/=-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+/gi,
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
