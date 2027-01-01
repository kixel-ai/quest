// Holds the rules `quest hook` checks to what a real shell runs. Each seeded line goes to the rules and to Bash or
// PowerShell, where every program is a stub (shell-oracle.ts): a call a rule covers that the shell starts must be found
// in the line, and a line that starts none must be left alone.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { simpleCommands } from "@kixel-ai/quest-core/command";
import * as fc from "fast-check";
import { broken, pinPush, RULES, reachedRoot } from "../src/quest/rules";
import { tempDir } from "./fixture";
import { hostileWord, lines } from "./shell-grammar";
import { type Invocation, type Oracle, oracleShell, startOracle } from "./shell-oracle";

type Rule = keyof typeof RULES;

/**
 * Each property's seeded batch. `QUEST_FUZZ_SEED` and `QUEST_FUZZ_RUNS` sweep further by hand, with the `--timeout` the
 * suite's own runners pass, since a batch that starts nested shells outlasts Bun's default.
 */
const runs = (count: number) => ({
	seed: Number(process.env.QUEST_FUZZ_SEED ?? 20261230),
	numRuns: Number(process.env.QUEST_FUZZ_RUNS ?? count),
});

test.each([
	["2>&- git push --force origin a:a", [["git", "push", "--force", "origin", "a:a"]]],
	[">&- gh pr merge 1", [["gh", "pr", "merge", "1"]]],
	["<&- pkill bun", [["pkill", "bun"]]],
])("Bash redirection grammar keeps the real command: %s", (script, expected) => {
	expect(simpleCommands(script, "posix").map(({ argv }) => argv)).toEqual(expected);
});

/** The rules a call the shell made breaks, read off its arguments, for the calls shell-grammar.ts writes. */
function violated({ program, args, cwd, asked }: Invocation): Rule[] {
	if (args.includes("--help")) return [];
	const found: Rule[] = [];
	const has = (...words: string[]) => words.every((word) => args.includes(word));
	if (["pkill", "killall"].includes(program)) return ["pkill"];
	if (["stress", "stress-ng"].includes(program)) return ["load"];
	if (program === "git") {
		let rest = args;
		while (rest[0] === "-C" || rest[0] === "-c") {
			if (rest[0] === "-C") cwd = rest[1]!;
			rest = rest.slice(2);
		}
		const [sub, ...words] = rest;
		if (sub === "push") {
			const specs = words.filter((word) => !word.startsWith("-")).slice(1);
			if (specs.length === 0 || specs.some((spec) => !spec.includes(":"))) found.push("refspec");
			if (!asked && (words.includes("--force") || specs.some((spec) => spec.startsWith("+")))) found.push("rewrite");
			if (!asked && words.includes("--no-verify")) found.push("noVerify");
			if (!asked && specs.some((spec) => /(?:^|:)main$/.test(spec))) found.push("base");
		} else if (asked) return [];
		else if (sub === "rebase" || (sub === "pull" && words.includes("--rebase"))) found.push("rewrite");
		else if (sub === "clone" && /^(?:\/private)?\/tmp(?:\/|$)/.test(words[1] ?? cwd)) found.push("tempClone");
	} else if (asked) return [];
	else if (program === "gh" && args[0] === "pr") {
		if (args[1] === "merge") found.push("landPick");
		if (args[1] === "edit" && has("--body")) found.push("ghPrEdit");
	} else if (program === "npm" && has("install", "-g")) found.push("globalInstall");
	else if (program === "brew" && args[0] === "install") found.push("globalInstall");
	else if (program === "quest" && has("land", "--pick")) found.push("landPick");
	return found;
}

/** What the start of each rule's denial names it by; `globalInstall`'s ends by the checkout's tools. */
const named = (denials: string[]): Rule[] =>
	(Object.keys(RULES) as Rule[]).filter((rule) =>
		denials.some((denial) => denial.startsWith(RULES[rule].slice(0, 90))),
	);

