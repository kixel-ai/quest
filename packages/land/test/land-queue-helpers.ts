import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pull } from "@kixel-ai/quest-test-support/github";
import { type Alert, Alerts } from "../src/land-alerts";
import { type Forge, git, members, queued, type queueSetup, report } from "./land-shared";

export type Context = ReturnType<typeof queueSetup>;

/** A runner's log for a job that failed before any of its steps ran, as a full disk fails it. */
export const BROKEN_RUNNER = "Runner name: 'ci-2'\nwrite /home/runner/_diag: No space left on device";

/**
 * Run passes until the queue is idle, reporting each candidate's build as CI would: failing when its tree holds a
 * `culprit` file, or as `outcome` says for the build's index. Returns each build's picks and how it ended.
 */
export async function drain(
	{ forge, pass }: Context,
	culprits: string[],
	outcome: (build: number) => "SUCCESS" | "FAILURE" | undefined = () => undefined,
) {
	const builds: { picks: number[]; result: string }[] = [];
	const lines: string[] = [];
	let reported: string | null = null;
	for (let round = 0; round < 100; round++) {
		const passed = await pass();
		lines.push(...passed);
		const tip = queued(forge);
		if (tip === null && passed.length === 0) return { builds, lines };
		if (tip === null || tip === reported) continue;
		const files = git(forge.origin, "ls-tree", "-r", "--name-only", tip).split("\n");
		const result =
			outcome(builds.length) ?? (culprits.some((culprit) => files.includes(culprit)) ? "FAILURE" : "SUCCESS");
		builds.push({ picks: members(forge), result });
		report(forge, result as "SUCCESS" | "FAILURE", result === "FAILURE" ? "FAIL gate check\n" : "");
		reported = tip;
	}
	throw new Error("the queue never settled");
}

/** `count` PRs, each adding its own file, the even ones from a fork that refuses maintainer pushes. */
export function picks(forge: Forge, count: number): Pull[] {
	return Array.from({ length: count }, (_, index) =>
		forge.pull(
			`Pick ${index + 1}`,
			{ [`pick-${index + 1}.txt`]: `${index + 1}\n` },
			index % 2 === 1 ? { contributor: "friend", edits: false } : {},
		),
	);
}

/** Alerts a daemon started on `state` raises, which wait there for their grace. */
export const startAlerts = (state: string) =>
	new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, state, {
		fetch,
		now: () => 0,
		warn: () => {},
		stillDue: async () => true,
	});

/** The bodies of the alerts waiting in `state`. */
export const alertBodies = (state: string) =>
	Object.values(
		JSON.parse(readFileSync(join(state, "alerts.json"), "utf8")) as Record<string, { pending: { alert: Alert } }>,
	).map(({ pending }) => pending.alert.body);
