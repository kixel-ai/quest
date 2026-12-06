// Install the record sender with the user's service manager, which runs exactly one and restarts it.
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { pathExecutable, programEnvironment } from "./program";
import { stateDirectory } from "./send";
import { manageTask, windowsTask, xml } from "./service-windows";

/** The systemd unit and launchd label the sender runs as. */
const UNIT = "quest-records.service";
const LABEL = "dev.moq.quest.records";

/**
 * How long the service manager waits for a stopping sender before SIGKILL. The sender leaves SIGTERM's default
 * action, so it dies at once wherever it is; one that takes this long has regressed, and is killed rather than
 * stalling the install that restarts it. A pass is idempotent (each record replaces its earlier copy and the queue
 * stays on disk), so a stop loses only the pass. Its token-max child dies with it: systemd signals the unit's whole
 * cgroup (`KillMode=control-group`), and launchd the job's process group, which the child shares
 * (`AbandonProcessGroup` false).
 */
const STOP_TIMEOUT_S = 10;

/**
 * How long a stopping launchd job may stay listed: launchd SIGKILLs it once its `ExitTimeOut` passes and drops it
 * after reaping, so a few seconds past that is an error, not a wait. A job an older install loaded has no
 * `ExitTimeOut`, so launchd's 20-second default bounds the bootout that replaces it.
 */
const DROP_TIMEOUT_MS = 25_000;

/** The environment variable carrying the definition's revision to the sender it starts. */
const REVISION = "QUEST_SERVICE_REVISION";
const DROP_POLL_MS = 250;

/** What installing the sender reads and runs. */
export interface ServiceDependencies {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	/** The user's ID, for launchd's per-user domain. */
	uid: number;
	/** Run a service manager command, throwing when it fails. */
	run(command: string, args: string[]): void;
	/** Run one whose failure is expected, such as stopping a service that is not loaded, and report whether it succeeded. */
	tryRun(command: string, args: string[]): boolean;
	/** Run a query whose failure is expected, returning its output, or null when it failed. */
	read(command: string, args: string[]): string | null;
	/** Milliseconds on a monotonic clock. */
	now(): number;
	/** Block for this many milliseconds. */
	sleep(ms: number): void;
}

const home = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

function supported(platform: NodeJS.Platform): "linux" | "darwin" {
	if (platform === "linux" || platform === "darwin") return platform;
	throw new Error(
		`the record sender needs systemd, launchd, or Windows Task Scheduler, which ${platform} lacks`,
	);
}

/** Where the service's definition lives. */
export function servicePath(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): string {
	return supported(platform) === "linux"
		? join(
				env.XDG_CONFIG_HOME || join(home(env), ".config"),
				"systemd",
				"user",
				UNIT,
			)
		: join(home(env), "Library", "LaunchAgents", `${LABEL}.plist`);
}

/** `quest` as PATH finds it, unresolved, so an upgrade that moves the target behind a profile link is followed. */
function questOnPath(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): string {
	const path = pathExecutable("quest", env, platform);
	if (path !== undefined) return path;
	throw new Error("quest is not on PATH, so no service can run it");
}

