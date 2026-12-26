// Offline regressions for install-check.sh's tag selection, native targets, and fresh installations, run by a real
// bash against mocked installers.

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../../packages/test-support/src/state";
import { mock, run } from "../shell";

const SCRIPT = fileURLToPath(new URL("install-check.sh", import.meta.url));

// The installed binary every mock installer writes: it prints INSTALL_TEST_VERSION.
const QUEST = `#!/usr/bin/env bash
[[ $1 == --version ]] || exit 1
printf '%s\\n' "$INSTALL_TEST_VERSION"
`;

const MISE = `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  use)
    [[ $2 == --pin && $3 == "github:$RELEASE_REPOSITORY@0.1.0" ]]
    [[ ! -e $MISE_DATA_DIR && ! -e $MISE_CACHE_DIR && ! -e $MISE_CONFIG_DIR ]]
    [[ $PWD == "$RUNNER_TEMP"/quest-install.*/project ]]
    printf '%s\\n' "mise $3" >> "$INSTALL_TEST_LOG"
    if [[ \${INSTALL_TEST_MISSING:-0} == 1 ]]; then exit 0; fi
    mkdir -p "$MISE_DATA_DIR/installs/quest"
    cat > "$MISE_DATA_DIR/installs/quest/quest" <<'QUEST'
${QUEST}QUEST
    chmod +x "$MISE_DATA_DIR/installs/quest/quest"
    ;;
  which)
    if [[ \${INSTALL_TEST_FALLBACK:-0} == 1 ]]; then
      echo "$RUNNER_TEMP/stale-quest"
    else
      echo "$MISE_DATA_DIR/installs/quest/quest"
    fi
    ;;
  *) exit 1 ;;
esac
`;

const CURL = `#!/usr/bin/env bash
set -euo pipefail
[[ $1 == --proto && $2 == =https && $3 == --tlsv1.2 && $4 == -fLsS ]]
[[ $5 == "https://github.com/$RELEASE_REPOSITORY/releases/download/v0.1.0/quest-installer.sh" && $6 == -o ]]
printf '%s\\n' "shell $5" >> "$INSTALL_TEST_LOG"
if [[ \${INSTALL_TEST_DOWNLOAD_FAIL:-0} == 1 ]]; then exit 22; fi
cat > "$7" <<'INSTALLER'
#!/bin/sh
set -eu
if [ "\${INSTALL_TEST_MISSING:-0}" = 1 ]; then exit 0; fi
mkdir -p "$QUEST_INSTALL_DIR"
cat > "$QUEST_INSTALL_DIR/quest" <<'QUEST'
${QUEST}QUEST
chmod +x "$QUEST_INSTALL_DIR/quest"
INSTALLER
`;

// The installed binary's architecture: the runner's own unless a test overrides it.
const FILE = `#!/usr/bin/env bash
[[ $1 == -bL ]]
case "$INSTALL_TEST_OS/\${INSTALL_TEST_INSTALLED_ARCH:-$INSTALL_TEST_ARCH}" in
  Linux/x86_64) echo 'ELF 64-bit LSB executable, x86-64, version 1 (SYSV)' ;;
  Linux/aarch64) echo 'ELF 64-bit LSB executable, ARM aarch64, version 1 (SYSV)' ;;
  Darwin/arm64) echo 'Mach-O 64-bit executable arm64' ;;
  Darwin/x86_64) echo 'Mach-O 64-bit executable x86_64' ;;
  *) echo data ;;
esac
`;

