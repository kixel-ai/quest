/** The release GitHub marks latest, which need not be the first in creation order.
 * Prove absence with a successful listing. A missing /latest can also mean a failed read. */
export async function latestRelease(get: (path: string) => Promise<unknown>): Promise<string> {
	for (let page = 1; ; page++) {
		const items = await get(`releases?per_page=100&page=${page}`);
		if (!Array.isArray(items)) throw new Error("Invalid GitHub release listing");
		for (const item of items) {
			if (typeof item.draft !== "boolean" || typeof item.prerelease !== "boolean")
				throw new Error("Invalid GitHub release");
			if (item.draft || item.prerelease) continue;
			const release = (await get("releases/latest")) as { tag_name: string; id: number };
			if (
				typeof release.tag_name !== "string" ||
				!release.tag_name ||
				/[\r\n`]/.test(release.tag_name) ||
				!Number.isSafeInteger(release.id)
			)
				throw new Error("Invalid latest release");
			return `${release.tag_name} (#${release.id})`;
		}
		if (items.length < 100) return "none";
	}
}
