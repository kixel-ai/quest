import type { Block, SimpleCommand } from "./command";

/**
 * The simple commands of a script Windows' `cmd` runs, each word as a program built with Microsoft's C runtime splits
 * it. Only double quotes and `^` keep an operator as text: an apostrophe, `#`, `;`, backtick, or `$(…)` means nothing
 * here. Parentheses outside quotes always end a command, so the one after `for … in (…)` counts, and `%NAME%` stays as
 * written.
 */
export function cmdCommands(script: string): SimpleCommand[] {
	const commands: SimpleCommand[] = [];
	// `cmd /c` stops at the first line break, even inside quotes, and drops carriage returns.
	const line = script.split("\n", 1)[0]!.replaceAll("\r", "");
	let text = "";
	let start = 0;
	let joined: SimpleCommand["joined"];
	// A group runs in place, but may hang on the `if` or `for` before it.
	const blocks: Block[] = [];
	let stdin: SimpleCommand["stdin"];
	let writes: string[] = [];
	let i = 0;
	/** Read on from `i`, past quotes and carets, to the first character outside them that `stops` matches. */
	const readTo = (stops: RegExp): string => {
		let read = "";
		for (let quoted = false; i < line.length && (quoted || !stops.test(line[i]!)); i++) {
			if (line[i] === '"') quoted = !quoted;
			else if (line[i] === "^" && !quoted) i++;
			read += line[i] ?? "";
		}
		return read;
	};
	const endCommand = () => {
		// `@` only silences the echo of a command.
		const argv = splitArguments(text.replace(/^[\s,;=@]+/, ""));
		if (argv.length) {
			commands.push({
				argv,
				start,
				end: i,
				depth: 0,
				blocks: [...blocks],
				...(joined !== undefined && { joined }),
				...(joined === "|" && { detached: true }),
				...(stdin !== undefined && { stdin }),
				...(writes.length > 0 && { writes }),
			});
			joined = undefined;
		} else {
			// A redirection after a group, such as `(a & b) > file`, takes what its commands write.
			const last = commands.at(-1);
			if (last && writes.length) last.writes = [...(last.writes ?? []), ...writes];
		}
		text = "";
		stdin = undefined;
		writes = [];
	};
	while (i < line.length) {
		text += readTo(/[&|()<>]/);
		const operator = line[i];
		if (operator !== "<" && operator !== ">") {
			endCommand();
			const pair = line.slice(i, i + 2);
			if (pair === "&&" || pair === "||") joined = pair;
			else if (operator === "|") {
				joined = operator;
				if (commands.length) commands.at(-1)!.detached = true;
			} else if (operator === "(") blocks.push({ kind: "maybe" });
			else if (operator === ")") blocks.pop();
			i += joined === pair ? 2 : 1;
			start = i;
			continue;
		}
		// A digit that is a word of its own names the stream.
		const stream = /(?<=^|[\s,;=])\d$/.exec(text)?.[0];
		if (stream !== undefined) text = text.slice(0, -1);
		i += line.startsWith(">>", i) ? 2 : 1;
		const duplicates = line[i] === "&";
		if (duplicates) i++;
		while (/[\s,;=]/.test(line[i] ?? "")) i++;
		const file = readTo(/[\s,;=&|()<>]/).replaceAll('"', "");
		if (operator === ">" && !duplicates) writes.push(file);
		else if (operator === "<" && !duplicates && (stream ?? "0") === "0") stdin = { file };
	}
	endCommand();
	return commands;
}

/** The arguments a Windows program reads from its command line: backslashes escape only a quote they lead up to. */
function splitArguments(line: string): string[] {
	const words: string[] = [];
	let word: string | null = null;
	let quoted = false;
	for (const [part, slashes] of line.matchAll(/(\\+)"|""|./gs)) {
		if (slashes !== undefined) {
			word = (word ?? "") + "\\".repeat(slashes.length / 2);
			if (slashes.length % 2) word += '"';
			else quoted = !quoted;
		} else if (part === '""') word = (word ?? "") + (quoted ? '"' : "");
		else if (part === '"') {
			word ??= "";
			quoted = !quoted;
		} else if (quoted || !/\s/.test(part)) word = (word ?? "") + part;
		else if (word !== null) {
			words.push(word);
			word = null;
		}
	}
	return word === null ? words : [...words, word];
}

/**
 * The option that hands `cmd` its script, whose word may hold others before it and the script's start after it, as in
 * `/d/c"git status"`. Git Bash needs two slashes.
 */
export const CMD_SCRIPT = /^(?:\/{1,2}[a-z](?::\w+)?)*?\/{1,2}[ck]/i;

/**
 * The script `cmd` runs, given its words from `CMD_SCRIPT` on. Windows hands `cmd` one line, where the calling shell
 * quotes each word with a space outside its own quotes. `cmd` then drops the script's first and last quote, unless they
 * only quote the path of a program given arguments.
 */
export function cmdScript(words: string[]): string {
	const line = words
		.map((word) => (word === "" || /\s/.test(word.replace(/"[^"]*"/g, "")) ? `"${word}"` : word))
		.join(" ");
	const script = line.replace(/^"/, "").replace(CMD_SCRIPT, "").trimStart();
	if (/^"[a-z]:[^:"]*[\\/][^\s\\/:"]+"[^"]+$/i.test(script)) return script;
	return script.replace(/^"(.*)"/s, "$1");
}
