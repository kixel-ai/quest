import { parseArgs } from "node:util";
import { patternError } from "@kixel-ai/quest-core/paths";
import { type CandidateCheck, parseCandidateCheck } from "./land";
import type { WatchOptions } from "./land-watch";

/** What `quest-land --help` prints. */
export const HELP = `Usage: quest-land [options]

Watch GitHub’s merge queue or run the batch-and-bisect queue on one base.

Options:
  --root <path>                Repository checkout (default: ".")
  --base <branch>              Base branch (default: repository default)
  --method <method>            On the own queue, land each PR as a squash commit
                               or a merge commit (choices: "squash", "merge",
                               default: "squash")
  --batch-size <count>         On the own queue, the most picks one candidate
                               builds and lands together; above 1 only with
                               --method squash (default: 8 with --method squash,
                               1 with --method merge)
  --timeout <minutes>          On the own queue, fail a candidate still building
                               after this long (default: 60)
  --state <path>               Private daemon state directory (default:
                               <owner>-<repo>@<base> under $STATE_DIRECTORY or
                               the XDG state home)
  --app-id <id>                GitHub App id
  --generator <path>           Credential-free sandbox executable for the base’s
                               [land.generated] command
  --alert-url <url>            Post a JSON alert here when GitHub refuses to
                               restore a PR's branch, with the bearer token in
                               $QUEST_ALERT_TOKEN or the alert-token systemd
                               credential
  --refuse-forks               Eject forks before sending builds to a private
                               runner
  --candidate-check <context>  On the own queue, a required check context
                               produced only on the candidate branch, omitted
                               from PR-head admission while still required on
                               the candidate tip; pin an app with "<context>
                               (from app <id|any>)" when ambiguous (repeatable)
                               (default: [])
  --dependabot                 Request landing once per head for each Dependabot
                               PR that only Dependabot committed to and that
                               changes no protected path, lockfile, or Nix file
                               and makes no major bump; own queue only
  --deny <pattern>             With --dependabot, leave a PR changing a path
                               matching this pattern, such as "**/flake.lock",
                               to a maintainer (repeatable)
  --allow <pattern>            With --dependabot, also land a lockfile or Nix
                               file matching this pattern, such as
                               "**/Cargo.lock", unless --deny matches it
                               (repeatable)
  --allow-major                With --dependabot, also land major bumps and those
                               Dependabot gives no semantic version for
  -h, --help                   display help for command
`;

/** The checkout and `watch` options that `args` name, or null when they ask for help. Throws why on a usage error. */
export function parseOptions(args: string[]): { root: string; options: WatchOptions } | null {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: {
			root: { type: "string", default: "." },
			base: { type: "string" },
			method: { type: "string", default: "squash" },
			"batch-size": { type: "string" },
			timeout: { type: "string", default: "60" },
			state: { type: "string", default: "" },
			"app-id": { type: "string" },
			generator: { type: "string" },
			"alert-url": { type: "string" },
			"refuse-forks": { type: "boolean" },
			"candidate-check": { type: "string", multiple: true },
			dependabot: { type: "boolean" },
			deny: { type: "string", multiple: true },
			allow: { type: "string", multiple: true },
			"allow-major": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return null;
	const { root, base, method, state, generator } = values;
	const appId = values["app-id"];
	if (appId === undefined) throw new Error("--app-id <id> is required");
	if (method !== "squash" && method !== "merge") throw new Error("--method must be squash or merge");
	const batchSize =
		values["batch-size"] === undefined
			? method === "squash"
				? 8
				: 1
			: positiveInteger("--batch-size", values["batch-size"]);
	if (batchSize > 1 && method === "merge") throw new Error("--batch-size above 1 needs --method squash");
	const candidateChecks: CandidateCheck[] | undefined = values["candidate-check"]?.map(parseCandidateCheck);
	const { deny = [], allow = [], "allow-major": allowMajor = false } = values;
	if (allowMajor && !values.dependabot) throw new Error("--allow-major needs --dependabot");
	for (const [flag, patterns] of Object.entries({ "--deny": deny, "--allow": allow })) {
		if (patterns.length > 0 && !values.dependabot) throw new Error(`${flag} needs --dependabot`);
		for (const pattern of patterns) {
			const problem = patternError(pattern);
			if (problem !== null) throw new Error(`${flag} ${JSON.stringify(pattern)} is not a path pattern: ${problem}`);
		}
	}
	return {
		root,
		options: {
			base,
			method,
			timeout: positiveInteger("--timeout", values.timeout),
			state,
			appId,
			generator,
			refuseForks: values["refuse-forks"],
			batchSize,
			candidateChecks,
			alertUrl: values["alert-url"],
			dependabot: values.dependabot ? { deny, allow, allowMajor } : undefined,
		},
	};
}

/** `value` as a positive, safe integer, or an error naming its `flag`. */
function positiveInteger(flag: string, value: string): number {
	const count = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0)
		throw new Error(`${flag} must be a positive safe integer`);
	return count;
}
