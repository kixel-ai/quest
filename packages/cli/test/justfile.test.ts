import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./fixture";

const justfile = fileURLToPath(new URL("../../../justfile", import.meta.url));

/** The `_test` recipe's script, run by Bash itself since the hosted Windows runners have no Just. */
function testRecipe(): string {
	const [, body] = /^_test tier tag \*args:\r?\n((?: {4}.*\r?\n|\r?\n)+)/m.exec(readFileSync(justfile, "utf8"))!;
	return body!.replace(/^ {4}/gm, "").replaceAll("\r\n", "\n");
}

// On Windows this reads the real jq's CRLF output, which once left a `\r` on every name but the last.
test("without Nix, `just _test` hands `quest test` each selected task's exact name", () => {
	const dir = tempDir();
	const log = join(dir, "args.json");
	const query = {
		include: [
			{ task: "windows-install", tier: null },
			{ task: "windows-check", tier: "nightly" },
			{ task: "package-cli", tier: "gate" },
			{ task: "windows-test", tier: "nightly" },
		],
	};
	// Stands in for this checkout's CLI, which the recipe runs from its working directory.
	const src = join(dir, "packages", "cli", "src");
	mkdirSync(src, { recursive: true });
	writeFileSync(
		join(src, "bin.ts"),
		`const args = process.argv.slice(2);
if (args.includes("--json")) console.log(${JSON.stringify(JSON.stringify(query))});
else await Bun.write(${JSON.stringify(log)}, JSON.stringify(args));
`,
	);
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.QUEST_DEV_SHELL;
	const path = Object.keys(env).find((name) => name.toUpperCase() === "PATH")!;
	env[path] = env[path]!.split(delimiter)
		.filter((entry) => !existsSync(join(entry, "nix")))
		.join(delimiter);

	const script = join(dir, "recipe.sh");
	writeFileSync(script, testRecipe());
	const ran = spawnSync("bash", [script, "gate", ""], { cwd: dir, env, encoding: "utf8" });
	expect(ran.status, ran.stderr).toBe(0);
	const args: string[] = JSON.parse(readFileSync(log, "utf8"));
	expect(args.filter((_, index) => args[index - 1] === "--only")).toEqual(["windows-check", "windows-test"]);
});
