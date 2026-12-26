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

const readToken = s.object({ token: s.text, expiresAt: s.instant, viewer: s.text });

/** A short-lived single-repository GitHub App read token returned by {@link GITHUB_READ_TOKEN}. */
type GitHubReadToken = Infer<typeof readToken>;

/** Validate a {@link GITHUB_READ_TOKEN} response. */
export const parseGitHubReadToken = (value: unknown): GitHubReadToken => parse(readToken, value, "github read token");
