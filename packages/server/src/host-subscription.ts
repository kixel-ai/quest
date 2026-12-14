import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostGrant } from "@kixel-ai/quest-core/host-grant";
import { hostAlias, hostScope } from "@kixel-ai/quest-protocol/host";
import { parser } from "@kixel-ai/quest-protocol/parse";
import { Snapshot } from "@moq/json";
import { Connection, Origin, Path } from "@moq/net";
import { recorder } from "./host-history";
import type { Connection as Database } from "./shared/clickhouse";

const p = parser("host history");

/** Only project URLs on TLS or loopback can receive relay credentials. */
export function hostRelay(address: unknown) {
	const relay = new URL(p.text(address, "relay"));
	if (
		relay.username ||
		relay.password ||
		relay.search ||
		relay.hash ||
		(relay.protocol !== "https:" &&
			!(relay.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(relay.hostname)))
	)
		p.fail("relay");
	const project = hostAlias(relay.pathname.slice(1));
	return { relay, project };
}

/** Validate the local project and inventory before reading any credential. */
export function historyConfig(value: unknown) {
	if (!p.isObject(value)) return p.fail("config");
	p.exact(value, ["relay", "grant", "hosts", "cadenceMs"], "config");
	const { relay, project } = hostRelay(value.relay);
	const grant = p.text(value.grant, "grant");
	if (!isAbsolute(grant)) p.fail("grant");
	if (!Array.isArray(value.hosts) || !value.hosts.length) return p.fail("hosts");
	const hosts = value.hosts.map(hostAlias);
	if (new Set(hosts).size !== hosts.length) p.fail("duplicate host");
	const cadence = value.cadenceMs === undefined ? 60000 : p.whole(value.cadenceMs, "cadenceMs", 2147483647, 1);
	return { relay, project, grant, hosts, cadence };
}

type Config = ReturnType<typeof historyConfig>;

/** Only exact configured subscriptions are permitted, even during rotation. */
export function subscriptionGrant(config: Config) {
	const { token, expires, claims } = hostGrant(config.grant, config.project);
	const scopes = config.hosts.map(hostScope);
	if (
		expires <= Date.now() ||
		"publish" in claims ||
		"get" in claims ||
		!Array.isArray(claims.subscribe) ||
		!claims.subscribe.length ||
		!claims.subscribe.every((scope) => scopes.includes(scope))
	)
		p.fail("subscribe-only grant");
	const allowed = new Set(claims.subscribe as string[]);
	return {
		token,
		expires,
		hosts: config.hosts.filter((host) => allowed.has(hostScope(host))),
	};
}

type Observe = ReturnType<typeof recorder>["observe"];

async function read(origin: Origin.Producer, host: string, observe: Observe, signal: AbortSignal) {
	while (!signal.aborted) {
		const request = origin.request(Path.from(hostScope(host)));
		try {
			const broadcast = await request.broadcast();
			const consumer = new Snapshot.Consumer({
				track: broadcast.track("snapshot"),
			});
			try {
				while (!signal.aborted) {
					const frame = await consumer.latest();
					if (!frame || signal.aborted) break;
					observe(host, frame.value);
				}
			} finally {
				consumer.close();
			}
		} catch {
			// A missing or malformed publication cannot interrupt its siblings.
		} finally {
			request.close();
		}
		if (!signal.aborted) await delay(1000, undefined, { signal }).catch(() => {});
	}
}

async function subscribe(config: Config, observe: Observe, shutdown: AbortSignal) {
	while (!shutdown.aborted) {
		const cancel = new AbortController();
		const signal = AbortSignal.any([shutdown, cancel.signal]);
		const origin = new Origin.Producer();
		let session: Connection.Session | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let readers: Promise<void>[] = [];
		function close() {
			session?.abort();
			origin.close();
		}
		signal.addEventListener("abort", close, { once: true });
		try {
			const { token, expires, hosts } = subscriptionGrant(config);
			function verify() {
				try {
					if (Date.now() < expires && subscriptionGrant(config).token === token) {
						timer = setTimeout(verify, Math.min(1000, expires - Date.now()));
						return;
					}
				} catch {
					// A missing or unreadable file also revokes the session.
				}
				cancel.abort();
			}
			timer = setTimeout(verify, Math.min(1000, expires - Date.now()));
			session = await Connection.connect({
				url: config.relay,
				tokens: [token],
				versions: ["moq-lite-07"],
				webtransport: { enabled: false },
				consume: origin,
				signal,
			});
			if (signal.aborted || Date.now() >= expires) session.abort();
			else {
				readers = hosts.map((host) => read(origin, host, observe, signal));
				await session.closed;
			}
		} catch {
			// Never print credentials, URLs or a peer's error text.
			console.warn("Host history offline. Retrying relay and grant.");
		} finally {
			clearTimeout(timer);
			cancel.abort();
			await Promise.all(readers);
		}
		if (!shutdown.aborted) await delay(1000, undefined, { signal: shutdown }).catch(() => {});
	}
}

/** Run independently of HTTP readiness. Drain the last batch after closing all readers. */
export async function recordHosts(db: Database, setting: string, shutdown: AbortSignal) {
	const config = historyConfig(JSON.parse(setting));
	const history = recorder(db, config.hosts, config.cadence);
	const timer = setInterval(() => void history.flush(), Math.min(config.cadence, 5000));
	try {
		await subscribe(config, history.observe, shutdown);
	} finally {
		clearInterval(timer);
		await history.close();
	}
}