describe.skipIf(process.platform === "win32")("install-check", () => {
	let tmp = "";
	let log = "";
	let env: Record<string, string | undefined> = {};

	/** Run the check, which must leave RUNNER_TEMP empty however it ends. */
	const check = (method: string, target: string, overrides: Record<string, string | undefined> = {}) => {
		const ran = run("bash", [SCRIPT, method, target], { ...env, ...overrides });
		expect(readdirSync(tmp)).toEqual([]);
		return { ...ran, output: ran.stdout + ran.stderr };
	};
	const passes = (method: string, target: string, overrides: Record<string, string | undefined> = {}) => {
		const ran = check(method, target, overrides);
		expect(ran.output).toEndWith(`${method} (${target}): quest 0.1.0\n`);
		expect(ran.status).toBe(0);
	};
	const fails = (method: string, target: string, overrides: Record<string, string | undefined> = {}) => {
		const ran = check(method, target, overrides);
		expect(ran.status).not.toBe(0);
		return ran.output;
	};
	const logged = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

	beforeEach(() => {
		// By its real path, since the mise mock compares it with $PWD, and macOS's TMPDIR is a symlink.
		const work = scratchDir("install-check-");
		const bin = join(work, "bin");
		tmp = join(work, "tmp");
		log = join(work, "log");
		mkdirSync(bin);
		mkdirSync(tmp);
		mock(
			bin,
			"uname",
			'#!/bin/sh\ncase "$1" in -s) echo "$INSTALL_TEST_OS" ;; -m) echo "$INSTALL_TEST_ARCH" ;; *) exit 1 ;; esac\n',
		);
		mock(bin, "mise", MISE);
		mock(bin, "curl", CURL);
		mock(bin, "file", FILE);
		// A system Quest must never be used as a substitute for a missing installation.
		mock(bin, "quest", "#!/bin/sh\nexit 99\n");
		env = {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			RUNNER_TEMP: tmp,
			INSTALL_TEST_LOG: log,
			INSTALL_TEST_OS: "Linux",
			INSTALL_TEST_ARCH: "x86_64",
			INSTALL_TEST_VERSION: "quest 0.1.0",
			RELEASE_TAG: "v0.1.0",
			RELEASE_REPOSITORY: "kixel-ai/quest",
		};
	});

	// Each installer installs the requested tag, from the repository that published it, a fork's included.
	test.each(["steelhead99x/quest", "kixel-ai/quest"])("installs %s's release", (repository) => {
		passes("mise", "x86_64-unknown-linux-gnu", { RELEASE_REPOSITORY: repository });
		passes("shell", "x86_64-unknown-linux-gnu", { RELEASE_REPOSITORY: repository });
		expect(logged()).toEqual([
			`mise github:${repository}@0.1.0`,
			`shell https://github.com/${repository}/releases/download/v0.1.0/quest-installer.sh`,
		]);
	});

	test("preserves an already bare mise version", () => {
		passes("mise", "x86_64-unknown-linux-gnu", { RELEASE_TAG: "0.1.0" });
	});

	test("fails on a wrong or missing version, a stale install, or a failed download", () => {
		for (const method of ["mise", "shell"]) {
			fails(method, "x86_64-unknown-linux-gnu", { INSTALL_TEST_VERSION: "quest 0.0.9" });
			fails(method, "x86_64-unknown-linux-gnu", { INSTALL_TEST_VERSION: "" });
			fails(method, "x86_64-unknown-linux-gnu", { INSTALL_TEST_MISSING: "1" });
		}
		expect(fails("mise", "x86_64-unknown-linux-gnu", { INSTALL_TEST_FALLBACK: "1" })).toContain(
			"mise did not select the fresh install",
		);
		fails("shell", "x86_64-unknown-linux-gnu", { INSTALL_TEST_DOWNLOAD_FAIL: "1" });
	});

	test("refuses invalid inputs before invoking either installer", () => {
		for (const tag of ["", "../v0.1.0", "v0.1", "latest"])
			fails("shell", "x86_64-unknown-linux-gnu", { RELEASE_TAG: tag });
		for (const repository of ["", "kixel-ai", "kixel-ai/quest/x", "kixel-ai/quest;rm"])
			fails("shell", "x86_64-unknown-linux-gnu", { RELEASE_REPOSITORY: repository });
		fails("unknown", "x86_64-unknown-linux-gnu");
		fails("shell", "aarch64-unknown-linux-gnu");
		// Intel macOS is refused too.
		expect(fails("shell", "x86_64-apple-darwin", { INSTALL_TEST_OS: "Darwin" })).toContain(
			"Unsupported runner platform",
		);
		fails("shell", "aarch64-apple-darwin", { INSTALL_TEST_OS: "Windows" });
		expect(logged()).toEqual([]);
	});

	test("checks each native Linux and macOS target", () => {
		passes("shell", "aarch64-unknown-linux-gnu", { INSTALL_TEST_ARCH: "aarch64" });
		passes("shell", "aarch64-apple-darwin", { INSTALL_TEST_OS: "Darwin", INSTALL_TEST_ARCH: "arm64" });
	});

	// Even where Rosetta would run it.
	test("fails a binary built for the wrong architecture", () => {
		const rosetta = {
			INSTALL_TEST_OS: "Darwin",
			INSTALL_TEST_ARCH: "arm64",
			INSTALL_TEST_INSTALLED_ARCH: "x86_64",
		};
		expect(fails("mise", "aarch64-apple-darwin", rosetta)).toContain(
			"is not built for aarch64-apple-darwin: Mach-O 64-bit executable x86_64",
		);
		expect(fails("shell", "aarch64-apple-darwin", rosetta)).toContain("is not built for");
		expect(fails("mise", "x86_64-unknown-linux-gnu", { INSTALL_TEST_INSTALLED_ARCH: "aarch64" })).toContain(
			"is not built for",
		);
	});
});
