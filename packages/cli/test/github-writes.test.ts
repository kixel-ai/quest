import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { externalGhWrite, ghHasOption, parseGhArguments } from "../src/quest/github-writes";
import { broken, RULES } from "../src/quest/rules";
import { tempDir } from "./fixture";

const ghHelp = JSON.parse(readFileSync(new URL("./fixtures/gh-help-v2.108.0.json", import.meta.url), "utf8")) as {
	ghVersion: string;
	commands: Record<string, { value: string[]; boolean: string[] }>;
};

test("the shared gh parser handles bundled short options and implicit POST", () => {
	expect(parseGhArguments(["api", "-iX", "PATCH", "repos/o/r/issues/7", "-f", "body=text"])).toEqual({
		words: ["api", "repos/o/r/issues/7"],
		method: "PATCH",
		hasBody: true,
		fields: [{ name: "body", value: "text", typed: false }],
	});
	expect(parseGhArguments(["api", "-sF", "body=text", "repos/o/r/issues/7"])).toEqual({
		words: ["api", "repos/o/r/issues/7"],
		hasBody: true,
		fields: [{ name: "body", value: "text", typed: true }],
	});
	expect(parseGhArguments(["api", "-q.head.ref", "repos/o/r/pulls/7"])).toMatchObject({
		words: ["api", "repos/o/r/pulls/7"],
		hasBody: false,
	});
	expect(parseGhArguments(["pr", "create", "-tRelease"])).toMatchObject({ words: ["pr", "create"] });
});

test("the shared parser gives external writes and hook rules the same REST target", () => {
	const external = (owner: string) => owner.toLowerCase() === "elsewhere";
	for (const args of [
		["api", "-X", "PATCH", "repos/elsewhere/project/issues/7", "-f", "body=text"],
		["api", "-iX", "PATCH", "repos/elsewhere/project/pulls/7", "-f", "body=text"],
		["api", "-sF", "body=text", "repos/elsewhere/project/issues/7/comments"],
	])
		expect(externalGhWrite(args, { known: false }, "mine/project", external), args.join(" ")).toBe(true);
	expect(
		externalGhWrite(["api", "repos/mine/project/issues/7/comments"], { known: false }, "mine/project", external),
	).toBe(false);
	expect(externalGhWrite(["api", "graphql", "-f", "query=$Q"], { known: false }, "elsewhere/project", external)).toBe(
		true,
	);
	expect(externalGhWrite(["api", "graphql", "-f", "query=\0"], { known: false }, "elsewhere/project", external)).toBe(
		true,
	);
	expect(
		externalGhWrite(
			["api", "graphql", "-f", "query=query($owner: String!) { repository(owner: $owner) { id } }", "-f", "owner=o"],
			{ known: false },
			"elsewhere/project",
			external,
		),
	).toBe(false);
});

test("a GraphQL query on stdin is a write only when it could hold a mutation", () => {
	const write = (query: string, stdin?: "text") =>
		externalGhWrite(["api", "graphql", "-F", "query=@-"], { known: false }, "elsewhere/project", () => true, {
			dir: { known: false },
			stdin,
			line: `gh api graphql -F query=@- <<'EOF'\n${query}\nEOF`,
		});
	expect(write("query { viewer { login } }", "text")).toBe(false);
	expect(write("mutation { addStar(input: {}) { clientMutationId } }", "text")).toBe(true);
	// GraphQL's own variables are text in a quoted here-document or here-string, and the shell's anywhere else.
	const input = (line: string) =>
		externalGhWrite(["api", "graphql", "--input", "-"], { known: false }, "elsewhere/project", () => true, {
			dir: { known: false },
			stdin: "text",
			line: `gh api graphql --input - ${line}`,
		});
	for (const literal of [
		`<<'EOF'\n{"query":"query($a: ID!) { x }"}\nEOF`,
		`<<-"EOF"\n{"query":"query($a: ID!) { x }"}\nEOF`,
		`<<< '{"query":"query($a: ID!) { x }"}'`,
	])
		expect([literal, input(literal)]).toEqual([literal, false]);
	for (const expanded of [
		'<<< "$payload"',
		"<<< $payload",
		"<<< '{}'$payload",
		"<<EOF\n$payload\nEOF",
		"<<-EOF\n`x`\nEOF",
	])
		expect([expanded, input(expanded)]).toEqual([expanded, true]);
	// A pipe's text is unknown, and the hook's own stdin is not the command's.
	expect(write("")).toBe(true);
	for (const option of ["query=@/dev/stdin", "query=@/dev/fd/0"])
		expect(externalGhWrite(["api", "graphql", "-F", option], { known: false }, "elsewhere/project", () => true)).toBe(
			true,
		);
});

