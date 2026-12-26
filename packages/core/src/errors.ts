// The errors a command reports by kind. Apart from what throws them, so the CLI starts without loading it.

/** A bad argument, such as a malformed PR or wait point, reported as a usage error. */
export class InputError extends Error {}

/** GitHub or a claim refused the request, such as someone else holding the PR; distinct from a failure. */
export class Refusal extends Error {}
