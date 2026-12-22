import { isAbsolute } from "node:path";
import { hostCredential } from "@kixel-ai/quest-core/host-grant";
import { hostAlias, hostScope } from "@kixel-ai/quest-protocol/host";
import { parser } from "@kixel-ai/quest-protocol/parse";
import { importJWK, SignJWT } from "jose";
import { hostRelay } from "../src/host-subscription";

const p = parser("dashboard hosts");

/** The viewer inventory is independent of publisher and recorder credentials. */
export function dashboardHosts(setting: string) {
	const config: unknown = JSON.parse(setting);
	if (!p.isObject(config)) return p.fail("config");
	p.exact(config, ["relay", "key", "viewers", "intervalMs"], "config");
	const { relay, project } = hostRelay(config.relay);
	const key = p.text(config.key, "key");
	if (!isAbsolute(key)) p.fail("key");
	const interval = config.intervalMs === undefined ? 5000 : p.ordinal(config.intervalMs, "intervalMs");
	if (!p.isObject(config.viewers)) return p.fail("viewers");
	const viewers = new Map<string, string[]>();
	for (const [email, list] of Object.entries(config.viewers)) {
		if (!Array.isArray(list)) return p.fail("hosts");
		viewers.set(email, Array.from(new Set(list.map(hostAlias))));
	}
	async function issue(hosts: string[], now: number) {
		const jwk: unknown = JSON.parse(hostCredential(key));
		if (!p.isObject(jwk) || jwk.kty !== "oct" || jwk.alg !== "HS256") return p.fail("key");
		const kid = p.text(jwk.kid, "kid");
		const exp = Math.floor(now / 1000) + 300;
		const token = await new SignJWT({ root: project, subscribe: hosts.map(hostScope), exp })
			.setProtectedHeader({ alg: "HS256", kid })
			.setJti(crypto.randomUUID())
			.sign(await importJWK(jwk, "HS256"));
		return { relay: relay.href, token, expires: exp * 1000 };
	}
	return { origin: relay.origin.replace(/^http/, "ws"), viewers, issue, interval };
}

// Keep complete samples, including errors and removed sources. Bound history to one sample per minute.
export const historySQL = `SELECT host, started_at, incarnation, sample, captured_at, greatest(cadence_ms,60000) AS cadence_ms,
 groupArray(tuple(kind,id,status,observed_at,epoch,state,mapFromArrays(metrics.name,metrics.value))) AS sources
 FROM host_snapshots FINAL
 WHERE host IN {hosts:Array(String)} AND received_at >= toUnixTimestamp64Milli(now64(3)) - 7200000
 GROUP BY host,started_at,incarnation,sample,captured_at,host_snapshots.cadence_ms
 ORDER BY host,started_at DESC,incarnation DESC,sample DESC
 LIMIT 1 BY host,intDiv(min(received_at),60000)`;
