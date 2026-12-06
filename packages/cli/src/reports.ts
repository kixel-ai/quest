// The checks `quest test` makes of a task's JUnit XML and metrics, by the readers `quest ci post` sends them with, so no
// report the ingest server would refuse leaves a run unnoticed.
import { readJunit, readMetrics } from "@kixel-ai/quest-core/core";

/** Why a report named `name`, `junit.xml` or `metrics.json`, would be refused, or null. */
export function reportProblem(
	name: "junit.xml" | "metrics.json",
	bytes: Uint8Array,
): string | null {
	if (name === "junit.xml") return junitReport(bytes).problem;
	const text = decode(bytes);
	if (text === null) return "it is not UTF-8";
	try {
		// Any well-formed commit stands in for the run's, which a check does not know.
		readMetrics(text, "0".repeat(40));
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/** Decode a report, rejecting bytes that are not UTF-8. */
export function decode(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
			bytes,
		);
	} catch {
		return null;
	}
}

/** The terminally failing testcase names in valid JUnit XML, or why the report is refused. */
export function junitReport(
	bytes: Uint8Array,
): { problem: null; failedTests: string[] } | { problem: string } {
	const text = decode(bytes);
	if (text === null) return { problem: "it is not UTF-8" };
	try {
		const { failures } = readJunit(text, "", "");
		return {
			problem: null,
			failedTests: failures
				.filter((f) => f.status === "failed")
				.map((f) => f.name),
		};
	} catch (error) {
		return { problem: (error as Error).message };
	}
}
