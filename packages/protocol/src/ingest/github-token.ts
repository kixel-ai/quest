// A read token request, `GET /ingest/github-token`.

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

/** Writer-only short-lived read-only GitHub App installation token for one admitted repository. */
export const GITHUB_READ_TOKEN = "/ingest/github-token";

/**
 * The optional {@link GITHUB_READ_TOKEN} query parameter holding the hex SHA-256 of a token GitHub answered with 401,
 * so the server mints anew rather than serve that token again. It serves a token minted for that reason again until 30
 * seconds later, when another rejection may replace it.
 */
export const GITHUB_READ_TOKEN_REJECTED = "rejected";

/**
 * The optional {@link GITHUB_READ_TOKEN} query parameter holding comma-separated hex SHA-256 digests (up to
 * {@link GITHUB_READ_TOKEN_EXHAUSTED_MAX}) of tokens whose primary GitHub rate limit is spent, so the server cools down
 * their App installations and returns a token from another healthy App in its pool.
 */
export const GITHUB_READ_TOKEN_EXHAUSTED = "exhausted";

/**
 * The optional {@link GITHUB_READ_TOKEN} query parameter holding the ISO-8601 instant when the most recently exhausted
 * token's primary GitHub rate limit resets; accepted only alongside {@link GITHUB_READ_TOKEN_EXHAUSTED}.
 */
export const GITHUB_READ_TOKEN_RESET_AT = "resetAt";

/** Most exhausted token digests one {@link GITHUB_READ_TOKEN} request may list. */
export const GITHUB_READ_TOKEN_EXHAUSTED_MAX = 16;

const readToken = s.object({ token: s.text, expiresAt: s.instant, viewer: s.text });

/** A short-lived single-repository GitHub App read token returned by {@link GITHUB_READ_TOKEN}. */
type GitHubReadToken = Infer<typeof readToken>;

/** Validate a {@link GITHUB_READ_TOKEN} response. */
export const parseGitHubReadToken = (value: unknown): GitHubReadToken => parse(readToken, value, "github read token");
