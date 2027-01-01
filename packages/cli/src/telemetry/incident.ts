import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { BreakageRecord, Finder } from "@kixel-ai/quest-core/breakage";
import { GitHub } from "@kixel-ai/quest-github/client";
import { destination } from "../pr/claims";
import { readRemote, remoteRepository } from "../pr/github";
import { questRoot } from "../quest/rules";
import { discoveryEnv } from "../sys/git";
import { culpritOf } from "./breakage";
import type { SendDependencies } from "./send";
import { key, readPull } from "./sessions";
import { requireIngest } from "./tokens";
import { post } from "./uploader";

/** An incident to report, as a deploy or alert hands it to `quest records incident`. */
interface Incident {
	/** A directory in the checkout whose repository it is reported for. */
	cwd: string;
	/** The reporter's stable ID for it, such as the alert's URL; reporting the same ID again replaces it. */
	id: string;
	found: Finder;
	/** The PR that caused it, or null while unknown, which leaves it open. */
	pull: number | null;
	/** When it was found, epoch ms. */
	at: number;
}

/**
 * Post `incident` as a breakage to Kixel Quest, with the token the user paired with it, and return it. Unlike a
 * flush, it posts at once and fails loud on anything Kixel Quest does not take, refusal and an unserved repository
 * included, since a deploy or alert calls it once and nothing retries.
 */
export async function reportIncident(
	incident: Incident,
	deps: Pick<SendDependencies, "env" | "github" | "fetch" | "reader">,
): Promise<BreakageRecord> {
	const root = questRoot(resolve(incident.cwd));
	if (root === null) throw new Error(`${incident.cwd} is not in a checkout that uses Quest`);
	const { url: originUrl, token } = requireIngest(deps.env);
	const url = `${originUrl}/ingest`;
	const remote = readRemote(root, "origin");
	const origin = remote === null ? null : remoteRepository(remote).repository;
	if (origin === null) throw new Error("origin is not on GitHub");
	const client = new GitHub(deps.github());
	const prefix = spawnSync("git", ["-C", root, "rev-parse", "--show-prefix"], {
		encoding: "utf8",
		env: discoveryEnv(),
	}).stdout.trim();
	const pushed = remote && remoteRepository(remote, true).repository;
	const { repository, id: repositoryId } = await destination(client, origin, prefix, {
		pushed: pushed ?? undefined,
		reader: deps.reader,
	});
	let culprit: BreakageRecord["culprit"] = null;
	if (incident.pull !== null) {
		const found = await readPull(client, repository, incident.pull);
		if (found === null) throw new Error(`${key(repository)} has no PR #${incident.pull}`);
		culprit = culpritOf(found);
	}
	const breakage: BreakageRecord = {
		repository: key(repository),
		culprit,
		fix: null,
		incident: incident.id,
		found: incident.found,
		at: new Date(incident.at).toISOString(),
	};
	const endpoint = `${url}/records`;
	const response = await post(deps.fetch, endpoint, token, { repositoryId, records: [], breakages: [breakage] });
	if (!response.ok)
		throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
	return breakage;
}
