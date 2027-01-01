// The public docs hold together: every link and anchor in them, and every one the CLI prints, leads somewhere in this
// repository, and llms.txt names exactly the commands and `quest schema` targets the CLI has.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Nodes } from "mdast";

import { createCli } from "../packages/cli/src/commands/cli";
import { main, registerCommands } from "../packages/cli/src/main";
import { CHECKED_CONTEXT } from "../packages/cli/src/quest/rules";
import { CONTEXT, VISION } from "../packages/cli/src/quest/skills";
import { initRepository, run } from "../packages/cli/test/fixture";
import { markdown, rendered } from "../packages/core/src/doc";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPOSITORY = "https://github.com/kixel-ai/quest";

/** The pages whose links are checked. */
const PAGE = /^(?:(?:README|SETUP|CONTRIBUTING|AGENTS|VISION)\.md|llms\.txt|docs\/.+\.md)$/;

/** Repository files by path, with their text read on demand. */
interface Files {
	paths: ReadonlySet<string>;
	read(path: string): string;
}

/** `node` and everything under it. */
function* walk(node: Nodes): Generator<Nodes> {
	yield node;
	if ("children" in node) for (const child of node.children) yield* walk(child);
}

/** Each destination `text` links to, code excluded, with its line. */
function links(text: string): { line: number; target: string }[] {
	return [...walk(markdown(text))].flatMap((node) => {
		const line = node.position!.start.line;
		if (node.type === "link" || node.type === "image" || node.type === "definition")
			return [{ line, target: node.url }];
		if (node.type !== "html") return [];
		return [...node.value.matchAll(/\b(?:href|src)="([^"]*)"/g)].map(([, target]) => ({ line, target: target! }));
	});
}

/** The anchor GitHub gives each heading of `text`. */
function anchors(text: string): Set<string> {
	const found = new Set<string>();
	for (const node of walk(markdown(text))) {
		if (node.type !== "heading") continue;
		const slug = rendered(node)
			.trim()
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
			.replaceAll(" ", "-");
		let anchor = slug;
		for (let copy = 1; found.has(anchor); copy++) anchor = `${slug}-${copy}`;
		found.add(anchor);
	}
	return found;
}

