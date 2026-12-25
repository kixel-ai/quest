import { type BreakageRecord, FINDERS } from "./breakage";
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

/** A merged fix, as the index read it. */
export interface Fix {
	/** Its repository as lowercase `owner/repo`. */
	repository: string;
	number: number;
	/** When it opened, ISO 8601 UTC, which is when its breakages count as found. */
	created: string;
	body: string;
}

/**
 * The breakages `fix`'s `## Caused by` lines record, one per culprit and incident, the first line of each kept. Its
 * culprit record holds only the number: the index reads the rest from the culprit's own closed row. Only a culprit in
 * the fix's own repository is recorded, and a replaced fix only there too; a line naming the fix itself records none.
 */
export function breakagesOf(fix: Fix): BreakageRecord[] {
	const out = new Map<string, BreakageRecord>();
	for (const line of causedBy(fix.body)) {
		if (line.repository !== fix.repository || line.culprit === fix.number) continue;
		const replaces = line.replaces?.repository === fix.repository ? line.replaces.number : null;
		// The fields a line does not say are left out, so a Worker older than them still derives the record.
		const record: BreakageRecord = {
			repository: line.repository,
			culprit: { number: line.culprit, merged: null, tier: null, size: null, writers: [], reviewers: [] },
			fix: fix.number,
			incident: line.incident,
			found: line.found,
			at: fix.created,
			...(line.reviewer !== null && { reviewer: line.reviewer }),
			...(line.severity !== null && { severity: line.severity }),
			...(replaces !== null && { replaces }),
		};
		const key = JSON.stringify(line.incident ?? line.culprit);
		if (!out.has(key)) out.set(key, record);
	}
	return [...out.values()];
}
