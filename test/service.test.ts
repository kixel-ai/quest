import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

// A Windows path's drive colon breaks the colon-separated PATH of POSIX directories these definitions are built from.
const posix = test.skipIf(process.platform === "win32");

import { installSender, recordSender, serviceDefinition, uninstallSender } from "../packages/cli/src/service";
import { created, tempDir } from "./fixture";

/** A user whose PATH holds an executable `quest` in a directory named `bin`, with a `%` and `$` to escape. */
function user(): NodeJS.ProcessEnv {
	const bin = join(tempDir(), "b%in$x");
	mkdirSync(bin);
	writeFileSync(join(bin, "quest"), "#!/bin/sh\n");
	chmodSync(join(bin, "quest"), 0o755);
	return { HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), XDG_STATE_HOME: tempDir(), PATH: `relative:${bin}:/usr/bin` };
}

/**
 * Dependencies on a mock clock, where the launchd job stays listed until `listedMs` pass after the bootout, and the
 * service manager answers queries with `shown`.
 */
function deps(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	listedMs = 0,
	shown: () => string | null = () => null,
) {
	const ran: string[] = [];
	let clock = 0;
	let booted: number | null = null;
	return {
		ran,
		deps: {
			platform,
			env,
			uid: 501,
			run: (command: string, args: string[]) => void ran.push([command, ...args].join(" ")),
			tryRun: (command: string, args: string[]) => {
				ran.push(`try ${[command, ...args].join(" ")}`);
				if (args[0] === "bootout") booted = clock;
				return args[0] === "print" && booted !== null && clock - booted < listedMs;
			},
			read: (command: string, args: string[]) => {
				ran.push(`read ${[command, ...args].join(" ")}`);
				return shown();
			},
			now: () => clock,
			sleep: (ms: number) => void (clock += ms),
		},
	};
}

/** Start a sender as `definition` would: under its revision, from the `quest` on `env`'s PATH. */
function start(env: NodeJS.ProcessEnv, definition: string) {
	const revision = definition.match(/QUEST_SERVICE_REVISION(?:=|<\/key><string>)([0-9a-f]+)/)![1]!;
	recordSender({ ...env, QUEST_SERVICE_REVISION: revision }, [questOf(env), process.execPath]);
}

const questOf = (env: NodeJS.ProcessEnv) => join(env.PATH!.split(":")[1]!, "quest");

posix("on Linux, the sender is a systemd user service running quest from PATH, escaped", () => {
	const env: NodeJS.ProcessEnv = { ...user(), QUEST_KIXEL_URL: "http://localhost:8787" };
	const { deps: linux, ran } = deps("linux", env);
	const { path, restarted } = installSender(linux);
	expect(restarted).toBe(true);
	expect(path).toBe(join(env.XDG_CONFIG_HOME!, "systemd", "user", "quest-records.service"));
	const unit = readFileSync(path, "utf8");
	const bin = env.PATH!.split(":")[1]!;
	expect(unit).toContain(`ExecStart="${bin.replace("%", "%%").replace("$", () => "$$")}/quest" records sender`);
	expect(unit).toContain(`Environment="PATH=${env.PATH!.replace("%", "%%")}"`);
	expect(unit).toContain(`Environment="XDG_STATE_HOME=${env.XDG_STATE_HOME}"`);
	expect(unit).toContain(`Environment="XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}"`);
	expect(unit).not.toContain("CODEX_HOME");
	// Each queued record names its own Kixel Quest, so the service needs none.
	expect(unit).not.toContain("QUEST_KIXEL_URL");
	expect(unit).toContain("Restart=always");
	expect(unit).toContain("TimeoutStopSec=10");
	// A stop signals the whole cgroup, so token-max dies with the sender.
	expect(unit).toContain("KillMode=control-group");
	expect(unit).toMatch(/Environment="QUEST_SERVICE_REVISION=[0-9a-f]{16}"/);
	expect(ran).toEqual([
		"systemctl --user daemon-reload",
		"systemctl --user enable quest-records.service",
		"systemctl --user restart quest-records.service",
	]);
	ran.length = 0;
	expect(uninstallSender(linux)).toBe(path);
	expect(existsSync(path)).toBe(false);
	expect(ran).toEqual(["systemctl --user disable --now quest-records.service", "systemctl --user daemon-reload"]);
	expect(uninstallSender(linux)).toBeNull();
});

