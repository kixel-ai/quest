// Fixed read sets for the Grafana-style operator dashboard. Only the current
// view needs its queries, and the browser never supplies SQL. Each tab's reads are in
// ./pages/<tab>.ts. Common projections use r for repository, n for number or count,
// x for time, t for title and s for state.

import { attention } from "./pages/attention";
import { modelsHealth } from "./pages/models-health";
import { modelsQuality } from "./pages/models-quality";
import { modelsSpend } from "./pages/models-spend";
import { project } from "./pages/project";
import { projects } from "./pages/projects";
import { systemAlerts } from "./pages/system-alerts";
import { systemCaches } from "./pages/system-caches";
import { systemCi } from "./pages/system-ci";
import { systemFleet } from "./pages/system-fleet";
import { systemSources } from "./pages/system-sources";

/** Fixed reads for each independently loaded view. */
export const pages = {
	attention,
	projects,
	project,
	"models/spend": modelsSpend,
	"models/quality": modelsQuality,
	"models/health": modelsHealth,
	"system/ci": systemCi,
	"system/alerts": systemAlerts,
	"system/caches": systemCaches,
	"system/fleet": systemFleet,
	"system/sources": systemSources,
} satisfies Record<string, Record<string, string>>;

/** A fixed set of dashboard reads. */
export type Page = keyof typeof pages;
