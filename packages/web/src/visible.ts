import { Access, holds } from "./access";

/**
 * Whether repository `r` is one person `?1` can read: public, or listed as theirs. Its own module, imported by every
 * query module, so no import cycle can read it before it is defined.
 */
export const VISIBLE = holds(Access.read);

/** What names a failure of a repository's Actions run reads, before its error, where pages show it. */
export const RUNS_FAILED = "Reading Actions runs: ";

/** The failure repository `r`'s row shows: its index's reads' while they fail, else its Actions runs' reads', so named. */
export const FAILURE = `coalesce(r.error, '${RUNS_FAILED}' || r.runs_error)`;