/** Why `target`, as written in the file at `from`, leads nowhere in this repository, or null when it does or leaves it. */
function broken(files: Files, from: string, target: string): string | null {
	let local = target;
	const own = /^(?:\/(?:blob|tree)\/main(?=[/#]|$)|(?=#|$))(.*)$/.exec(
		target.startsWith(REPOSITORY) ? target.slice(REPOSITORY.length) : "/elsewhere",
	);
	// The repository's front page shows its README.
	if (own) local = own[1]!.startsWith("/") ? own[1]! : `/README.md${own[1]}`;
	else if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return null;

	const hash = local.indexOf("#");
	const path = decodeURIComponent(hash < 0 ? local : local.slice(0, hash));
	const anchor = hash < 0 ? null : decodeURIComponent(local.slice(hash + 1));
	const at =
		path === "" ? from : posix.join(path.startsWith("/") ? "." : posix.dirname(from), path).replace(/^\/|\/$/g, "");
	if (!files.paths.has(at)) {
		const directory = [...files.paths].some((file) => file.startsWith(`${at}/`));
		return directory && anchor === null ? null : `no ${at}`;
	}
	if (anchor === null) return null;
	// GitHub anchors a source's lines, and a Markdown page's headings.
	const known = at.endsWith(".md") ? anchors(files.read(at)).has(anchor) : /^L\d+(?:-L\d+)?$/.test(anchor);
	return known ? null : `no #${anchor} in ${at}`;
}

/** Every link in the pages, and every documentation URL in the packages' sources, that leads nowhere. */
function brokenLinks(files: Files): string[] {
	return [...files.paths].flatMap((path) => {
		const report = (line: number, target: string) => {
			const why = broken(files, path, target);
			return why === null ? [] : [`${path}:${line}: ${target}: ${why}`];
		};
		if (PAGE.test(path)) return links(files.read(path)).flatMap(({ line, target }) => report(line, target));
		if (!/^packages\/[^/]+\/src\/.*\.ts$/.test(path)) return [];
		return files
			.read(path)
			.split("\n")
			.flatMap((text, index) =>
				[
					...text
						.replaceAll(/\$\{DOCS\}/g, `${REPOSITORY}/blob/main/docs`)
						.matchAll(/https:\/\/github\.com\/[^\s`"'\\)>]+/g),
				]
					.map(([url]) => url.replace(/[.,;:]+$/, ""))
					.flatMap((url) => report(index + 1, url)),
			);
	});
}

/** The first word after `quest` in each of `text`'s code spans that runs a command, and the target of each `quest schema`. */
function named(text: string): { commands: Set<string>; schemas: Set<string> } {
	const commands = new Set<string>();
	const schemas = new Set<string>();
	for (const node of walk(markdown(text))) {
		if (node.type !== "inlineCode") continue;
		const command = /^quest (?:--root \S+ )?([a-z][a-z-]*)/.exec(node.value)?.[1];
		if (command !== undefined) commands.add(command);
		const schema = /^quest schema ([a-z][a-z -]*)$/.exec(node.value)?.[1];
		if (schema !== undefined) schemas.add(schema);
	}
	return { commands, schemas };
}

/** `texts` as `Files`. */
const fixture = (texts: Record<string, string>): Files => ({
	paths: new Set(Object.keys(texts)),
	read: (path) => texts[path]!,
});

test("a link to a missing file or heading is found, and one in code or to another site is not", () => {
	const files = fixture({
		"README.md": [
			"# Quest",
			"[a](docs/a.md) [b](docs/a.md#two-words--more) [c](#quest) [d](docs) [e](https://example.com/x#y)",
			"[a](docs/gone.md) [b](docs/a.md#gone) [c](#gone) [d](docs#gone) [e](../outside.md)",
			`<${REPOSITORY}/blob/main/docs/a.md#two-words--more-1> <${REPOSITORY}#quest> <${REPOSITORY}/pull/1#gone>`,
			`<${REPOSITORY}/blob/main/gone.md> <${REPOSITORY}#gone> [ref]`,
			'<img src="gone.svg"> `[code](gone.md)`',
			"",
			"```md\n[fence](gone.md)\n# Fenced\n```",
			"",
			"[ref]: gone-reference.md",
		].join("\n"),
		"docs/a.md": "## Two `words` & *more*\n\n## Two words & more\n\n[up](../README.md) [root](/README.md#fenced)\n",
		"docs/nested/page.md": "[a](gone.md) [b](../a.md)\n",
		"packages/cli/src/a.ts": `"\${DOCS}/a.md\\n" + "\${DOCS}/a.md#gone" + "See \${DOCS}/gone.md."\n`,
	});
	expect(brokenLinks(files)).toEqual([
		"README.md:3: docs/gone.md: no docs/gone.md",
		"README.md:3: docs/a.md#gone: no #gone in docs/a.md",
		"README.md:3: #gone: no #gone in README.md",
		"README.md:3: docs#gone: no docs",
		"README.md:3: ../outside.md: no ../outside.md",
		`README.md:5: ${REPOSITORY}/blob/main/gone.md: no gone.md`,
		`README.md:5: ${REPOSITORY}#gone: no #gone in README.md`,
		"README.md:6: gone.svg: no gone.svg",
		"README.md:13: gone-reference.md: no gone-reference.md",
		"docs/a.md:5: /README.md#fenced: no #fenced in README.md",
		"docs/nested/page.md:1: gone.md: no docs/nested/gone.md",
		`packages/cli/src/a.ts:1: ${REPOSITORY}/blob/main/docs/a.md#gone: no #gone in docs/a.md`,
		`packages/cli/src/a.ts:1: ${REPOSITORY}/blob/main/docs/gone.md: no docs/gone.md`,
	]);
});

test("every link in the docs and the CLI's help leads somewhere", () => {
	const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		// A file deleted but not yet staged is still listed.
		.filter((path) => path !== "" && existsSync(resolve(ROOT, path)));
	const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
	expect(listed.filter((path) => PAGE.test(path))).toContain("llms.txt");
	expect(brokenLinks({ paths: new Set(listed), read })).toEqual([]);
});

// The CLI's skills.test.ts checks the budgets on every platform. Check the published copies here.
test("always-loaded context and all primary language packs stay under budget and sync docs/context.md", () => {
	const docs = readFileSync(resolve(ROOT, "docs/context.md"), "utf8");
	expect(docs).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
});

test("shared base vision stays under budget, fits in planning skills, and syncs docs/vision.md", () => {
	const docs = readFileSync(resolve(ROOT, "docs/vision.md"), "utf8");
	expect(docs).toBe(VISION);
});

test("docs/context.md is the rules `quest context` prints in any checkout to an unhooked agent, for agents without the CLI", async () => {
	// An empty checkout adds neither language packs nor repository-specific rules.
	const out = await run("--root", initRepository(), "context");
	expect(out.code, out.stderr).toBe(0);
	expect(readFileSync(resolve(ROOT, "docs/context.md"), "utf8")).toBe(out.stdout);
});

test("llms.txt names exactly the CLI's commands and schemas", async () => {
	let stdout = "";
	const out = {
		stdout: (text: string) => {
			stdout += text;
		},
		stderr: () => {},
	};
	expect(await main(["schema"], out)).toBe(0);
	const cli = createCli([], out);
	registerCommands(cli);

	const { commands, schemas } = named(readFileSync(resolve(ROOT, "llms.txt"), "utf8"));
	// Commander adds `help` itself.
	expect([...commands].sort()).toEqual([...cli.program.commands.map((command) => command.name()), "help"].sort());
	expect([...schemas].sort()).toEqual(stdout.trim().split("\n").sort());
});
