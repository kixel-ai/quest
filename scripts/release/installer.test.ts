// Offline regressions for the release shell installer, run by a real `sh` against a local release.

import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../../packages/test-support/src/state";
import { mock, run } from "../shell";
import { render } from "./installer-release";

const TARGETS = ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu", "aarch64-apple-darwin"];

describe.skipIf(process.platform === "win32")("installer", () => {
	let work = "";
	let release = "";
	let installed = "";
	let env: Record<string, string | undefined> = {};

	/** Pack a `quest` that prints `text` (or exits 3 when null) as `target`'s archive. */
	const pack = (target: string, text: string | null) => {
		const build = join(work, "build", target);
		mkdirSync(build, { recursive: true });
		writeFileSync(join(build, "quest"), text === null ? "#!/bin/sh\nexit 3\n" : `#!/bin/sh\necho "${text}"\n`);
		chmodSync(join(build, "quest"), 0o755);
		execFileSync("tar", ["-czf", join(release, `quest-${target}.tar.gz`), "-C", build, "quest"]);
	};
	const sum = (omit?: string) => {
		const files = readdirSync(release).filter((name) => name.startsWith("quest-") && name !== omit);
		const sums = files.map(
			(name) =>
				`${createHash("sha256")
					.update(readFileSync(join(release, name)))
					.digest("hex")}  ${name}\n`,
		);
		writeFileSync(join(release, "SHA256SUMS"), sums.join(""));
	};
	const install = (overrides: Record<string, string> = {}, installer = join(release, "quest-installer.sh")) => {
		const ran = run("sh", [installer], { ...env, ...overrides });
		return { ...ran, output: ran.stdout + ran.stderr };
	};
	/** Install for `target`'s platform, which must succeed with its own binary and no leftovers. */
	const installs = (target: string, overrides: Record<string, string> = {}) => {
		const ran = install(overrides);
		expect(ran).toMatchObject({ status: 0 });
		expect(execFileSync(join(installed, "quest"), { encoding: "utf8" })).toBe(`quest 0.1.0 ${target}\n`);
		expect(readdirSync(installed)).toEqual(["quest"]);
		return ran.output;
	};
	const refuses = (overrides: Record<string, string> = {}) => {
		const ran = install(overrides);
		expect(ran.status).not.toBe(0);
		return ran.output;
	};

	beforeEach(() => {
		work = scratchDir("installer-");
		release = join(work, "release");
		installed = join(work, "install");
		const bin = join(work, "bin");
		mkdirSync(bin);
		mkdirSync(release);
		mock(
			bin,
			"uname",
			'#!/bin/sh\ncase "$1" in -s) echo "$INSTALL_TEST_OS" ;; -m) echo "$INSTALL_TEST_ARCH" ;; *) exit 1 ;; esac\n',
		);
		mock(bin, "sysctl", '#!/bin/sh\n[ "$1" = -n ] && [ "$2" = hw.optional.arm64 ] && echo "$INSTALL_TEST_ROSETTA"\n');
		for (const target of TARGETS) pack(target, `quest 0.1.0 ${target}`);
		writeFileSync(join(release, "quest-installer.sh"), render("kixel-ai/quest", "v0.2.0", ""));
		sum();
		env = {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			INSTALL_TEST_OS: "Linux",
			INSTALL_TEST_ARCH: "x86_64",
			INSTALL_TEST_ROSETTA: "0",
			QUEST_DOWNLOAD_URL: `file://${release}`,
			QUEST_INSTALL_DIR: installed,
		};
	});

	test("installs each platform's own binary, replacing an earlier one", () => {
		expect(installs("x86_64-unknown-linux-gnu")).toContain(`Add ${installed} to PATH`);
		installs("aarch64-unknown-linux-gnu", { INSTALL_TEST_ARCH: "aarch64" });
		installs("aarch64-unknown-linux-gnu", { INSTALL_TEST_ARCH: "arm64" });
		installs("aarch64-apple-darwin", { INSTALL_TEST_OS: "Darwin", INSTALL_TEST_ARCH: "arm64" });
		// A shell under Rosetta still gets the Apple silicon binary.
		installs("aarch64-apple-darwin", { INSTALL_TEST_OS: "Darwin", INSTALL_TEST_ROSETTA: "1" });
		expect(installs("x86_64-unknown-linux-gnu", { PATH: `${installed}:${env.PATH}` })).not.toContain("to PATH");
	});

	test("accepts binary-mode and CRLF checksums and a trailing slash on the download URL", () => {
		const sums = readFileSync(join(release, "SHA256SUMS"), "utf8");
		for (const altered of [sums.replaceAll("  ", " *"), sums.replaceAll("\n", "\r\n")]) {
			writeFileSync(join(release, "SHA256SUMS"), altered);
			installs("x86_64-unknown-linux-gnu");
		}
		// Real curl reads `//` in a file path as `/`, so record the URLs it is given.
		const log = join(work, "curl.log");
		mock(
			join(work, "bin"),
			"curl",
			`#!/bin/sh\nfor arg; do case $arg in file:*) printf '%s\\n' "$arg" >>"$INSTALL_TEST_LOG" ;; esac; done\nPATH=\${PATH#*:} exec curl "$@"\n`,
		);
		installs("x86_64-unknown-linux-gnu", { QUEST_DOWNLOAD_URL: `file://${release}/`, INSTALL_TEST_LOG: log });
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
			`file://${release}/quest-x86_64-unknown-linux-gnu.tar.gz`,
			`file://${release}/SHA256SUMS`,
		]);
	});

	test("concurrent installs each finish whole", async () => {
		// Hold every install after it copies its binary until all have, so they overlap.
		const count = 4;
		mkdirSync(join(work, "copied"));
		mock(
			join(work, "bin"),
			"chmod",
			`#!/bin/sh\n: >"$INSTALL_TEST_COPIED/$$"\nwhile [ "$(ls "$INSTALL_TEST_COPIED" | wc -l)" -lt ${count} ]; do sleep 0.01; done\nPATH=\${PATH#*:} exec chmod "$@"\n`,
		);
		const statuses = await Promise.all(
			Array.from(
				{ length: count },
				() =>
					new Promise((resolve, reject) => {
						const child = spawn("sh", [join(release, "quest-installer.sh")], {
							env: { ...env, INSTALL_TEST_COPIED: join(work, "copied") },
							stdio: "ignore",
						});
						child.on("error", reject);
						child.on("close", resolve);
					}),
			),
		);
		expect(statuses).toEqual(Array(count).fill(0));
		expect(execFileSync(join(installed, "quest"), { encoding: "utf8" })).toBe("quest 0.1.0 x86_64-unknown-linux-gnu\n");
		expect(readdirSync(installed)).toEqual(["quest"]);
	});

	test("keeps the earlier install when the new binary does not run here", () => {
		installs("x86_64-unknown-linux-gnu");
		pack("aarch64-apple-darwin", null);
		sum();
		expect(refuses({ INSTALL_TEST_OS: "Darwin", INSTALL_TEST_ARCH: "arm64" })).toContain(
			"the aarch64-apple-darwin binary does not run on this machine",
		);
		expect(execFileSync(join(installed, "quest"), { encoding: "utf8" })).toBe("quest 0.1.0 x86_64-unknown-linux-gnu\n");
	});

	test("installs nothing for unsupported platforms, bad checksums, or missing files", () => {
		refuses({ INSTALL_TEST_OS: "FreeBSD" });
		refuses({ INSTALL_TEST_OS: "Windows_NT" });
		sum("quest-aarch64-unknown-linux-gnu.tar.gz");
		expect(refuses({ INSTALL_TEST_ARCH: "aarch64" })).toContain(
			"checksum mismatch for quest-aarch64-unknown-linux-gnu.tar.gz",
		);
		sum();
		cpSync(join(release, "quest-aarch64-apple-darwin.tar.gz"), join(release, "quest-x86_64-unknown-linux-gnu.tar.gz"));
		expect(refuses()).toContain("checksum mismatch for quest-x86_64-unknown-linux-gnu.tar.gz");
		rmSync(join(release, "quest-x86_64-unknown-linux-gnu.tar.gz"));
		refuses();
		rmSync(join(release, "SHA256SUMS"));
		refuses({ INSTALL_TEST_ARCH: "aarch64" });
		expect(existsSync(installed)).toBe(false);
	});

	test("refuses to run the unreleased template", () => {
		const template = fileURLToPath(new URL("installer.sh", import.meta.url));
		const { QUEST_DOWNLOAD_URL: _, ...unset } = env;
		env = unset;
		const ran = install({}, template);
		expect(ran.status).not.toBe(0);
		expect(ran.output).toContain("unreleased template");
	});

	// A release's installer downloads from the repository that published it, a fork's included.
	test.each(["kixel-ai/quest", "steelhead99x/quest"])("downloads %s's own release", (repository) => {
		const log = join(work, "curl.log");
		mock(
			join(work, "bin"),
			"curl",
			'#!/bin/sh\nfor arg; do case $arg in https://*) printf \'%s\\n\' "$arg" >>"$INSTALL_TEST_LOG" ;; esac; done\nexit 22\n',
		);
		const { QUEST_DOWNLOAD_URL: _, ...published } = env;
		env = { ...published, INSTALL_TEST_LOG: log };
		const installer = join(work, "quest-installer.sh");
		writeFileSync(installer, render(repository, "v0.2.0", "v0.1.0"));
		const intel = install({ INSTALL_TEST_OS: "Darwin" }, installer);
		expect(intel.status).not.toBe(0);
		expect(intel.output).toContain(
			`Intel Macs are unsupported in Quest v0.2.0. The last release for Intel Macs was v0.1.0: https://github.com/${repository}/releases/tag/v0.1.0`,
		);
		expect(existsSync(log) || existsSync(installed)).toBe(false);
		expect(install({}, installer).status).not.toBe(0);
		expect(readFileSync(log, "utf8")).toBe(
			`https://github.com/${repository}/releases/download/v0.2.0/quest-x86_64-unknown-linux-gnu.tar.gz\n`,
		);
	});
});

describe("installer-release", () => {
	const cli = fileURLToPath(new URL("installer-release.ts", import.meta.url));

	test("fills in the template's repository and tags", () => {
		const ran = run(process.execPath, ["--no-env-file", cli, "fork/quest", "v1.2.3", "v1.0.0"], process.env);
		expect(ran.status).toBe(0);
		expect(ran.stdout).toContain("repository='fork/quest'\ntag='v1.2.3'\nlast_intel_tag='v1.0.0'\n");
		expect(ran.stdout).not.toMatch(/@[A-Z_]+@/);
	});

	test("refuses bad arguments", () => {
		for (const args of [
			["kixel-ai/quest;rm", "v0.1.0"],
			["kixel-ai/quest", "v0.1.0;x"],
			["kixel-ai", "v0.1.0"],
			["kixel-ai/quest", "v0.2.0", "v0.1.0;x"],
			["kixel-ai/quest", "v0.2.0", "v0.1.0-rc.1"],
			["kixel-ai/quest"],
		])
			expect([args, run(process.execPath, ["--no-env-file", cli, ...args], process.env).status]).toEqual([
				args,
				args.length < 2 ? 2 : 1,
			]);
	});
});
