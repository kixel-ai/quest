// `quest records flush`: one pass that sends what is queued.

import { hostname } from "node:os";
import { type Command, Option } from "commander";
import type { FlushDependencies } from "../../telemetry/flush";
import { RECORDS_INTERVAL } from "../../telemetry/start-flush";
import { type Cli, DOCS } from "../cli";

/** Register `quest records flush` on `parent`. */
export function registerFlush(cli: Cli, parent: Command): void {
	const { forge, print, settle } = cli;
	parent
		.command("flush")
		.summary("Send queued reviews, session records, heartbeats, and host metrics once, if a pass is due")
		.description(
			"Send queued session records, review runs, merge picks, heartbeats, and opted-in host metrics " +
				"to the ingest server. Quest's hooks and quest review start one in " +
				"the background, so run it by hand only to look into a failure, or from an hourly timer on a host " +
				"that should report while no agent runs. A pass also prunes stale Git worktree metadata and runs " +
				"git maintenance at most daily for repositories named by queued sessions. It also prunes stale routing, role, " +
				"and started session state and removes deprecated cache-savings state.\n\n" +
				`Passes start at least ${RECORDS_INTERVAL / 60_000} minutes apart. This makes at most one: when one is ` +
				"running or started more recently, it says so, leaves the queue for a later flush, and exits 0. " +
				"The hourly timer can still send a due heartbeat while another pass holds the records lock. " +
				"token-max scans are asynchronous, bounded, and reap their descendants when they time out. " +
				"Outages stay queued and back off up to six hours; uploads the server rejects are dropped.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 1 when any step failed; Git maintenance failures are logged only.\n\n" +
				`${DOCS}/telemetry/flush.md`,
		)
		.addOption(
			new Option(
				"--schedule",
				"Pass until nothing asks for another, as the flush Quest starts in the background does",
			).hideHelp(),
		)
		.action(async (options: { schedule?: boolean }) => {
			const { github, readDeps } = await forge();
			const { GitHubReader } = await import("@kixel-ai/quest-github/client");
			const { lockFile } = await import("../../sys/lock");
			const { flush, schedule } = await import("../../telemetry/flush");
			const { BACKOFF_START, background } = await import("../../telemetry/send");
			const { pricingKey, runTokenMax } = await import("../../telemetry/sessions");
			const { readWaits } = await import("../../pr/waits");
			background();
			const log = (line: string) => print(`${new Date().toISOString()} ${line}`);
			const deps: FlushDependencies = {
				env: process.env,
				github,
				reader: async (repository) => new GitHubReader(await readDeps(repository)),
				sessions: runTokenMax,
				pricingKey,
				waits: (since) => readWaits(since),
				fetch: globalThis.fetch,
				now: Date.now,
				interval: BACKOFF_START,
				host: hostname(),
				lock: lockFile,
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			};
			settle((options.schedule ? schedule : flush)(deps, log), (ok) => (ok ? 0 : 1));
		});
}