test("subcommand tables keep boolean merge flags and value flags distinct", () => {
	expect(parseGhArguments(["pr", "merge", "7", "-m", "-r", "-a"])).toMatchObject({ words: ["pr", "merge", "7"] });
	expect(parseGhArguments(["api", "-p", "raw", "repos/o/r/issues/7"])).toMatchObject({
		words: ["api", "repos/o/r/issues/7"],
	});
	expect(ghHasOption(["pr", "comment", "7", "--body", "-h"], ["-h", "--help"])).toBe(false);
	expect(ghHasOption(["pr", "comment", "7", "--help"], ["-h", "--help"])).toBe(true);
});

test("random boolean merge flag permutations never consume the PR number or target", () => {
	const flags = ["-m", "-r", "-a"] as const;
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...flags), { maxLength: 8 }), (permutation) => {
			expect(parseGhArguments(["pr", "merge", "7", ...permutation, "target"]).words).toEqual([
				"pr",
				"merge",
				"7",
				"target",
			]);
		}),
		{ numRuns: 100 },
	);
});

test("gh parser follows the independent gh 2.108.0 help fixture", () => {
	for (const [command, table] of Object.entries(ghHelp.commands)) {
		const path = command === "api" ? ["api", "repos/o/r/issues/7"] : command.split(" ");
		for (const flag of table.value) {
			const parsed = parseGhArguments([...path, flag, "VALUE", "7"]);
			expect(parsed.words, `${command} ${flag}`).toEqual([...path, "7"]);
			expect(ghHasOption([...path, flag, "VALUE", "7"], [flag]), `${command} ${flag}`).toBe(true);
		}
		for (const flag of table.boolean) {
			const parsed = parseGhArguments([...path, flag, "7"]);
			expect(parsed.words, `${command} ${flag}`).toEqual([...path, "7"]);
		}
	}
});

/** One option as a command line writes it, and the flags it gives. */
type Written = { args: string[]; flags: string[] };

/** Options `table` allows, each in every form gh takes, with operands that look like options themselves. */
const writtenOptions = ({ value, boolean }: { value: string[]; boolean: string[] }): fc.Arbitrary<Written[]> => {
	const operand = fc.constantFrom(
		"VALUE",
		"7",
		"-h",
		"--help",
		"-Fixed",
		"--body=x",
		"--log",
		"--disable-auto",
		"--",
		"a=b",
	);
	const short = (flags: string[]) => flags.filter((flag) => !flag.startsWith("--"));
	const valued = fc.tuple(fc.constantFrom(...value), operand, fc.boolean()).map(([flag, text, attached]) => ({
		args: !attached ? [flag, text] : flag.startsWith("--") ? [`${flag}=${text}`] : [flag + text],
		flags: [flag],
	}));
	const switches: fc.Arbitrary<Written>[] = boolean.length
		? [fc.constantFrom(...boolean).map((flag) => ({ args: [flag], flags: [flag] }))]
		: [];
	// Short switches run together, the last perhaps taking a value.
	const bundled: fc.Arbitrary<Written>[] = short(boolean).length
		? [
				fc
					.tuple(
						fc.uniqueArray(fc.constantFrom(...short(boolean)), { minLength: 1 }),
						fc.constantFrom(...short(value)),
						operand,
					)
					.map(([flags, last, text]) => ({
						args: [`-${[...flags, last].map((flag) => flag[1]).join("")}`, text],
						flags: [...flags, last],
					})),
			]
		: [];
	return fc.array(fc.oneof(valued, ...switches, ...bundled), { maxLength: 6 });
};

