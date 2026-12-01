// Keep the route names reserved in the short-link backfill too.
const RESERVED = new Set([
	"a",
	"accounts",
	"alerts",
	"api",
	"assets",
	"decisions",
	"factory",
	"favicon.svg",
	"forge",
	"github",
	"heartbeats",
	"inbox",
	"list",
	"live",
	"llms.txt",
	"llms.txt.json",
	"llms.txt.md",
	"login",
	"mbx",
	"ops",
	"p",
	"pending",
	"people",
	"queue",
	"quota",
	"rebuild",
	"records",
	"repos",
	"reviews",
	"setup",
	"sign-in",
	"sign-out",
	"stats",
	"theme",
	"tokens",
	"transcripts",
]);

/** The canonical spelling of a repository slug, or null if it cannot own a route. */
export function normalize(value: string): string | null {
	const slug = value.toLowerCase();
	return /^[a-z0-9._-]+$/.test(slug) && slug !== "." && slug !== ".." && !RESERVED.has(slug) ? slug : null;
}

/** The path of a PR or issue. */
export const itemPath = (slug: string, number: number): string => `/${slug}/${number}`;

/** The path of a quest document beneath quest/. */
export const questPath = (slug: string, path: string): string => {
	const stem = path.slice("quest/".length, -".md".length).split("/").map(encodeURIComponent).join("/");
	// Leave the literal suffix available for representation selection, even for a file named e.g. build.json.md.
	return `/${slug}/q/${stem.replace(/\.(md|json)$/, "%2E$1")}`;
};

/** A repository id and its local prompt id form one stable public identifier. */
export const promptPath = (repo: number, id: number): string => `/p/${repo}-${id}`;

/** A positive base-10 id that JavaScript can pass to SQLite without rounding. */
export function numberOf(value: string): number | null {
	const id = Number(value);
	return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(id) ? id : null;
}