/** systemd's quoting for one word, its specifiers and, for ExecStart, its variables escaped. */
const systemdWord = (text: string) =>
	`"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const execWord = (text: string) => systemdWord(text).replace(/\$/g, "$$$$");

/**
 * What the sender reads beyond PATH, kept from the installer's environment, since the service manager's may lack
 * them: where the hooks queue, the tokens, and the caches live, where token-max finds transcripts, and gh's login. Secrets such
 * as GH_TOKEN are never written into the definition.
 */
const KEPT = [
	"XDG_CONFIG_HOME",
	"XDG_STATE_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"GH_CONFIG_DIR",
];

/**
 * The service definition running `quest records sender` with the installer's PATH, so it finds token-max, gh, and the
 * runtime `quest` needs, as the hooks do, and the directories `KEPT` names. It also passes the sender its own
 * revision, a hash of the definition rendered without it, so an install can tell whether the running sender started
 * under this definition.
 */
export function serviceDefinition(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): string {
	return define(platform, env).text;
}

function define(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): { text: string; revision: string } {
	const kind = supported(platform);
	const quest = questOnPath(kind, env);
	const vars: [string, string][] = [["PATH", env.PATH ?? ""]];
	for (const name of KEPT) if (env[name]) vars.push([name, env[name]!]);
	const revision = createHash("sha256")
		.update(render(kind, quest, vars, env))
		.digest("hex")
		.slice(0, 16);
	return {
		text: render(kind, quest, [...vars, [REVISION, revision]], env),
		revision,
	};
}

function render(
	kind: "linux" | "darwin",
	quest: string,
	vars: [string, string][],
	env: NodeJS.ProcessEnv,
): string {
	if (kind === "linux")
		return [
			"[Unit]",
			"Description=Send agent session records (quest records sender)",
			"",
			"[Service]",
			`ExecStart=${execWord(quest)} records sender`,
			...vars.map(
				([name, value]) => `Environment=${systemdWord(`${name}=${value}`)}`,
			),
			"Restart=always",
			"RestartSec=60",
			"KillMode=control-group",
			`TimeoutStopSec=${STOP_TIMEOUT_S}`,
			"",
			"[Install]",
			"WantedBy=default.target",
			"",
		].join("\n");
	const log = join(stateDirectory(env), "sender.log");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array><string>${xml(quest)}</string><string>records</string><string>sender</string></array>
	<key>EnvironmentVariables</key>
	<dict>${vars.map(([name, value]) => `<key>${name}</key><string>${xml(value)}</string>`).join("")}</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>60</integer>
	<key>AbandonProcessGroup</key><false/>
	<key>ExitTimeOut</key><integer>${STOP_TIMEOUT_S}</integer>
	<key>ProcessType</key><string>Background</string>
	<key>StandardOutPath</key><string>${xml(log)}</string>
	<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** What a running sender says of itself, beside `sender.pid`, for an install to tell whether it is current. */
interface Running {
	pid: number;
	/** The definition revision its service manager started it with, or null when started by hand. */
	revision: string | null;
	/** Its executable's `build` identity. */
	build: string;
}

const runningPath = (env: NodeJS.ProcessEnv) =>
	join(stateDirectory(env), "sender.json");

/**
 * A file's identity, cheap enough to take of a ~100 MB binary: an upgrade's `mv -f` replaces its inode, and an
 * in-place rebuild changes its size or mtime. It follows links, as exec does.
 */
function build(path: string): string {
	const { dev, ino, size, mtimeNs } = statSync(path, { bigint: true });
	return [dev, ino, size, mtimeNs].join(":");
}

/**
 * Record the running sender's revision and build identity, from `entry` as `bin.ts` passes it: a compiled binary
 * runs its script from its own virtual file system, so its executable is the file; a bundle's is its script.
 */
export function recordSender(env: NodeJS.ProcessEnv, entry: string[]): void {
	const [script = "", executable = process.execPath] = entry;
	const file = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(script)
		? executable
		: script;
	const running: Running = {
		pid: process.pid,
		revision: env[REVISION] ?? null,
		build: build(file),
	};
	mkdirSync(stateDirectory(env), { recursive: true, mode: 0o700 });
	// Renamed into place, so an install reading it never sees it half-written.
	const path = runningPath(env);
	writeFileSync(`${path}.${process.pid}`, `${JSON.stringify(running)}\n`);
	renameSync(`${path}.${process.pid}`, path);
}

/**
 * Whether the sender the service manager runs as `pid` started under the definition `revision` from the `quest` PATH
 * finds now, the one ExecStart runs, so a restart would change nothing.
 */
function current(
	deps: ServiceDependencies,
	revision: string,
	pid: number | null,
): boolean {
	if (pid === null) return false;
	let running: Running;
	try {
		running = JSON.parse(
			readFileSync(runningPath(deps.env), "utf8"),
		) as Running;
	} catch {
		return false;
	}
	return (
		running.pid === pid &&
		running.revision === revision &&
		running.build === build(questOnPath(deps.platform, deps.env))
	);
}

/** The running sender's PID, when systemd has loaded this definition and runs it. */
function systemdPid(deps: ServiceDependencies): number | null {
	const shown = deps.read("systemctl", [
		"--user",
		"show",
		UNIT,
		"-p",
		"NeedDaemonReload,ActiveState,MainPID",
	]);
	const value = (name: string) =>
		shown?.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];
	if (value("NeedDaemonReload") !== "no" || value("ActiveState") !== "active")
		return null;
	const pid = Number(value("MainPID"));
	return pid > 0 ? pid : null;
}

/** The running sender's PID, when launchd has the job loaded and running. */
function launchdPid(deps: ServiceDependencies, job: string): number | null {
	const pid = deps
		.read("launchctl", ["print", job])
		?.match(/^\s*pid = (\d+)$/m)?.[1];
	return pid === undefined ? null : Number(pid);
}

/**
 * Write the sender's service and start it, restarting it only when what runs would change: the definition, or the
 * `quest` build ExecStart runs. Anything short of a loaded, running sender reporting both gets a restart, so a rerun
 * after an interrupted install still finishes it. Returns the definition's path and whether the sender restarted.
 */
export function installSender(deps: ServiceDependencies): {
	path: string;
	restarted: boolean;
} {
	if (deps.platform === "win32") {
		const { env } = deps;
		const quest = questOnPath("win32", env);
		const windows = new Map(
			Object.entries(programEnvironment(env, "win32")).map(([name, value]) => [
				name.toUpperCase(),
				value,
			]),
		);
		const vars = Object.fromEntries(
			["PATH", "NODEFAULTCURRENTDIRECTORYINEXEPATH", ...KEPT].flatMap(
				(name) => {
					const value = windows.get(name);
					return value ? [[name, value]] : [];
				},
			),
		);
		const dir = stateDirectory(env);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const log = join(dir, "sender.log");
		// Task Scheduler compares the registered action itself. A changed build at the same path must also change it.
		vars[REVISION] = createHash("sha256")
			.update(build(quest))
			.digest("hex")
			.slice(0, 16);
		const { path, state } = manageTask(
			env,
			windowsTask(env, { quest, log, vars }),
		);
		return { path, restarted: state === "started" };
	}
	const path = servicePath(deps.platform, deps.env);
	const definition = define(deps.platform, deps.env);
	mkdirSync(join(path, ".."), { recursive: true });
	mkdirSync(stateDirectory(deps.env), { recursive: true, mode: 0o700 });
	const written =
		existsSync(path) && readFileSync(path, "utf8") === definition.text;
	if (!written) writeFileSync(path, definition.text);
	if (deps.platform === "linux") {
		if (written && current(deps, definition.revision, systemdPid(deps))) {
			deps.run("systemctl", ["--user", "enable", UNIT]);
			deps.run("systemctl", ["--user", "start", UNIT]);
			return { path, restarted: false };
		}
		deps.run("systemctl", ["--user", "daemon-reload"]);
		deps.run("systemctl", ["--user", "enable", UNIT]);
		deps.run("systemctl", ["--user", "restart", UNIT]);
		return { path, restarted: true };
	}
	const job = `gui/${deps.uid}/${LABEL}`;
	if (written && current(deps, definition.revision, launchdPid(deps, job)))
		return { path, restarted: false };
	deps.tryRun("launchctl", ["bootout", job]);
	// `bootout` returns before the job is gone, and `bootstrap` fails with an I/O error while it is still listed.
	const deadline = deps.now() + DROP_TIMEOUT_MS;
	while (deps.tryRun("launchctl", ["print", job])) {
		if (deps.now() >= deadline)
			throw new Error(
				`launchd still lists ${job} ${DROP_TIMEOUT_MS / 1000} seconds after bootout`,
			);
		deps.sleep(DROP_POLL_MS);
	}
	deps.run("launchctl", ["bootstrap", `gui/${deps.uid}`, path]);
	return { path, restarted: true };
}

/** Stop the sender and remove its service; queued records stay until a sender runs again. */
export function uninstallSender(deps: ServiceDependencies): string | null {
	if (deps.platform === "win32") {
		const { path, state } = manageTask(deps.env, null);
		return state === "removed" ? path : null;
	}
	const path = servicePath(deps.platform, deps.env);
	if (!existsSync(path)) return null;
	if (deps.platform === "linux") {
		deps.run("systemctl", ["--user", "disable", "--now", UNIT]);
		rmSync(path);
		deps.run("systemctl", ["--user", "daemon-reload"]);
	} else {
		deps.tryRun("launchctl", ["bootout", `gui/${deps.uid}/${LABEL}`]);
		rmSync(path);
	}
	return path;
}
