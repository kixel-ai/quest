// `quest cache`: serve task results, and publish to the Nix binary cache.

import { setTimeout as sleep } from "node:timers/promises";
import type { CacheOptions } from "../ci/cache-serve";
import { nonEmpty, positiveInteger } from "./arguments";
import { type Cli, DOCS } from "./cli";

/** Register `quest cache`. */
export function registerCache(cli: Cli): void {
	const { out, outcome, print, program, root, settle, warn } = cli;
	const cache = program.command("cache").summary("Serve task results or publish to Kixel Quest's Nix binary cache");
	cache
		.command("serve")
		.summary("Serve quest test passes over HTTP on loopback or a tailnet")
		.description(
			"Serve task results on a loopback or Tailscale IP, printing the URL for clients' " +
				"QUEST_TASK_CACHE_URL. Each token file holds one base64url token; uploads need the write token, " +
				"private reads either one, and an address outside loopback both files. SIGINT, SIGTERM, and SIGHUP " +
				"drain uploads before exit.\n\n" +
				`${DOCS}/caching.md`,
		)
		.option("--listen <host:port>", "HTTP address, port 0 picks a free port", "127.0.0.1:0")
		.option("--dir <dir>", "Dedicated pass directory (default: $XDG_CACHE_HOME/quest/served-tasks)", nonEmpty)
		.option(
			"--max-bytes <bytes>",
			"Pass size budget, least recently used evicted first",
			positiveInteger("max-bytes"),
			256 * 1024 * 1024,
		)
		.option("--read-token-file <path>", "Read-only token for QUEST_TASK_CACHE_URL_TOKEN", nonEmpty)
		.option("--write-token-file <path>", "Read-write token for QUEST_TASK_CACHE_URL_WRITE_TOKEN", nonEmpty)
		.action(async (options: CacheOptions) => {
			const { serveCache } = await import("../ci/cache-serve");
			settle(serveCache(options, print, warn), () => undefined);
		});
	cache
		.command("push")
		.summary("Publish quest.toml's [repo] cache outputs, or the store paths given, to nix.kixel.quest")
		.argument("[paths...]", "Store paths the job already built and keeps rooted, published instead of [repo] cache")
		.description(
			"Build the flake outputs quest.toml's [repo] cache lists for this system, or take store paths the " +
				"job already built, and publish what nix.kixel.quest lacks of their closures. Run it in the " +
				"repository's .github/workflows/nix-cache.yml with id-token: write; Kixel Quest picks the cache from " +
				"the job's OIDC token.\n\n" +
				"Prints each output store path to stdout, one per line, including those the cache already held; " +
				"progress goes to stderr.\n\n" +
				`${DOCS}/caching.md#publish-to-the-nix-cache`,
		)
		.action(async (paths: string[]) => {
			const { push, realNix } = await import("../ci/cache-push");
			outcome.pending = push(
				root(),
				{
					env: process.env,
					stderr: out.stderr,
					fetch: (url, init) => fetch(url, init),
					sleep: async (ms, signal) => void (await sleep(ms, undefined, { signal })),
					now: Date.now,
					nix: realNix,
				},
				paths,
			).then(
				(roots) => {
					for (const path of roots) print(path);
					return 0;
				},
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});
}
