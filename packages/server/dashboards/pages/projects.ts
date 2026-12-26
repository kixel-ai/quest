import { releases, repoSummary } from "./backlog";
import { efficiency } from "./efficiency";

export const projects = {
	repoSummary,
	releases,
	efficiency: `SELECT * FROM (${efficiency(7)}) ORDER BY x DESC LIMIT 1`,
};
