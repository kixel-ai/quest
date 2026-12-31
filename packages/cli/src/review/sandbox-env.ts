import { devNull } from "node:os";

/** Git for Windows rejects the device namespace path Node returns for devNull. */
export const gitNull = process.platform === "win32" ? "NUL" : devNull;

/** Environment variables that a reviewer's tool subprocess may inherit by default. */
export const KEPT_ENVIRONMENT =
	/^(?:PATH|HOME|USER|LOGNAME|SHELL|TERM|TZ|LANG|LANGUAGE|LC_[A-Z]+|TMPDIR|LOCALE_ARCHIVE|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_GLOBAL|GIT_ATTR_NOSYSTEM|GIT_TERMINAL_PROMPT)$/;
export const WINDOWS_CORE_ENV = [
	"SYSTEMROOT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"PATHEXT",
	"COMSPEC",
	"PATH",
] as const;
export const keptEnvironmentNames = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) =>
	Object.keys(env).filter((name) => {
		const normalized = platform === "win32" ? name.toUpperCase() : name;
		return (
			KEPT_ENVIRONMENT.test(normalized) || (platform === "win32" && WINDOWS_CORE_ENV.includes(normalized as never))
		);
	});
export const gitSettings = (env: NodeJS.ProcessEnv): string[] => {
	const names = Object.keys(env).filter((name) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(name));
	const keys = names.filter((name) => name.startsWith("GIT_CONFIG_KEY_"));
	return keys.every((name) =>
		/^(?:filter\..+|submodule\.recurse|core\.(?:hooksPath|fsmonitor|symlinks|attributesFile|sparseCheckout|autocrlf|longpaths))$/i.test(
			env[name] ?? "",
		),
	)
		? names
		: [];
};
