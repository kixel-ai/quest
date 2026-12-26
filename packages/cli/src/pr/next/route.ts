// The size of the work left on a PR, and the models that can run it.

import type { Size } from "@kixel-ai/quest-core/doc";
import { writerCohort } from "@kixel-ai/quest-core/experiments";
import type { Status } from "@kixel-ai/quest-core/forge";
import { reviewCounts } from "@kixel-ai/quest-core/pr-policy";
import type { Routing } from "@kixel-ai/quest-core/record";
import { DEFAULT_SIZE, higher, type Model } from "../../review/models";
import type { PullState as RecordedPull } from "../../telemetry/pr-state";
import { routeLine } from "../../telemetry/route-command";
import type { NextAction, Reason, ReasonCode, RoutedModel } from "./action";
import { brokenChecks } from "./checks";

/** A check whose failure a formatter run fixes. */
const FORMATTING = /\b(?:fmt|treefmt|format(?:ting)?|prettier)\b/i;

/**
 * The size of the work `reasons` leave on a PR: XS when mechanical, such as a merge, body fix, or format run; S for one or
 * two targeted fixes; and `quest`'s own size, from M to L, for more, a high finding, or unfinished work no review passed.
 */
export function iterateSize(
	reasons: readonly Reason[],
	{ status, recorded }: { status: Status; recorded: RecordedPull | null },
	quest: Size | null,
): Size {
	const has = (code: ReasonCode) => reasons.some((each) => each.code === code);
	const rework = higher("M", quest === "XL" ? "L" : (quest ?? "M"));
	if (has("stale_blocked_draft")) return "XS";
	if ((has("abandoned_hold") || has("cleared_wait")) && !reviewCounts(status)) return rework;
	const seats = has("open_findings") ? (recorded?.progress.attempts.at(-1)?.seats ?? []) : [];
	const findings = seats.flatMap((seat) => seat.findings).filter(({ open }) => open);
	if (findings.some(({ severity }) => severity === "high")) return rework;
	// Nothing says how many findings there are, or how severe.
	if (has("open_findings") && findings.length === 0) return DEFAULT_SIZE;
	const checks = brokenChecks(status);
	const stops = reasons.filter(
		({ code, detail }) => code === "landing_stopped" && !detail?.startsWith("merge_conflict"),
	);
	// A required reviewer's unresolved thread is also a signal, so it counts once.
	const threads = has("unresolved_threads") || has("changes_requested") ? status.threads : [];
	const signals = status.signals.filter(({ url }) => !threads.some((thread) => thread.url === url));
	const fixes =
		(checks.length === 1 && FORMATTING.test(checks[0]!.name) ? 0 : checks.length) +
		findings.length +
		signals.length +
		threads.length +
		stops.length +
		(has("cleared_wait") ? 1 : 0);
	return fixes === 0 ? "XS" : fixes <= 2 ? "S" : rework;
}

/** The session role each routed action records. */
const ROUTED_ROLES = { dispatch_start: "implementing", dispatch_iterate: "iterating" } as const;

/** The routed action that starts work, and the one that continues it. */
export type RoutedAction = keyof typeof ROUTED_ROLES;

/** What `quest next` routes: a start or an iterate, with the arm and cohort its PR drew. */
type Work = Pick<Extract<NextAction, { action: RoutedAction }>, "action" | "size" | "arm" | "cohort">;

/**
 * `entry`'s routing command on `action`. Every entry a PR falls through to keeps its arm, so the PR stays in the arm it
 * drew whichever model runs. A start with no arm records the cohort of its size it was kept out of, if one runs.
 */
export const routeWork = (entry: Model, { action, size, arm, cohort }: Work, passed: Routing["passed"] = []): string =>
	routeLine(size, entry, {
		role: ROUTED_ROLES[action],
		arm,
		cohort,
		excluded: action === "dispatch_start" && arm === null ? (writerCohort(size)?.id ?? null) : null,
		passed,
	});

/** `models` with the command each one's session records its routing with. */
export const withRoutes = (
	action: RoutedAction,
	size: Size,
	{ arm, cohort, models }: Pick<Work, "arm" | "cohort"> & { models: readonly Model[] },
): RoutedModel[] =>
	models.map((entry) => ({ ...entry, routeCommand: routeWork(entry, { action, size, arm, cohort }) }));
