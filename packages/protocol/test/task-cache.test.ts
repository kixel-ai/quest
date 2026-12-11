import { expect, test } from "bun:test";

import { TASK_STORAGE, taskCacheTrusted, taskObjectPath } from "../src/task-cache";

const scope = { repository: "moq-dev/moq", os: "linux", arch: "x86_64" } as const;
const digest = "a".repeat(64);

test("a pass's object path keys it by bucket, repository, system, task, package, and digest", () => {
	const path = (crate: string | null, visibility: "public" | "private" = "public") =>
		taskObjectPath(visibility, scope, { task: "check", crate, digest });
	expect(path(null)).toBe(`/tasks-public/moq-dev/moq/linux/x86_64/check/-/${digest}.json`);
	expect(path("moq-relay", "private")).toBe(`/tasks-private/moq-dev/moq/linux/x86_64/check/moq-relay/${digest}.json`);
	// A scoped name's escapes stay literal once S3 decodes the URL, so it stays one segment.
	expect(path("@kixel-ai/quest-core")).toBe(
		`/tasks-public/moq-dev/moq/linux/x86_64/check/%2540kixel-ai%252Fquest-core/${digest}.json`,
	);
	expect(path("trailing.")).toBe(`/tasks-public/moq-dev/moq/linux/x86_64/check/trailing%252E/${digest}.json`);
	// The URL a hit names parses back to the same path, which is what the CLI compares.
	const url = new URL(`${TASK_STORAGE}${path("@kixel-ai/quest-core")}`);
	expect(url.origin).toBe(TASK_STORAGE);
	expect(url.pathname).toBe(path("@kixel-ai/quest-core"));
});

test("only a protected main, nightly, or stable push or schedule is trusted", () => {
	const trusted = { ref: "refs/heads/main", protected: true, event: "push" };
	expect(taskCacheTrusted(trusted)).toBe(true);
	for (const ref of ["refs/heads/nightly", "refs/heads/stable"])
		expect(taskCacheTrusted({ ...trusted, ref })).toBe(true);
	expect(taskCacheTrusted({ ...trusted, event: "schedule" })).toBe(true);
	expect(taskCacheTrusted({ ...trusted, protected: false })).toBe(false);
	for (const ref of ["refs/heads/feature", "refs/tags/v1", "refs/heads/main/x", "main"])
		expect(taskCacheTrusted({ ...trusted, ref })).toBe(false);
	for (const event of ["pull_request", "workflow_dispatch", "pull_request_target"])
		expect(taskCacheTrusted({ ...trusted, event })).toBe(false);
});
