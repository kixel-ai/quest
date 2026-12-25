// Tear down the resident record sender that `quest records install` used to set up, now that hooks start
// `quest records flush` instead. Kept for one transition release so host config calling `quest records install` removes
// the old service; quest/m1/slim-quest/drop-records-install-shim.md deletes it.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { encodedPowerShell } from "@kixel-ai/quest-local/sys/program";

/** The systemd unit and launchd label the old sender ran as. */
const UNIT = "quest-records.service";
const LABEL = "dev.moq.quest.records";

/** What tearing the old sender down reads and runs. */
interface ServiceDependencies {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	/** The user's ID, for launchd's per-user domain. */
	uid: number;
	/** Run a service manager command, throwing when it fails. */
	run(command: string, args: string[]): void;
	/** Run a query whose failure is expected, returning its output, or null when it failed. */
	read(command: string, args: string[]): string | null;
}

const home = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

/**
 * Stop and remove the current user's old record sender service, leaving its queued records for `quest records flush`.
 * Returns what it removed, or null when none was installed; a stop or removal that fails throws.
 */
export function removeSender(deps: ServiceDependencies): string | null {
	const { env, platform } = deps;
	if (platform === "win32") return removeTask(env);
	if (platform === "linux") {
		const path = join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "systemd", "user", UNIT);
		if (!existsSync(path)) return null;
		deps.run("systemctl", ["--user", "disable", "--now", UNIT]);
		rmSync(path);
		deps.run("systemctl", ["--user", "daemon-reload"]);
		return path;
	}
	if (platform === "darwin") {
		const path = join(home(env), "Library", "LaunchAgents", `${LABEL}.plist`);
		const job = `gui/${deps.uid}/${LABEL}`;
		const loaded = deps.read("launchctl", ["print", job]) !== null;
		if (loaded) deps.run("launchctl", ["bootout", job]);
		const written = existsSync(path);
		if (written) rmSync(path);
		return loaded || written ? path : null;
	}
	// The old sender ran only under systemd, launchd, or Task Scheduler.
	return null;
}

const REMOVE_TASK = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$name = "Quest Records $([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)"
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$task = $null
try { $task = $folder.GetTask($name) }
catch { if ($_.Exception.GetBaseException().HResult -ne 0x80070002) { throw } }
if ($null -eq $task) { [Console]::WriteLine('absent'); exit 0 }
$task.Enabled = $false
$task.Stop(0)
$folder.DeleteTask($name, 0)
[Console]::WriteLine("removed")
[Console]::WriteLine("\$name")
`;

/** Remove the current account's `\Quest Records <SID>` task, returning its path, or null when it was absent. */
function removeTask(env: NodeJS.ProcessEnv): string | null {
	const [shell, ...args] = encodedPowerShell(env, REMOVE_TASK);
	const { status, signal, error, stdout, stderr } = spawnSync(shell, args, { encoding: "utf8", windowsHide: true });
	if (error) throw error;
	if (status !== 0) throw new Error(`Task Scheduler: ${stderr.trim() || signal || `exit ${status}`}`);
	const [state, path] = stdout.trim().split(/\r?\n/);
	if (state === "absent") return null;
	if (state === "removed" && path) return path;
	throw new Error(`unexpected Task Scheduler response: ${stdout.trim()}`);
}
