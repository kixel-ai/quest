// Command names in documentation are just text. Only the print builtins run, with an empty directory as PATH.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fc from "fast-check";
import { broken } from "../src/quest/rules";
import { which } from "../src/sys/program";
import { tempDir } from "./fixture";

const topic = fc.constantFrom("git rebase", "git push origin main", "gh pr merge", "npm install -g", "quest pr land");
const separator = fc.constantFrom(" and ", " # ", " | ", " && ", " ; ", " <# example #> ");

for (const tool of ["Bash", "PowerShell"] as const) {
	const bash = tool === "Bash";
	const shell = which(bash ? "bash" : "pwsh", process.env);
	// bash.exe on Windows can be the WSL launcher. Use native PowerShell there.
	const skip = process.platform === "win32" ? bash : !bash && !shell;
	test.skipIf(skip)(`${tool} prints quoted command examples without a rule finding`, () => {
		if (!shell) throw new Error(`${tool} is required on ${process.platform}`);
		const cwd = tempDir();
		const print = bash ? fc.constantFrom("echo", "printf '%s\\n'") : fc.constant("echo");
		const quotes = fc.constantFrom(["'", "'"], ['"', '"'], bash ? ["$'", "'"] : ["@'\n", "\n'@"]);
		const lines: string[] = [];
		const expected: string[] = [];
		fc.assert(
			fc.property(print, quotes, topic, separator, topic, (builtin, [open, close], first, join, last) => {
				const text = first + join + last;
				// Keep the entire argument literal under every quoting style, even as the examples grow.
				expect(text).toMatch(/^[a-zA-Z0-9 #|&;<>-]+$/);
				const command = `${builtin} ${open}${text}${close}`;
				expect(broken({ tool, input: { command } }, cwd), command).toEqual([]);
				lines.push(command);
				expected.push(text);
			}),
			{ seed: 20261229, numRuns: 200 },
		);

		// Amortize shell startup over the batch. Check every line, including the final newline.
		const args = bash ? ["--noprofile", "--norc", "-c"] : ["-NoProfile", "-NonInteractive", "-Command"];
		const output = execFileSync(shell, [...args, lines.join("\n")], {
			cwd,
			encoding: "utf8",
			env: {
				PATH: cwd,
				HOME: cwd,
				USERPROFILE: cwd,
				SystemRoot: process.env.SystemRoot,
				POWERSHELL_TELEMETRY_OPTOUT: "1",
				POWERSHELL_UPDATECHECK: "Off",
			},
		});
		expect(output.replaceAll("\r\n", "\n")).toBe(`${expected.join("\n")}\n`);
	});
}
