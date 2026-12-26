// `quest records install`: deprecated, and removes the sender it once installed.

import { execFileSync, spawnSync } from "node:child_process";
import type { Command } from "commander";
import type { Cli } from "../cli";

/** Register `quest records install` on `parent`. */
export function registerInstall(cli: Cli, parent: Command): void {
	const { print, warn } = cli;
	parent
		.command("install")
		.summary("Deprecated: remove the resident record sender an older quest installed; use quest records flush")
		.description(
			"Stop and remove the resident record sender older quest versions installed; hooks now start quest " +
				"records flush. Queued records stay. Exits 0 when the sender was removed or absent, and 1 when " +
				"removing it failed. This command goes away in a later release.",
		)
		.action(async () => {
			const { removeSender } = await import("../../sys/service");
			warn("quest records install is deprecated and only removes the old sender; hooks run quest records flush");
			const path = removeSender({
				platform: process.platform,
				env: process.env,
				uid: process.getuid?.() ?? 0,
				run: (command, args) => {
					execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
				},
				read: (command, args) => {
					const { status, error, signal, stdout } = spawnSync(command, args, {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					});
					if (error) throw error;
					if (status === null) throw new Error(`${command} ${args.join(" ")} ended by signal ${signal}`);
					return status === 0 ? stdout : null;
				},
			});
			print(path ? `removed ${path}` : "no record sender service is installed");
		});
}
