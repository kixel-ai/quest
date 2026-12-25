// `quest upgrade`: update a standalone installation.

import { skipRoot } from "./arguments";
import { type Cli, DOCS } from "./cli";

/** Register `quest upgrade`. */
export function registerUpgrade(cli: Cli): void {
	const { argv, out, print, program, settle } = cli;
	// Let upgrade own --version <tag> without changing global option parsing for other commands.
	if (argv[skipRoot(argv, 0)] === "upgrade") program.enablePositionalOptions();
	program
		.command("upgrade")
		.summary("Update a standalone Quest installation from verified GitHub Releases")
		.description(
			"Replace the running standalone quest binary with a GitHub release, the latest unless --version names one, " +
				"after checking the archive against the release's SHA256SUMS. A Nix or mise install, or a source checkout, " +
				"is refused with how to update it instead. Rerun quest init and quest setup afterwards.\n\n" +
				"Prints one line: the release installed and where, that it is already up to date, or with --check the " +
				"current and target versions, marked available or (downgrade).\n\n" +
				"Exits 0 when done, whatever --check finds, 2 for invalid arguments, and 1 for other failures, such as an " +
				"install another tool manages or a failed download or checksum.\n\n" +
				`${DOCS}/getting-started.md#update-or-remove-it`,
		)
		.option("--version <tag>", "Select a release tag (default: latest)")
		.option("--check", "Report the target version and flag downgrades without installing")
		.action(async (options: { version?: string; check?: boolean }) => {
			const { installation, upgrade } = await import("../sys/upgrade");
			settle(upgrade(options, installation(out.entry ?? [process.argv[1], process.execPath])), print);
		});
}
