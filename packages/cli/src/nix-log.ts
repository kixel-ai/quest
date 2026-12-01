// Nix's `--log-format internal-json` stderr, read back into the text Nix would have printed and a tally of what it
// substituted from where, for opted-in cache-savings logs.

/** What Nix substituted and built during a run, by substituter: a public cache's host name, else `peer`. */
export interface NixSubstitutions {
	substituters: Record<string, { paths: number; downloadBytes: number }>;
	builds: number;
}

/** The arguments that make Nix log what {@link nixLog} reads. */
export const NIX_JSON_LOG = ["--log-format", "internal-json"];

/** Nix's activity and result types (`libutil/logging.hh`) that the tally reads. */
const FILE_TRANSFER = 101;
const BUILD = 105;
const SUBSTITUTE = 108;
const PROGRESS = 105;
/** The most verbose level Nix prints by default (`lvlInfo`). */
const INFO = 3;

/** Hosts of the public caches every repository may name without leaking a private address. */
const PUBLIC_CACHES = ["cache.nixos.org", "nix.kixel.quest"];

/** Suffixes of names only a private network resolves. */
const PRIVATE_SUFFIXES = [".local", ".lan", ".internal", ".home", ".home.arpa", ".localhost", ".ts.net", ".corp"];

/**
 * The name a cache-savings log gives `substituter`: its host when it is a public cache, Kixel Quest's or nixpkgs', or
 * one `named` lists (the repository's flake's), else `peer`, so no private, LAN, or IP address leaves the host.
 */
export function substituterName(substituter: string, named: readonly string[]): string {
	let url: URL;
	try {
		url = new URL(substituter);
	} catch {
		return "peer";
	}
	const host = url.hostname.toLowerCase();
	if (url.protocol !== "https:" && url.protocol !== "http:") return "peer";
	// An IPv6 literal keeps its brackets; an IPv4 one is all digits and dots.
	if (host.startsWith("[") || /^[\d.]+$/.test(host) || !host.includes(".")) return "peer";
	if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "peer";
	const listed = named.some((each) => {
		try {
			return new URL(each).hostname.toLowerCase() === host;
		} catch {
			return false;
		}
	});
	return PUBLIC_CACHES.includes(host) || listed ? host : "peer";
}

interface Activity {
	type: number;
	parent: number;
	substituter?: string;
	done?: number;
}

/**
 * A tally of the Nix runs whose stderr `read` is handed, logged with {@link NIX_JSON_LOG}. `named` lists the
 * repository's own substituters, which keep their host name.
 */
export function nixLog(named: readonly string[]) {
	const tally: NixSubstitutions = { substituters: {}, builds: 0 };
	return {
		/** Tally one Nix run's stderr, returning the text it would have printed without {@link NIX_JSON_LOG}. */
		read(stderr: string): string {
			const activities = new Map<number, Activity>();
			const text: string[] = [];
			for (const line of stderr.split("\n")) {
				if (!line.startsWith("@nix ")) {
					text.push(line);
					continue;
				}
				let event: Record<string, unknown>;
				try {
					event = JSON.parse(line.slice(5));
				} catch {
					text.push(line);
					continue;
				}
				const { action, id, type, level } = event;
				const fields = Array.isArray(event.fields) ? event.fields : [];
				const shown = typeof level === "number" && level <= INFO;
				if (action === "msg" && shown && typeof event.msg === "string") text.push(event.msg);
				else if (action === "start" && typeof id === "number" && typeof type === "number") {
					if (shown && typeof event.text === "string" && event.text !== "") text.push(event.text);
					const parent = typeof event.parent === "number" ? event.parent : 0;
					const activity: Activity = { type, parent };
					if (type === SUBSTITUTE && typeof fields[1] === "string") {
						activity.substituter = substituterName(fields[1], named);
						const entry = (tally.substituters[activity.substituter] ??= { paths: 0, downloadBytes: 0 });
						entry.paths++;
					} else if (type === BUILD) tally.builds++;
					activities.set(id, activity);
				} else if (action === "result" && type === PROGRESS && typeof id === "number") {
					const activity = activities.get(id);
					if (activity?.type === FILE_TRANSFER && typeof fields[0] === "number" && fields[0] >= 0)
						activity.done = fields[0];
				}
			}
			// A download counts for the substitution it serves: the nearest substitute among its ancestors.
			for (const activity of activities.values()) {
				if (activity.type !== FILE_TRANSFER || activity.done === undefined) continue;
				const seen = new Set<Activity>();
				let at: Activity | undefined = activity;
				while (at !== undefined && at.substituter === undefined && !seen.has(at)) {
					seen.add(at);
					at = activities.get(at.parent);
				}
				if (at?.substituter !== undefined) tally.substituters[at.substituter]!.downloadBytes += activity.done;
			}
			return text.join("\n");
		},
		summary: (): NixSubstitutions => structuredClone(tally),
	};
}

export type NixLog = ReturnType<typeof nixLog>;
