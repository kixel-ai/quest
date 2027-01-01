// Every `quest <command>` the README, docs, and shipped instructions name is one the CLI has.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Cli, createCli } from "../packages/cli/src/commands/cli";
import { registerCommands } from "../packages/cli/src/main";

const ROOT = join(import.meta.dirname, "..");
const FILES = [
	"README.md",
	"SETUP.md",
	"AGENTS.md",
	"VISION.md",
	"llms.txt",
	...readdirSync(join(ROOT, "docs"), { recursive: true, encoding: "utf8" })
		.map((name) => name.replaceAll("\\", "/"))
		// Decisions and spikes record the commands of their day.
		.filter((name) => name.endsWith(".md") && !/^(?:decisions|spikes)\//.test(name))
		.map((name) => `docs/${name}`),
	...readdirSync(join(ROOT, "packages/cli/assets"), { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".md"))
		.map((name) => `packages/cli/assets/${name.replaceAll("\\", "/")}`),
];

/** Names of GitHub checks, which read like commands. */
const CHECKS = ["land", "queue"];

function program(): Cli["program"] {
	const cli = createCli([], { stdout() {}, stderr() {} });
	registerCommands(cli);
	return cli.program;
}

/** The commands `text` names in inline code or on a line of a code block, less any an explicit `retired` introduces. */
function named(text: string): string[] {
	const inline = [...text.matchAll(/(?<!\bretired\s+)(?<!`)`(quest\s[^`]+)`/g)].map((match) => match[1]!);
	const blocks = [...text.matchAll(/^ *(?:\$ )?(quest [^\n]+)$/gm)].map((match) => match[1]!);
	const fenced = [...text.matchAll(/^( *)```(?:sh|console)\n([\s\S]*?)^\1```/gm)].map((match) => match[2]!).join("\n");
	return [...inline, ...blocks.filter((line) => fenced.includes(line))];
}

/** The first word of `line` that is no subcommand of the command before it, or null when all are. */
function unknown(line: string, root: Cli["program"]): string | null {
	const words = line.split(/\s+/).slice(1);
	if (words[0] === "--root") words.splice(0, 2);
	let at = root;
	for (const word of words) {
		// A placeholder, an option, or an argument ends the command's name.
		if (at.commands.length === 0 || !/^[a-z][a-z-]*$/.test(word)) return null;
		if (at === root && (word === "help" || CHECKS.includes(word))) return null;
		const next = at.commands.find((command) => command.name() === word || command.aliases().includes(word));
		// `quest gate <command>` runs any program, so what follows a command that takes arguments may be one.
		if (next === undefined) return at.registeredArguments.length > 0 ? null : word;
		at = next;
	}
	return null;
}

test("documentation names only commands the CLI has", () => {
	const root = program();
	const stale = FILES.flatMap((file) =>
		named(readFileSync(join(ROOT, file), "utf8"))
			.filter((line) => unknown(line, root) !== null)
			.map((line) => `${file}: ${line}`),
	);
	expect(stale).toEqual([]);
});

test("a retired or misspelled command is stale unless a legacy note introduces it", () => {
	const root = program();
	const stale = (text: string) => named(text).filter((line) => unknown(line, root) !== null);
	expect(stale("Run `quest implementer`, `quest break 7`, or `quest --root x records nope`.")).toEqual([
		"quest implementer",
		"quest break 7",
		"quest --root x records nope",
	]);
	expect(stale("```console\n$ quest implementer\nquest: 3 documents ok\n```\n")).toContain("quest implementer");
	expect(
		stale("The retired `quest advise`, `quest gate cargo test`, `quest <command> --help`, `quest pr list`."),
	).toEqual([]);
});
