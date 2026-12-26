// A generator's output is written by code a pull request controls, so it is bounded as it is read and carries nothing
// into the watcher's log or a comment but plain text.
import { stripVTControlCharacters } from "node:util";
import { redactPaths, redactTokens } from "@kixel-ai/quest-protocol/redact";
import { excerpt } from "./land-daemon";

/** How much of a stream's end is held in memory while its command runs. */
const HELD = 16 * 1024;
/** What a refusal shows of each stream. */
const SHOWN = 2_000;

/** The end of `stream`, starting on a whole line, read to its end so its writer never blocks. */
export async function streamTail(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	let cut = false;
	for await (const chunk of stream) {
		text += decoder.decode(chunk, { stream: true });
		if (text.length <= HELD) continue;
		text = text.slice(-HELD);
		cut = true;
	}
	// Half a line could show the end of a credential no pattern recognizes.
	return cut ? text.replace(/^[^\n]*\n?/, "") : text;
}

/**
 * The last lines of hostile command output as plain text: no terminal sequence, control or invisible character,
 * known form of credential, mention, or directory of an absolute path.
 */
export function plainTail(output: string): string {
	const credentialFree = redactTokens(
		stripVTControlCharacters(output)
			.replace(/[\r\n\u2028\u2029]+/g, "\n")
			.replaceAll("\t", " ")
			// Format characters reorder or hide text, as bidirectional overrides and zero-width spaces do.
			.replace(/[^\P{C}\n]/gu, ""),
	)
		.replace(/(:\/\/)[^\s/@]+@/g, "$1")
		.replace(
			/\b((?:bearer|basic)\s+|\w*(?:token|password|secret|[_-]key)s?["']?\s*[:=]\s*["']?)[^\s"']{8,}/gi,
			"$1[redacted]",
		);
	const text = redactPaths(credentialFree).replace(/(?<!\w)@(?=\w)/g, "[at]");
	const lines: string[] = [];
	let room = SHOWN;
	for (const line of text.split("\n").reverse()) {
		const trimmed = line.trimEnd().slice(0, room);
		if (trimmed === "") continue;
		lines.unshift(trimmed);
		room -= trimmed.length + 1;
		if (room <= 0) break;
	}
	return lines.join("\n");
}

/** `plain`, a {@link plainTail}, as a comment's block, where GitHub reads no Markdown, mention or marker. */
export const outputBlock = (plain: string): string =>
	plain ? `\n\nThe generator's last output:\n\n<pre>${excerpt(plain)}</pre>` : "";