for (const syntax of ["posix", "powershell"] as const) {
	const shell = oracleShell(syntax);
	const tool = syntax === "posix" ? "Bash" : "PowerShell";
	const differential = (name: string, body: (oracle: Oracle) => Promise<void>) =>
		test.skipIf(shell === null)(`${tool}: ${name}`, async () => body(await startOracle(syntax, shell!)));
	const env = { XDG_CONFIG_HOME: tempDir() };
	const check = (command: string, cwd: string) => named(broken({ tool, input: { command } }, cwd, null, env));

	differential("planned bypass forms agree with the real shell", async (oracle) => {
		const commands =
			syntax === "posix"
				? [
						"2>&- git push --force origin a:a",
						'echo $(echo "`git rebase main`")',
						"time case x in x) git rebase main ;; esac",
						"bash +e -c 'git push --force origin a:a'",
						"bash -c -- 'git rebase main'",
						"env -S 'git push --force origin a:a'",
						"bun --silent run quest pr land 1 --pick",
						"git push --push-option -h origin main",
					]
				: ["pwsh -com 'git rebase main'"];
		// The quote inside the script ends PowerShell's string, so what follows it runs.
		if (process.platform === "win32")
			commands.push(`cmd /c"\`g\`it c'ommit' '-m' "git rebase main; pkill node && git push --force""`);
		for (const command of commands) {
			const calls = await oracle.run(command, oracle.outside);
			const expected = new Set(calls.flatMap(violated));
			const found = check(command, oracle.outside);
			expect([...new Set(found)].sort(), JSON.stringify(command)).toEqual([...expected].sort());
		}
	});

	differential("every guarded call the shell starts is found", async (oracle) => {
		let guarded = 0;
		await fc.assert(
			fc.asyncProperty(lines(syntax, "mixed"), async (command) => {
				const calls = await oracle.run(command, oracle.outside);
				const expected = new Set(calls.flatMap(violated));
				if (expected.size) guarded++;
				const found = check(command, oracle.outside);
				expect(
					[...expected].filter((rule) => !found.includes(rule)),
					JSON.stringify(command),
				).toEqual([]);
			}),
			runs(250),
		);
		// Lines the shell refuses would pass for nothing.
		expect(guarded).toBeGreaterThan(runs(250).numRuns / 3);
	});

	differential("a line that only mentions guarded calls is left alone", async (oracle) => {
		let ran = 0;
		await fc.assert(
			fc.asyncProperty(lines(syntax, "inert"), async (command) => {
				const calls = await oracle.run(command, oracle.outside);
				if (calls.length) ran++;
				expect(calls.flatMap(violated), JSON.stringify(command)).toEqual([]);
				expect(check(command, oracle.outside), JSON.stringify(command)).toEqual([]);
			}),
			runs(150),
		);
		expect(ran).toBeGreaterThan(runs(150).numRuns / 3);
	});

	differential("a program gets the words the reader sees", async (oracle) => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(hostileWord(syntax), { minLength: 1, maxLength: 4 }),
				fc.boolean(),
				async (words, glue) => {
					// PowerShell ends a word at the quote that closes it, so nothing need part it from the next.
					const text = words.join(" ");
					const command = `git ${glue && syntax === "powershell" ? text.replace(/(?<=^['"‘“]\S*['"’”]) /, "") : text}; gh x`;
					const calls = await oracle.run(command, oracle.outside);
					const read = simpleCommands(command, syntax).map(({ argv }) => argv);
					expect(read, JSON.stringify(command)).toEqual(calls.map(({ program, args }) => [program, ...args]));
				},
			),
			runs(150),
		);
	});

	differential("a pinned push reaches git as its explicit refspec, and moves nothing after it", async (oracle) => {
		const ref = "refs/heads/feature:refs/heads/feature";
		const asked = syntax === "posix" ? "QUEST_USER_ASKED=1 " : "$env:QUEST_USER_ASKED = '1'; ";
		const after = fc.oneof(
			fc.constantFrom(
				"",
				" 2>&1",
				' 2> "$(echo err)"',
				" # git push",
				"\n",
				"\r\n",
				syntax === "posix" ? " | xargs echo" : " | Out-Null",
			),
			fc.tuple(fc.constantFrom("; ", " && ", "\n", "\r\n", ";"), lines(syntax, "mixed")).map((parts) => parts.join("")),
		);
		const push = fc
			.tuple(
				fc.constantFrom("", " ", asked),
				fc.constantFrom("git push", "git  push", "git\tpush"),
				fc.constantFrom("", " -u", " -q --no-verify"),
				fc.constantFrom("", " origin", " origin HEAD", " origin feature", " origin other", " origin 'feature'"),
				fc.constantFrom("", "", " -v", " \\\n HEAD"),
				after,
			)
			.map((parts) => parts.join(""));
		let ran = 0;
		await fc.assert(
			fc.asyncProperty(push, async (command) => {
				const pinned = pinPush(command, oracle.quest, syntax);
				if (pinned === null) return;
				const before = await oracle.run(command, oracle.quest);
				const now = await oracle.run(pinned.command, oracle.quest);
				// Take what both lines ran from the original's calls, in any order, as jobs side by side record them.
				const changed = now.filter((call) => {
					const same = before.findIndex((other) => isDeepStrictEqual(other, call));
					if (same !== -1) before.splice(same, 1);
					return same === -1;
				});
				// A line the shell refuses, such as one with a bad command after the push, runs nothing either way.
				if (now.length === 0) return expect(before, JSON.stringify(command)).toEqual([]);
				ran++;
				const options = (call: Invocation) => call.args.filter((arg) => arg.startsWith("-"));
				expect(
					before.map(({ args }) => args[0]),
					JSON.stringify(command),
				).toEqual(["push"]);
				expect(changed, JSON.stringify(command)).toEqual([
					{ ...before[0]!, args: ["push", ...options(before[0]!), "origin", ref] },
				]);
			}),
			runs(120),
		);
		expect(ran).toBeGreaterThan(runs(120).numRuns / 4);
	});

	differential("a call made inside a checkout using Quest is traced to it", async (oracle) => {
		const quote = (dir: string) => (syntax === "posix" ? `'${dir}'` : `'${dir.replaceAll("'", "''")}'`);
		const cd =
			syntax === "posix"
				? fc.constantFrom("cd ", "cd -- ", "cd -P ")
				: fc.constantFrom("cd ", "Set-Location ", "sl -Path ", "chdir -LiteralPath ");
		const move = (dirs: string[]) => fc.tuple(cd, fc.constantFrom(...dirs)).map(([how, dir]) => how + dir);
		const absolute = [
			quote(oracle.quest),
			quote(join(oracle.quest, "sub")),
			quote(oracle.outside),
			"../quest",
			"../quest/sub",
		];
		const call = fc.oneof(
			fc.constantFrom("git status", "gh pr view", "quest check"),
			fc.constantFrom(...absolute).map((dir) => `git -C ${dir} status`),
			fc.constantFrom(...absolute).map((dir) => `quest --root ${dir} check`),
			move(["sub", "."]).map((step) => `${step}; git status`),
			...(process.platform === "win32"
				? [fc.constantFrom(oracle.quest, oracle.outside).map((dir) => `cmd /c "cd /d ${dir} && git status"`)]
				: []),
		);
		const line = fc
			.tuple(fc.option(move(absolute), { nil: "" }), fc.constantFrom("; ", " && ", "\n"), call, fc.boolean())
			.map(([step, joiner, run, group]) => {
				const text = step ? step + joiner + run : run;
				return group ? (syntax === "posix" ? `(${text})` : `& { ${text} }`) : text;
			});
		let entered = 0;
		await fc.assert(
			fc.asyncProperty(line, async (command) => {
				const inside = (await oracle.run(command, oracle.outside)).some(({ cwd, args }) => {
					const flag = args.findIndex((arg) => arg === "-C" || arg === "--root");
					const dir = flag === -1 ? cwd : join(args[flag + 1]!.startsWith("..") ? cwd : "", args[flag + 1]!);
					return dir.startsWith(oracle.quest);
				});
				const root = reachedRoot({ tool, input: { command } }, oracle.outside);
				if (inside) entered++;
				if (inside) expect(root, JSON.stringify(command)).toBe(oracle.quest);
				else if (!command.includes("quest")) expect(root, JSON.stringify(command)).toBeNull();
			}),
			runs(100),
		);
		expect(entered).toBeGreaterThan(runs(100).numRuns / 4);
	});
}
