// The fixed reports `/reports/<id>` serves, one module per area in ./queries.

import { caches } from "./queries/caches";
import { ci } from "./queries/ci";
import { hosts } from "./queries/hosts";
import { lifecycle } from "./queries/lifecycle";
import { models } from "./queries/models";
import { overview } from "./queries/overview";
import { pull } from "./queries/pull";
import { quality } from "./queries/quality";
import { quests } from "./queries/quests";
import { queue } from "./queries/queue";
import type { Query } from "./queries/shared";
import { spend } from "./queries/spend";

export const queries = {
	...overview,
	...quests,
	...spend,
	...models,
	...quality,
	...lifecycle,
	...pull,
	...queue,
	...ci,
	...hosts,
	...caches,
} satisfies Record<string, Query>;

/** A panel's query name. */
export type QueryId = keyof typeof queries;

/** The report controls and their defaults. Empty optional filters select every row. */
export const defaults = {
	days: "7",
	repo: "",
	host: "",
	milestone: "",
	state: "",
	pr: "",
	cell: "",
	dimension: "repository",
	lookups: "authenticated",
};

/** Pass only known query parameters. ClickHouse settings never come from the request. */
export function parameters(search: URLSearchParams) {
	return Object.fromEntries(Object.entries(defaults).map(([key, value]) => [`param_${key}`, search.get(key) ?? value]));
}
