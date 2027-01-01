// Independent matcher for the queue workflow's Bash patterns (at most one wildcard).
export function windowsPathMatches(path: string, pattern: string): boolean {
	const normalized = path.replaceAll("\\", "/");
	const [prefix, suffix, extra] = pattern.split("*");
	if (extra !== undefined) throw new Error(`Unsupported Windows pattern ${pattern}`);
	if (suffix === undefined) return normalized === prefix;
	return normalized.startsWith(prefix) && normalized.slice(prefix.length).endsWith(suffix);
}
