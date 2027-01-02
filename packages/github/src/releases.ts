/** Maximum pages of drafts/prereleases scanned after a 404 on `releases/latest` before failing closed. */
export const MAX_RELEASE_PAGES = 10;

function formatLatest(value: unknown): string {
	if (!value || typeof value !== "object") throw new Error("Invalid latest release");
	const release = value as { tag_name?: unknown; id?: unknown };
	if (
		typeof release.tag_name !== "string" ||
		!release.tag_name ||
		/[\r\n`]/.test(release.tag_name) ||
		typeof release.id !== "number" ||
		!Number.isSafeInteger(release.id)
	)
		throw new Error("Invalid latest release");
	return `${release.tag_name} (#${release.id})`;
}

/** The release GitHub marks latest, which need not be the first in creation order.
 * Query /latest first; only on 404 prove absence with a bounded listing, since a 404 can also mean a missing repo or failed read. */
export async function latestRelease(get: (path: string) => Promise<unknown>): Promise<string> {
	try {
		return formatLatest(await get("releases/latest"));
	} catch (error) {
		if ((error as { status?: unknown })?.status !== 404) throw error;
	}
	for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
		const items = await get(`releases?per_page=100&page=${page}`);
		if (!Array.isArray(items)) throw new Error("Invalid GitHub release listing");
		for (const item of items) {
			if (
				!item ||
				typeof item !== "object" ||
				typeof (item as { draft?: unknown }).draft !== "boolean" ||
				typeof (item as { prerelease?: unknown }).prerelease !== "boolean"
			)
				throw new Error("Invalid GitHub release");
			if ((item as { draft: boolean; prerelease: boolean }).draft || (item as { prerelease: boolean }).prerelease)
				continue;
			// A release appeared between the 404 and the listing; re-read /latest once.
			return formatLatest(await get("releases/latest"));
		}
		if (items.length < 100) return "none";
	}
	throw new Error(`Exceeded ${MAX_RELEASE_PAGES} pages of GitHub releases without confirming no latest release`);
}
