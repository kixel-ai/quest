import { FINDERS } from "./breakage";
import { causedBy } from "./pr-body";
import { SEVERITIES } from "./reviews";

// What a PR body's `## Caused by` lines, as `causedBy` reads them, mean for landing and for breakage records.

/**
 * Why the queue refuses a culprit line without a valid finder, reviewer name, or severity, or null when all lines pass.
 * Locate each line by number so the comment needn't repeat the PR body.
 */
export function refused(body: string): string | null {
	const missing: number[] = [];
	const unnamed: number[] = [];
	const unrated: number[] = [];
	for (const line of causedBy(body)) {
		// A line with no finder is fixed by its hint, which already shows the severity.
		if (line.found === null) missing.push(line.at);
		else if (line.found === "reviewer" && line.reviewer === null) unnamed.push(line.at);
		else if (line.severity === null) unrated.push(line.at);
	}
	const subject = (lines: number[]) =>
		`its \`## Caused by\` ${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")} of its description ${lines.length === 1 ? "names" : "name"}`;
	const problems = [];
	if (missing.length > 0)
		problems.push(
			`${subject(missing)} a culprit with no finder from ${FINDERS.join(", ")}. Use (found by <finder>; severity <low|medium|high>), such as "(found by check; severity medium)"`,
		);
	if (unnamed.length > 0)
		problems.push(
			`${subject(unnamed)} a reviewer without giving a name. Add the name of the reviewer who found the bug after "found by reviewer"`,
		);
	if (unrated.length > 0)
		problems.push(
			`${subject(unrated)} a culprit with no severity. Add "severity <${SEVERITIES.join("|")}>" to its parenthesized fields, such as "(found by check; severity medium)"`,
		);
	return problems.length === 0
		? null
		: `${problems.join(". ")} and pick it again, since editing the description is enough`;
}
