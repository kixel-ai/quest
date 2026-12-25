// This host's log of gated runs and agent admission waits, for host metrics uploads.
import { HOST_HARNESSES, type HostAdmitWait, type HostGateRun } from "@kixel-ai/quest-core/host-metrics";
import { isPackageUnitName } from "@kixel-ai/quest-protocol/unit-name";
import { appendLog, logDirectory } from "../pr/waits";
import { GitError, git } from "../sys/git";
import { callingSession, envSessions } from "../sys/session";

export const isoTime = (ms: number) => new Date(ms).toISOString();

const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SLUG = /^[A-Za-z0-9_.-]+$/;

/**
 * The calling session, only when its harness supplied a session ID. Antigravity's goes unnamed until the deployed
 * server accepts it, since an older one refuses the whole upload.
 */
export function hostCaller(env: NodeJS.ProcessEnv): Required<Pick<HostGateRun, "harness" | "session">> | undefined {
	const { harness: name, session } = callingSession(env);
	const harness = HOST_HARNESSES.find((each) => each === name);
	return harness && harness !== "agy" && SESSION.test(session) ? { harness, session } : undefined;
}

/** The `owner/repo` of the checkout at `cwd`'s `origin`, without credentials or host, or null. */
export function repository(cwd: string): string | null {
	let remote: string;
	try {
		remote = git(cwd, ["remote", "get-url", "origin"]);
	} catch (error) {
		if (error instanceof GitError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	// Drop credentials, host, and all but a two-component repository path.
	const path =
		/^(?:https?|ssh|git):\/\/[^/]+\/([^?#]+)$/.exec(remote)?.[1] ??
		/^(?:[^@/:]+@)?[^/\\:\s]+:([^/][^?#]*)$/.exec(remote)?.[1];
	if (path === undefined) return null;
	const [owner, repo, ...rest] = path
		.replace(/\/$/, "")
		.replace(/\.git$/, "")
		.split("/");
	return !rest.length && owner && repo && SLUG.test(owner) && SLUG.test(repo) ? `${owner}/${repo}` : null;
}

/** The gate context that can cross a keyed task's sanitized environment. */
export function gateContext(env: NodeJS.ProcessEnv): "ci" | "land" | undefined {
	if (env.QUEST_GATE_CONTEXT === "land" || env.QUEST_LAND_BASE || env.GITHUB_EVENT_NAME === "merge_group")
		return "land";
	if (env.QUEST_GATE_CONTEXT === "ci" || env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true")
		return "ci";
}

/** Identify a gate before its command can modify the working directory. */
export function gateSource(
	cwd: string,
	env: NodeJS.ProcessEnv,
): Pick<HostGateRun, "context" | "repository" | "recipe" | "task" | "crate" | "harness" | "session"> {
	return {
		...hostCaller(env),
		context: gateContext(env) ?? (envSessions(env).length > 0 ? "agent" : "manual"),
		repository: repository(cwd),
		recipe: null,
		task: env.QUEST_RUN_TASK && TASK.test(env.QUEST_RUN_TASK) ? env.QUEST_RUN_TASK : null,
		// A batch of one crate or package is that unit's run; a batch of several stays at the task's scope.
		crate:
			env.QUEST_UNITS && env.QUEST_UNITS.length <= 200 && isPackageUnitName(env.QUEST_UNITS) ? env.QUEST_UNITS : null,
	};
}

/** Append to the private daily log while the caller holds host-metric consent. */
export function logHostRun(run: HostGateRun | HostAdmitWait, now: number, env: NodeJS.ProcessEnv): void {
	appendLog(logDirectory("host-runs", env), run, now, "host run");
}
