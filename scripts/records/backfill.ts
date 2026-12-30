// Backfill the ingest store's session records from this host's transcripts, by hand.
//
//   bun scripts/records/backfill.ts reprice [--since YYYY-MM-DD]
//   bun scripts/records/backfill.ts resend <owner/repo>... --since YYYY-MM-DD [--dry-run]
//
// `reprice` prices again the incomplete records the store holds for this host's transcripts, from a local date or all of
// them. `resend` queues the sessions of the repositories that the store never received, for the next `quest records
// flush` to send; `--dry-run` only counts them. Both hold the flush's pass lock, waiting for an active pass, and read
// the ingest server with the tokens `quest records flush` and `quest query` use. Exits 1 on failure or when `reprice`
// left a record unread or refused, and 2 for invalid arguments; `resend` prints the sessions it left and why.

import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { parseInstant } from "../../packages/cli/src/commands/arguments";
import { gitHubDependencies } from "../../packages/cli/src/pr/github";
import { readWaits } from "../../packages/cli/src/pr/waits";
import { lockFile } from "../../packages/cli/src/sys/lock";
import { withPassLock } from "../../packages/cli/src/telemetry/flush";
import { BACKOFF_START, background, type SendDependencies } from "../../packages/cli/src/telemetry/send";
import {
	pricingKey,
	runTokenMax,
	TOKEN_MAX_TIMEOUT,
	TOKEN_MAX_VERSION_TIMEOUT,
} from "../../packages/cli/src/telemetry/sessions";
import { repriceIncomplete } from "./reprice";
import { resendLines, resendMissing } from "./resend";

// Manual backfills may scan the full transcript history. This three-hour budget is above the observed 1h 43m scan.
const BACKFILL_TOKEN_MAX_TIMEOUT = TOKEN_MAX_TIMEOUT * 18;

/** What to backfill, as the command line names it. */
export type Backfill =
	| { mode: "reprice"; since: number | null }
	| { mode: "resend"; repositories: string[]; since: number; dryRun: boolean };

/** The backfill `args` name, throwing on any it does not take. */
export function parseBackfill(args: string[]): Backfill {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { since: { type: "string" }, "dry-run": { type: "boolean", default: false } },
	});
	const [mode, ...repositories] = positionals;
	const dryRun = values["dry-run"];
	if (values.since !== undefined && parseInstant(`${values.since}T00:00:00Z`) === null)
		throw new Error("--since must be YYYY-MM-DD");
	const since = values.since === undefined ? null : new Date(`${values.since}T00:00:00`).getTime();
	if (mode === "reprice") {
		if (repositories.length > 0 || dryRun) throw new Error("reprice takes only --since");
		return { mode, since };
	}
	if (mode !== "resend") throw new Error("name a backfill: reprice or resend");
	if (repositories.length === 0 || since === null) throw new Error("resend needs an owner/repo and --since");
	for (const name of repositories)
		if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`${name} is not an owner/repo`);
	return { mode, repositories: repositories.map((name) => name.toLowerCase()), since, dryRun };
}

async function run(backfill: Backfill): Promise<void> {
	background();
	const deps: SendDependencies = {
		env: process.env,
		github: () => gitHubDependencies((message) => console.error(message)),
		sessions: (prices, since, only) => runTokenMax(prices, since, only, { timeout: BACKFILL_TOKEN_MAX_TIMEOUT }),
		pricingKey: (prices) => pricingKey(prices, { timeout: TOKEN_MAX_VERSION_TIMEOUT }),
		waits: (since) => readWaits(since),
		fetch: globalThis.fetch,
		now: Date.now,
		interval: BACKOFF_START,
	};
	const locked = <T>(work: () => Promise<T>) =>
		withPassLock({ env: process.env, lock: lockFile, sleep }, console.log, work);
	if (backfill.mode === "reprice") {
		const { since } = backfill;
		const done = await locked(() => repriceIncomplete(deps, since));
		console.log(
			`${done.stored} incomplete session records are stored, ${done.local} with transcripts here: ` +
				`sent ${done.sent} priced afresh, ${done.exact} now exact`,
		);
		for (const line of done.unread) console.log(`left as stored: ${line}`);
		if (done.unread.length > 0) process.exitCode = 1;
	} else {
		const { dryRun } = backfill;
		const missing = backfill;
		const report = await (dryRun
			? resendMissing(deps, missing, { dryRun })
			: locked(() => resendMissing(deps, missing)));
		for (const line of resendLines(report, dryRun)) console.log(line);
		if (!dryRun && report.repositories.size > 0) console.log("run quest records flush to send them");
	}
}

if (import.meta.main) {
	let code = 2;
	try {
		const backfill = parseBackfill(process.argv.slice(2));
		code = 1;
		await run(backfill);
	} catch (error) {
		console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = code;
	}
}
