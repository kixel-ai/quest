// Each harness by name.

import type { ReviewHarness } from "../harness";
import { agy } from "./agy";
import { claude } from "./claude";
import { codex } from "./codex";
import type { Reviewer } from "./types";

/** The CLIs that review PRs. */
export const REVIEWERS: Record<ReviewHarness, Reviewer> = { claude, codex, agy };