posix("on macOS, the sender is a launchd agent, replaced on reinstall", () => {
	const env: NodeJS.ProcessEnv = { ...user(), PATH: `${user().PATH}:/a&b` };
	const { deps: mac, ran } = deps("darwin", env);
	const { path } = installSender(mac);
	expect(path).toBe(join(env.HOME!, "Library", "LaunchAgents", "dev.moq.quest.records.plist"));
	const plist = readFileSync(path, "utf8");
	expect(plist).toContain("<string>records</string><string>sender</string>");
	expect(plist).toContain("/a&amp;b</string>");
	expect(plist).toContain(`<key>XDG_STATE_HOME</key><string>${env.XDG_STATE_HOME}</string>`);
	expect(plist).toContain("<key>KeepAlive</key><true/>");
	expect(plist).toContain("<key>ExitTimeOut</key><integer>10</integer>");
	// launchd kills the job's process group once the sender exits, so token-max dies with it.
	expect(plist).toContain("<key>AbandonProcessGroup</key><false/>");
	expect(ran).toEqual([
		"try launchctl bootout gui/501/dev.moq.quest.records",
		"try launchctl print gui/501/dev.moq.quest.records",
		`launchctl bootstrap gui/501 ${path}`,
	]);
});

posix("on macOS, a reinstall waits for launchd to drop the stopping job before bootstrapping", () => {
	const print = "try launchctl print gui/501/dev.moq.quest.records";
	const bootout = "try launchctl bootout gui/501/dev.moq.quest.records";
	// Listed for two polls, then gone.
	const quick = deps("darwin", user(), 500);
	const { path } = installSender(quick.deps);
	expect(quick.ran).toEqual([bootout, print, print, print, `launchctl bootstrap gui/501 ${path}`]);
	// Listed past ExitTimeOut, until launchd SIGKILLs and reaps the job within the grace.
	const slow = deps("darwin", user(), 22_000);
	installSender(slow.deps);
	expect(slow.ran.at(-1)).toMatch(/^launchctl bootstrap/);
	// Never dropped: an error, and no bootstrap.
	const stuck = deps("darwin", user(), Infinity);
	expect(() => installSender(stuck.deps)).toThrow(
		"still lists gui/501/dev.moq.quest.records 25 seconds after bootout",
	);
	expect(stuck.ran.some((line) => line.includes("bootstrap"))).toBe(false);
});

posix("on Linux, a rerun leaves a current sender running and restarts it on any change in what would run", () => {
	const env = user();
	let shown = { NeedDaemonReload: "no", ActiveState: "active", MainPID: String(process.pid) };
	const { deps: linux, ran } = deps("linux", env, 0, () =>
		Object.entries(shown)
			.map(([name, value]) => `${name}=${value}\n`)
			.join(""),
	);
	const { path } = installSender(linux);
	start(env, readFileSync(path, "utf8"));
	const rerun = () => {
		ran.length = 0;
		return installSender(linux).restarted;
	};
	const restart = [
		"systemctl --user daemon-reload",
		"systemctl --user enable quest-records.service",
		"systemctl --user restart quest-records.service",
	];
	expect(rerun()).toBe(false);
	expect(ran.filter((line) => !line.startsWith("read"))).toEqual([
		"systemctl --user enable quest-records.service",
		"systemctl --user start quest-records.service",
	]);
	// systemd has not loaded the definition on disk, as after an install interrupted before its daemon-reload.
	shown = { ...shown, NeedDaemonReload: "yes" };
	expect(rerun()).toBe(true);
	expect(ran.filter((line) => !line.startsWith("read"))).toEqual(restart);
	shown = { ...shown, NeedDaemonReload: "no", ActiveState: "failed" };
	expect(rerun()).toBe(true);
	// Another process runs the service than the one that recorded itself.
	shown = { ...shown, ActiveState: "active", MainPID: "1" };
	expect(rerun()).toBe(true);
	shown = { ...shown, MainPID: String(process.pid) };
	expect(rerun()).toBe(false);
	// An in-place rebuild of the quest on PATH.
	writeFileSync(questOf(env), "#!/bin/sh\n# rebuilt\n");
	expect(rerun()).toBe(true);
	start(env, readFileSync(path, "utf8"));
	expect(rerun()).toBe(false);
	// A changed definition is rewritten, and the sender started under the old one restarts.
	const before = readFileSync(path, "utf8");
	env.XDG_DATA_HOME = tempDir();
	expect(rerun()).toBe(true);
	expect(readFileSync(path, "utf8")).not.toBe(before);
	expect(ran.filter((line) => !line.startsWith("read"))).toEqual(restart);
	// The definition on disk is current, but the sender still runs the one before, as after an interrupted install.
	expect(rerun()).toBe(true);
	start(env, readFileSync(path, "utf8"));
	expect(rerun()).toBe(false);
});