test("the gh parser and every rule on a gh option agree with the help fixture, however options are written", () => {
	const dir = tempDir();
	const env = { XDG_CONFIG_HOME: tempDir() };
	const quote = (word: string) => `'${word}'`;
	/** The rules a call breaks by the flags it gives alone, or null when the fixture's commands have none. */
	const expected: Record<string, (has: (...flags: string[]) => boolean) => Record<string, boolean>> = {
		"pr merge": (has) => ({ landPick: !has("--disable-auto") }),
		"pr edit": (has) => ({ ghPrEdit: has("-b", "--body", "-F", "--body-file") }),
		"run view": (has) => ({ ghJobLogs: has("-j", "--job") && has("--log", "--log-failed") }),
		// No operand here names a file that exists.
		"pr comment": (has) => ({ landPick: has("-F", "--body-file") }),
		"issue comment": (has) => ({ landPick: has("-F", "--body-file") }),
	};
	const judged = { landPick: 0, ghPrEdit: 0, ghJobLogs: 0 };
	fc.assert(
		fc.property(
			fc
				// Commands a rule reads come up more often.
				.constantFrom(
					...Object.entries(ghHelp.commands),
					...Object.entries(ghHelp.commands).filter(([command]) => command in expected),
				)
				.chain(([command, table]) => fc.tuple(fc.constant([command, table] as const), writtenOptions(table))),
			fc.nat(3).map((n) => n === 0),
			([[command, table], options], help) => {
				const path = command === "api" ? ["api", "repos/o/r/issues/7"] : command.split(" ");
				const args = [...path, ...options.flatMap((option) => option.args), ...(help ? ["--help"] : []), "7"];
				const given = new Set(options.flatMap(({ flags }) => flags));
				expect(parseGhArguments(args).words).toEqual([...path, "7"]);
				for (const flag of [...table.value, ...table.boolean])
					expect([flag, ghHasOption(args, [flag])]).toEqual([flag, given.has(flag)]);
				expect(ghHasOption(args, ["-h", "--help"])).toBe(help);
				const rules = expected[command]?.((...flags) => flags.some((flag) => given.has(flag)));
				if (!rules) return;
				const line = ["gh", ...args].map(quote).join(" ");
				const found = broken({ tool: "Bash", input: { command: line } }, dir, null, env);
				for (const [rule, breaks] of Object.entries(rules) as [keyof typeof judged, boolean][]) {
					const denied = found.some((denial) => denial.startsWith(RULES[rule].slice(0, 80)));
					expect([line, rule, denied]).toEqual([line, rule, breaks && !help]);
					if (denied) judged[rule]++;
				}
			},
		),
		{ seed: Number(process.env.QUEST_FUZZ_SEED ?? 20270101), numRuns: Number(process.env.QUEST_FUZZ_RUNS ?? 400) },
	);
	// A rule no case broke would pass for nothing.
	for (const count of Object.values(judged)) expect(count).toBeGreaterThan(0);
});

test("only a write that names no repository asks the directory for its owner", () => {
	const nowhere = { known: true, path: "/nonexistent" } as const;
	const external = (owner: string) => owner !== "mine";
	const pull = "https://github.com/mine/project/pull/7";
	for (const args of [
		["pr", "comment", "7", "--repo", "mine/project"],
		["pr", "close", pull],
		["pr", "view", "7"],
	])
		for (const dir of [nowhere, { known: false } as const])
			expect(externalGhWrite(args, dir, undefined, external), args.join(" ")).toBe(false);
	// Asking git in a directory that is not there fails.
	expect(() => externalGhWrite(["pr", "comment", "7"], nowhere, undefined, external)).toThrow();
	expect(externalGhWrite(["pr", "comment", "7"], { known: false }, undefined, external)).toBe(true);
});
