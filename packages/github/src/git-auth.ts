// Credentials belong only to trusted Git subprocesses, never repository configuration or child trees.

/** The environment that authenticates a Git subprocess's GitHub HTTPS requests with `token` and no credential helper. */
export function gitAuthentication(token: string): Record<string, string> {
	return {
		GIT_CONFIG_COUNT: "3",
		// Drops a header the checkout already sends, as actions/checkout's, which GitHub refuses beside another.
		GIT_CONFIG_KEY_2: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_2: `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`,
		GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_0: "",
		GIT_CONFIG_KEY_1: "credential.helper",
		GIT_CONFIG_VALUE_1: "",
	};
}
