import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { removeSender } from "../packages/cli/src/sys/service";
import { tempDir } from "./fixture";

/** Dependencies recording each command, where launchd lists the job while `loaded` holds and `fail` names a failing one. */
function deps(platform: NodeJS.Platform, state: { loaded?: boolean; fail?: string } = {}) {
	const env: NodeJS.ProcessEnv = { HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), XDG_STATE_HOME: tempDir() };
	const ran: string[] = [];
	return {
		env,
		ran,
		deps: {
			platform,
			env,
			uid: 501,
			run: (command: string, args: string[]) => {
				const line = [command, ...args].join(" ");
				ran.push(line);
				if (state.fail !== undefined && line.includes(state.fail)) throw new Error(`${line} failed`);
				if (args[0] === "bootout") state.loaded = false;
			},
			read: (command: string, args: string[]) => {
				ran.push(`read ${[command, ...args].join(" ")}`);
				return state.loaded ? "pid = 7" : null;
			},
		},
	};
}

function write(path: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "old sender");
	return path;
}

test("on Linux, the old systemd unit is stopped, disabled, and removed, and a rerun finds nothing", () => {
	const { env, ran, deps: linux } = deps("linux");
	const pending = write(join(env.XDG_STATE_HOME!, "quest", "records", "pending", "s1.json"));
	const unit = write(join(env.XDG_CONFIG_HOME!, "systemd", "user", "quest-records.service"));
	expect(removeSender(linux)).toBe(unit);
	expect(existsSync(unit)).toBe(false);
	expect(ran).toEqual(["systemctl --user disable --now quest-records.service", "systemctl --user daemon-reload"]);
	// Queued records stay for quest records flush.
	expect(existsSync(pending)).toBe(true);
	ran.length = 0;
	expect(removeSender(linux)).toBeNull();
	expect(ran).toEqual([]);
});

test("on Linux, a unit that fails to stop is reported and kept", () => {
	const { env, deps: linux } = deps("linux", { fail: "disable" });
	const unit = write(join(env.XDG_CONFIG_HOME!, "systemd", "user", "quest-records.service"));
	expect(() => removeSender(linux)).toThrow("disable --now quest-records.service failed");
	expect(existsSync(unit)).toBe(true);
});

test("on macOS, a loaded launchd agent is booted out and its plist removed, and a rerun finds nothing", () => {
	const state = { loaded: true };
	const { env, ran, deps: mac } = deps("darwin", state);
	const plist = write(join(env.HOME!, "Library", "LaunchAgents", "dev.moq.quest.records.plist"));
	expect(removeSender(mac)).toBe(plist);
	expect(existsSync(plist)).toBe(false);
	expect(ran).toEqual([
		"read launchctl print gui/501/dev.moq.quest.records",
		"launchctl bootout gui/501/dev.moq.quest.records",
	]);
	ran.length = 0;
	expect(removeSender(mac)).toBeNull();
	expect(ran).toEqual(["read launchctl print gui/501/dev.moq.quest.records"]);
});

test("on macOS, a job still loaded without its plist is booted out, and a failed bootout is reported", () => {
	const { deps: mac } = deps("darwin", { loaded: true });
	expect(removeSender(mac)).toContain("dev.moq.quest.records.plist");
	const failing = deps("darwin", { loaded: true, fail: "bootout" });
	const plist = write(join(failing.env.HOME!, "Library", "LaunchAgents", "dev.moq.quest.records.plist"));
	expect(() => removeSender(failing.deps)).toThrow("bootout gui/501/dev.moq.quest.records failed");
	expect(existsSync(plist)).toBe(true);
});

test("a platform the old sender never ran on has nothing to remove", () => {
	const { ran, deps: bsd } = deps("freebsd");
	expect(removeSender(bsd)).toBeNull();
	expect(ran).toEqual([]);
});
