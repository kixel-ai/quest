import { expect, test } from "bun:test";

import { parseTaskResult, TASK_STORAGE, taskCacheTrusted, taskObjectPath } from "../src/task-cache";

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

test("a protected push or schedule is trusted on main, nightly, and stable but no other plain ref", () => {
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

test("only a protected push to main's, nightly's, or stable's queue candidate is trusted", () => {
	for (const base of ["main", "nightly", "stable"]) {
		const trusted = { ref: `refs/heads/quest-queue/${base}/candidate`, protected: true, event: "push" };
		expect(taskCacheTrusted(trusted)).toBe(true);
		expect(taskCacheTrusted({ ...trusted, protected: false })).toBe(false);
		for (const event of ["schedule", "workflow_dispatch", "pull_request", "pull_request_target"])
			expect(taskCacheTrusted({ ...trusted, event })).toBe(false);
	}
	for (const ref of [
		"refs/heads/quest-queue/release/candidate",
		"refs/heads/quest-queue/main/other",
		"refs/heads/quest-queue/main/candidate/x",
		"refs/heads/quest-queue/main",
		"refs/tags/quest-queue/main/candidate",
		"quest-queue/main/candidate",
	])
		expect(taskCacheTrusted({ ref, protected: true, event: "push" })).toBe(false);
	for (const base of ["main", "nightly", "stable"])
		expect(
			taskCacheTrusted({
				ref: `refs/heads/quest-queue/${base}/candidate-b`,
				protected: true,
				event: "push",
			}),
		).toBe(false);
});

test("a pass carries an older producer's resources only as an exact block", () => {
	const pass = { task: "test", crate: null, seconds: 2, reports: [] };
	expect(parseTaskResult(pass)).toEqual(pass);
	const resources = { provenance: "remote", cpuMs: 10, peakMemBytes: null, ioReadBytes: 0, ioWriteBytes: 5 };
	expect(parseTaskResult({ ...pass, resources })).toEqual({ ...pass, resources });
	for (const bad of [
		{ ...resources, provenance: "elsewhere" },
		{ ...resources, cpuMs: -1 },
		{ ...resources, wallMs: 1 },
		{ provenance: "local", cpuMs: 1 },
		null,
	])
		expect(() => parseTaskResult({ ...pass, resources: bad }), JSON.stringify(bad)).toThrow(/resources/);
});
