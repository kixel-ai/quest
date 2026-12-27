import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { HELP, parseOptions } from "../src/options";

const run = (...args: string[]) =>
	spawnSync(process.execPath, ["--no-env-file", join(import.meta.dirname, "../src/bin.ts"), ...args], {
		encoding: "utf8",
	});

test("only --app-id is required, and the rest take their defaults", () => {
	expect(parseOptions(["--app-id", "1"])).toEqual({
		root: ".",
		options: { appId: "1", method: "squash", batchSize: 8, timeout: 60, state: "" },
	});
	expect(parseOptions(["--app-id", "1", "--method", "merge"])?.options.batchSize).toBe(1);
});

test("every flag reaches its option, and --candidate-check repeats", () => {
	const args = ["--root", "r", "--base", "b", "--method=merge", "--batch-size=1", "--timeout", "5", "--state", "s"];
	args.push("--app-id", "2", "--generator", "g", "--alert-url", "https://a.example", "--refuse-forks");
	args.push("--dependabot", "--deny", "**/flake.lock", "--deny", "docs/", "--allow", "Cargo.lock", "--allow-major");
	args.push("--candidate-check", "one", "--candidate-check", "two (from app 3)");
	expect(parseOptions(args)).toEqual({
		root: "r",
		options: {
			base: "b",
			method: "merge",
			batchSize: 1,
			timeout: 5,
			state: "s",
			appId: "2",
			generator: "g",
			alertUrl: "https://a.example",
			refuseForks: true,
			dependabot: { deny: ["**/flake.lock", "docs/"], allow: ["Cargo.lock"], allowMajor: true },
			candidateChecks: [
				{ name: "one", source: "unique" },
				{ name: "two", source: "pinned", app: 3 },
			],
		},
	});
});

test("--dependabot alone allows nothing it holds by default", () => {
	const options = parseOptions(["--app-id", "1", "--dependabot"])?.options;
	expect(options?.dependabot).toEqual({ deny: [], allow: [], allowMajor: false });
});

test.each([
	[[], "--app-id <id> is required"],
	[["--app-id", "1", "--nope"], "--nope"],
	[["--app-id", "1", "extra"], "extra"],
	[["--app-id"], "--app-id"],
	[["--app-id", "1", "--method", "rebase"], "--method must be squash or merge"],
	[["--app-id", "1", "--method", "merge", "--batch-size", "2"], "--batch-size above 1 needs --method squash"],
	[["--app-id", "1", "--batch-size", "0"], "--batch-size must be a positive safe integer"],
	[["--app-id", "1", "--timeout", "1.5"], "--timeout must be a positive safe integer"],
	[["--app-id", "1", "--timeout", "9007199254740992"], "--timeout must be a positive safe integer"],
	[["--app-id", "1", "--deny", "docs/"], "--deny needs --dependabot"],
	[["--app-id", "1", "--allow", "Cargo.lock"], "--allow needs --dependabot"],
	[["--app-id", "1", "--allow-major"], "--allow-major needs --dependabot"],
	[["--app-id", "1", "--dependabot", "--allow", "/flake.lock"], '--allow "/flake.lock" is not a path pattern'],
	[["--app-id", "1", "--dependabot", "--deny", "/flake.lock"], '--deny "/flake.lock" is not a path pattern'],
	[["--app-id", "1", "--candidate-check", ""], "candidate-check must name a check context"],
])("%j is a usage error", (args, why) => {
	expect(() => parseOptions(args)).toThrow(why);
});

test("help exits 0, a usage error 2, and a runtime error 1", () => {
	for (const flag of ["-h", "--help"]) expect(run(flag)).toMatchObject({ status: 0, stdout: HELP, stderr: "" });
	const usage = run("--app-id", "1", "--nope");
	expect(usage).toMatchObject({ status: 2, stdout: "" });
	expect(usage.stderr).toStartWith("error: ");
	expect(run("--app-id", "1", "--root", join(import.meta.dirname, "missing")).status).toBe(1);
});
