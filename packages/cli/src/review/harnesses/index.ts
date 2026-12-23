// Each harness by name.

import type { HarnessName, ReviewHarness } from "../harness";
import { agy } from "./agy";
import { claude } from "./claude";
import { codex } from "./codex";
import type { Asker, Reviewer } from "./types";

/** The CLIs that review PRs. */
export const REVIEWERS: Record<ReviewHarness, Reviewer> = { claude, codex, agy };
/** The CLIs that answer one-turn questions. */
export const CLIS: Record<HarnessName, Asker> = REVIEWERS;
