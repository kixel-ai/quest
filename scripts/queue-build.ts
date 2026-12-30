// Reference matcher for the queue workflow's Bash selector.
/** Files whose changes can affect Quest's native Windows checks. */
export const WINDOWS_SENSITIVE_PATHS = [
	"packages/cli/src/ci/mise*",
	"packages/cli/src/review/claude-sandbox.ts",
	"packages/cli/src/review/harnesses/codex.ts",
	"packages/cli/src/pr/worktree-root.ts",
	"packages/cli/src/quest/hooks/",
	"packages/cli/src/quest/rules.ts",
	"packages/cli/src/quest/codex-hooks.ts",
	"packages/core/src/wrappers.ts",
	"packages/cli/src/sys/disk-cache.ts",
	"packages/cli/src/ci/job*",
	"packages/cli/src/sys/job*",
	"packages/test-support/src/temp.ts",
] as const;

/** Whether one path matches a Windows-sensitive path pattern. */
export function windowsPathMatches(path: string, pattern: string): boolean {
	const normalized = path.replaceAll("\\", "/");
	if (pattern.endsWith("*")) return normalized.startsWith(pattern.slice(0, -1));
	return normalized === pattern || (pattern.endsWith("/") && normalized.startsWith(pattern));
}

/** Whether a candidate diff contains a path covered by the native Windows gate. */
export function windowsNeeded(paths: readonly string[]): boolean {
	return paths.some((path) => WINDOWS_SENSITIVE_PATHS.some((pattern) => windowsPathMatches(path, pattern)));
}
