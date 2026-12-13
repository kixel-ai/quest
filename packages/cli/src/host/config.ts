import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { hostAlias, hostScope, resourceLimit } from "@kixel-ai/quest-protocol/host";
import { parser } from "@kixel-ai/quest-protocol/parse";

const p = parser("host config");

function endpoint(value: unknown): URL {
	const url = new URL(p.text(value, "endpoint"));
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
	)
		p.fail("use HTTPS or loopback HTTP without credentials, query or fragment");
	return url;
}

function path(value: unknown): string {
	const name = p.text(value, "path");
	return isAbsolute(name) ? name : p.fail("absolute path");
}

function resources<T>(value: unknown, extra: string[], parse: (item: Record<string, unknown>) => T) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > resourceLimit) return p.fail("resources");
	const ids = new Set<string>();
	return value.map((item) => {
		if (!p.isObject(item)) return p.fail("resource");
		p.exact(item, ["id", ...extra], "resource");
		const id = hostAlias(item.id);
		if (ids.has(id)) p.fail("duplicate id");
		ids.add(id);
		return { id, ...parse(item) };
	});
}

/** Select the full set of inputs once. Exporter downtime cannot change collectors. */
export function hostConfig(value: unknown) {
	if (!p.isObject(value)) return p.fail("object");
	p.exact(
		value,
		[
			"host",
			"relay",
			"grant",
			"intervalMs",
			"node",
			"cache",
			"cgroup",
			"mounts",
			"services",
			"disks",
			"interfaces",
		],
		"config",
	);
	const relay = endpoint(value.relay);
	const project = hostAlias(relay.pathname.slice(1));
	const node = value.node === undefined ? undefined : endpoint(value.node);
	const device = (list: unknown) =>
		resources(list, ["device"], (item) => ({ device: p.text(item.device, "device") }));
	const mounts = resources(value.mounts, ["path", "floorBytes", "check"], (item) => ({
		path: path(item.path),
		floorBytes: p.whole(item.floorBytes, "floorBytes"),
		check: item.check === undefined ? false : p.flag(item.check, "check"),
	}));
	const services = resources(value.services, ["unit", "check"], (item) => ({
		unit: p.text(item.unit, "unit"),
		check: item.check === undefined ? false : p.flag(item.check, "check"),
	}));
	if (!node && [...mounts, ...services].some((item) => item.check)) p.fail("checks require node exporter");
	return {
		scope: hostScope(p.text(value.host, "host")),
		relay,
		project,
		grant: path(value.grant),
		intervalMs: value.intervalMs === undefined ? 5000 : p.whole(value.intervalMs, "intervalMs", 2147483647, 1),
		node,
		cache: value.cache === undefined ? undefined : endpoint(value.cache),
		cgroup: value.cgroup === undefined ? undefined : path(value.cgroup),
		mounts,
		services,
		disks: device(value.disks),
		interfaces: device(value.interfaces),
	};
}

/** Validated startup inputs. */
export type Config = ReturnType<typeof hostConfig>;

/** Check local scope and lifetime. Only the relay can verify the issuer's signature. */
export function readGrant(config: Config) {
	const fd = openSync(config.grant, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
	let token: string;
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.size > 65536 ||
			(process.platform !== "win32" &&
				(stat.uid !== process.getuid?.() || ![0o400, 0o600].includes(stat.mode & 0o7777)))
		)
			throw new Error("expected an owner-only 0400 or 0600 grant file");
		token = readFileSync(fd, "utf8").trim();
	} finally {
		closeSync(fd);
	}
	try {
		if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error();
		const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
		if (
			!p.isObject(claims) ||
			claims.root !== config.project ||
			"put" in claims ||
			!Array.isArray(claims.publish) ||
			claims.publish.length !== 1 ||
			claims.publish[0] !== config.scope
		)
			throw new Error();
		const expires = p.ordinal(claims.exp, "exp") * 1000;
		if (!Number.isSafeInteger(expires) || ("nbf" in claims && p.whole(claims.nbf, "nbf") * 1000 > Date.now()))
			throw new Error();
		return { token, expires };
	} catch {
		throw new Error("expected a JWT with exp and only this host's publication scope");
	}
}
