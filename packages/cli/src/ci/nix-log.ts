// Nix's `--log-format internal-json` stderr, read back into the text Nix would have printed and a tally of what it
// substituted from where, for opted-in cache-savings logs.

import type { NixSubstitutions } from "@kixel-ai/quest-core";

/** The arguments that make Nix log what {@link nixLog} reads. */
export const NIX_JSON_LOG = ["--log-format", "internal-json"];

/** Nix's activity and result types (`libutil/logging.hh`) that the tally reads. */
const FILE_TRANSFER = 101;
const BUILD = 105;
const SUBSTITUTE = 108;
const BUILD_LOG_LINE = 101;
const POST_BUILD_LOG_LINE = 107;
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
	/** A download's bytes so far. */
	done?: number;
}

/**
 * A tally of the Nix runs logged with {@link NIX_JSON_LOG} whose stderr it reads. `named` lists the repository's own
 * substituters, which keep their host name.
 */
export function nixLog(named: readonly string[]) {
	const tally: NixSubstitutions = { substituters: {}, builds: 0 };
	/** A reader of one Nix run's stderr, line by line, since each run numbers its own activities. */
	const stream = () => {
		const activities = new Map<number, Activity>();
		/** The substituter whose substitution `activity` serves: the nearest substitute among its ancestors. */
		const servedBy = (activity: Activity): string | undefined => {
			const seen = new Set<Activity>();
			let at: Activity | undefined = activity;
			while (at !== undefined && at.substituter === undefined && !seen.has(at)) {
				seen.add(at);
				at = activities.get(at.parent);
			}
			return at?.substituter;
		};
		/** Tally one line, returning the text Nix would have printed for it without {@link NIX_JSON_LOG}, or null. */
		return (line: string): string | null => {
			if (!line.startsWith("@nix ")) return line;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line.slice(5));
			} catch {
				return line;
			}
			// JSON that is no object, such as `@nix null`, is no Nix event either.
			if (typeof event !== "object" || event === null) return line;
			const { action, id, type, level } = event;
			const fields = Array.isArray(event.fields) ? event.fields : [];
			const shown = typeof level === "number" && level <= INFO;
			if (action === "msg") return shown && typeof event.msg === "string" ? event.msg : null;
			if (typeof id !== "number") return null;
			if (action === "start" && typeof type === "number") {
				const activity: Activity = { type, parent: typeof event.parent === "number" ? event.parent : 0 };
				if (type === SUBSTITUTE && typeof fields[1] === "string") {
					activity.substituter = substituterName(fields[1], named);
					tally.substituters[activity.substituter] ??= { paths: 0, downloadBytes: 0 };
					tally.substituters[activity.substituter]!.paths++;
				} else if (type === BUILD) tally.builds++;
				activities.set(id, activity);
				return shown && typeof event.text === "string" && event.text !== "" ? event.text : null;
			}
			if (action === "result" && (type === BUILD_LOG_LINE || type === POST_BUILD_LOG_LINE))
				return typeof fields[0] === "string" ? fields[0] : null;
			if (action === "stop") activities.delete(id);
			else if (action === "result" && type === PROGRESS) {
				const activity = activities.get(id);
				const done = fields[0];
				if (activity?.type !== FILE_TRANSFER || typeof done !== "number" || done < 0) return null;
				// A retried download starts again from nothing, and its bytes count again.
				const added = done - (activity.done !== undefined && done >= activity.done ? activity.done : 0);
				activity.done = done;
				const substituter = servedBy(activity);
				if (substituter !== undefined) tally.substituters[substituter]!.downloadBytes += added;
			}
			return null;
		};
	};
	return {
		stream,
		/** Tally one Nix run's whole stderr, returning the text it would have printed without {@link NIX_JSON_LOG}. */
		read(stderr: string): string {
			const line = stream();
			return stderr
				.split("\n")
				.flatMap((each) => {
					const text = line(each);
					return text === null ? [] : [text];
				})
				.join("\n");
		},
		summary: (): NixSubstitutions => structuredClone(tally),
	};
}

export type NixLog = ReturnType<typeof nixLog>;