posix("on macOS, a rerun leaves the current sender's job loaded and replaces it on change", () => {
	const env = user();
	let pid = process.pid;
	const { deps: mac, ran } = deps("darwin", env, 0, () => `gui/501/dev.moq.quest.records = {\n\tpid = ${pid}\n}\n`);
	const { path } = installSender(mac);
	start(env, readFileSync(path, "utf8"));
	ran.length = 0;
	expect(installSender(mac).restarted).toBe(false);
	expect(ran).toEqual(["read launchctl print gui/501/dev.moq.quest.records"]);
	pid = 1;
	expect(installSender(mac).restarted).toBe(true);
	expect(ran.at(-1)).toBe(`launchctl bootstrap gui/501 ${path}`);
});

test("installing fails loud without quest on PATH or a supported service manager", () => {
	expect(() => serviceDefinition("linux", { ...user(), PATH: "/nonexistent" })).toThrow("quest is not on PATH");
	expect(() => installSender(deps("win32", user()).deps)).toThrow("which win32 lacks");
});

posix("the sender dies at once on SIGTERM, having recorded itself for the next install", async () => {
	const env = { ...process.env, ...user() };
	delete env.QUEST_KIXEL_URL;
	const recorded = join(env.XDG_STATE_HOME!, "quest", "records", "sender.json");
	mkdirSync(dirname(recorded), { recursive: true });
	const sender = spawn(process.execPath, ["--no-env-file", "packages/cli/src/bin.ts", "records", "sender"], {
		env: { ...env, QUEST_SERVICE_REVISION: "0123456789abcdef" },
		stdio: "ignore",
	});
	await created(recorded);
	expect(JSON.parse(readFileSync(recorded, "utf8"))).toMatchObject({
		pid: sender.pid,
		revision: "0123456789abcdef",
	});
	const exited = once(sender, "exit");
	sender.kill("SIGTERM");
	// SIGTERM's default action, which no handler waits on, even mid-pass.
	expect(await exited).toEqual([null, "SIGTERM"]);
});

posix("token-max runs in the sender's process group, which launchd kills once the sender exits", async () => {
	const dir = tempDir();
	writeFileSync(
		join(dir, "token-max"),
		`#!/bin/sh\necho $$ > "${dir}/pid.tmp"\nmv "${dir}/pid.tmp" "${dir}/pid"\nexec sleep 30\n`,
	);
	chmodSync(join(dir, "token-max"), 0o755);
	const usage = fileURLToPath(new URL("../packages/cli/src/usage.ts", import.meta.url));
	// A group leader, as launchd and systemd start the sender.
	const sender = spawn(
		process.execPath,
		["--no-env-file", "-e", `(await import(${JSON.stringify(usage)})).runTokenMax(new Date(0), [])`],
		{ detached: true, stdio: "ignore", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
	);
	try {
		await created(join(dir, "pid"));
		const child = readFileSync(join(dir, "pid"), "utf8").trim();
		const group = spawnSync("ps", ["-o", "pgid=", "-p", child], { encoding: "utf8" }).stdout.trim();
		expect(group).toBe(String(sender.pid));
	} finally {
		process.kill(-sender.pid!, "SIGKILL");
	}
});
