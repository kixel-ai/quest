// `quest audit`: resolve the cutoff since the last audit, list landed commits/PRs, and record audit watermarks.

import { Option } from "commander";
import { audits, nonEmpty } from "./arguments";
import { type Cli, DOCS, JsonOption, READ_EXITS, UsageError } from "./cli";

/** Register `quest audit` and `quest audit mark`. */
export function registerAudit(cli: Cli): void {
	const { argv, forge, print, printJson, program, root, settle } = cli;
	if (audits(argv)) program.enablePositionalOptions();
	const audit = program
		.command("audit")
		.summary("List commits and PRs landed since the last audit, or mark an audit watermark")
		.description(
			"Resolve the cutoff since the last audit and list every commit and pull request landed on the base branch " +
				"since then. Checks refs/notes/quest-audit/<base> on the remote first, then bootstraps from the last " +
				"merged quest-plan/audit-* pull request (preferring its Audited-Through SHA), falling back to the last " +
				"24 hours.\n\n" +
				"Run `quest audit mark <sha>` after an audit finishes (with `--pr <url>` or `--clean`) so the next run " +
				"starts from that commit without re-auditing clean commits.\n\n" +
				`quest schema audit describes the JSON output.\n\n${READ_EXITS}\n\n${DOCS}/agents.md#audit-merged-prs`,
		)
		.option("--base <branch>", "Base branch to audit (default: [repo] merge, origin/HEAD, or main)", nonEmpty)
		.option("--since <spec>", "Override cutoff with a commit/ref, ISO date, or duration such as 24h or 7d", nonEmpty)
		.option("--remote <name>", "Remote holding the base branch and audit notes", "origin")
		.option("--offline", "Skip remote fetches and GitHub lookups")
		.enablePositionalOptions()
		.addOption(
			new JsonOption(async () => (await import("../audit")).auditOutput, "Print the audit range and commits as JSON"),
		)
		.action(async (options: { base?: string; since?: string; remote: string; offline?: boolean; json?: boolean }) => {
			const { auditOutput, auditRange, formatAuditLines } = await import("../audit");
			settle(
				auditRange(root(), {
					base: options.base,
					since: options.since,
					remote: options.remote,
					offline: options.offline,
					reader: async (repository) => (await forge()).claimDependencies().reader(repository),
				}),
				(report) => {
					if (options.json) printJson(auditOutput, report);
					else for (const line of formatAuditLines(report)) print(line);
				},
			);
		});

	/** Refuse `quest audit`'s own options before a subcommand's name, which would otherwise be dropped. */
	const alone = (name: string) => {
		const given = audit.options.filter((each) => audit.getOptionValueSource(each.attributeName()) === "cli");
		if (given.length > 0)
			throw new UsageError(`quest audit ${name} takes no ${given.map((each) => each.long).join(", ")} before it`);
	};

	audit
		.command("mark")
		.summary("Record an audit watermark on a base-branch commit")
		.description(
			"Attach an audit note to `<sha>` in refs/notes/quest-audit/<base> and push it to the remote atomically, so " +
				"the next `quest audit` starts after `<sha>` whether this audit opened a planning PR or finished clean. " +
				"Pass either `--clean` or `--pr <url>`.\n\n" +
				`quest schema audit mark describes the JSON output.\n\n${READ_EXITS}\n\n${DOCS}/agents.md#audit-merged-prs`,
		)
		.argument("<sha>", "First-parent commit SHA (or ref) on the base branch audited through", nonEmpty)
		.option("--base <branch>", "Base branch audited (default: [repo] merge, origin/HEAD, or main)", nonEmpty)
		.option("--remote <name>", "Remote to push refs/notes/quest-audit/<base> to", "origin")
		.addOption(new Option("--pr <url>", "Planning PR URL opened by this audit").argParser(nonEmpty).conflicts("clean"))
		.addOption(new Option("--clean", "Mark the audit clean with no changes planned").conflicts("pr"))
		.addOption(
			new JsonOption(async () => (await import("../audit")).auditMarkOutput, "Print the recorded watermark as JSON"),
		)
		.action(
			async (sha: string, options: { base?: string; remote: string; pr?: string; clean?: boolean; json?: boolean }) => {
				alone("mark");
				if (options.pr === undefined && !options.clean)
					throw new UsageError("quest audit mark requires either --clean or --pr <url>");
				const { auditMarkOutput, markAudit } = await import("../audit");
				const result = markAudit(root(), sha, {
					base: options.base,
					remote: options.remote,
					pr: options.pr,
					clean: options.clean,
				});
				if (options.json) printJson(auditMarkOutput, result);
				else
					print(
						`marked ${result.base} @ ${result.commit.slice(0, 12)} (${result.outcome}${result.pr ? ` ${result.pr}` : ""})`,
					);
			},
		);
}
