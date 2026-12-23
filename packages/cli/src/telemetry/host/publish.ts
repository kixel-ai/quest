import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { HostSnapshot } from "@kixel-ai/quest-protocol/host";
import { Snapshot } from "@moq/json";
import { Clock, Connection, Origin, Path, Time } from "@moq/net";
import { interrupts } from "../../sys/interrupt";
import { type Config, hostConfig, readGrant } from "./config";
import { sampler } from "./sample";

async function pause(ms: number, signal: AbortSignal) {
	try {
		await delay(ms, undefined, { signal });
	} catch (error) {
		if (!signal.aborted) throw error;
	}
}

// Grant checks must keep running through a stalled handshake, scrape or quiet track.
async function relay(config: Config, publish: Origin.Consumer, signal: AbortSignal) {
	let backoff = 250;
	while (!signal.aborted) {
		let grant: ReturnType<typeof readGrant> | undefined;
		try {
			grant = readGrant(config);
		} catch {
			/* Temporarily missing, invalid or mid-rotation. */
		}
		if (grant && grant.expires > Date.now()) {
			const { expires, token } = grant;
			const controller = new AbortController();
			const stop = AbortSignal.any([signal, controller.signal]);
			let session: Connection.Session | undefined;
			const close = () => session?.abort();
			stop.addEventListener("abort", close, { once: true });
			let timer: ReturnType<typeof setTimeout>;
			function verify() {
				try {
					if (Date.now() < expires && readGrant(config).token === token) {
						timer = setTimeout(verify, Math.min(1000, expires - Date.now()));
						return;
					}
				} catch {
					/* Revoke before rereading. */
				}
				controller.abort();
			}
			timer = setTimeout(verify, Math.min(1000, expires - Date.now()));
			try {
				session = await Connection.connect({
					url: config.relay,
					tokens: [token],
					versions: ["moq-lite-07"],
					webtransport: { enabled: false },
					publish,
					signal: stop,
				});
				if (stop.aborted || Date.now() >= expires) session.abort();
				else {
					// Lite 07 finishes SETUP before the peer answers the credential.
					const unwatch = session.auth.grant.watch((grant) => {
						if (grant?.publish.matches(config.scope)) backoff = 250;
					});
					await session.closed;
					unwatch();
				}
			} catch {
				/* Never log the connection URL or a peer's rejection text. */
			} finally {
				clearTimeout(timer);
				stop.removeEventListener("abort", close);
			}
			if (stop.aborted) {
				backoff = 250;
				continue;
			}
		}
		if (backoff === 250) console.warn("Host metrics offline. Retrying relay and grant.");
		await pause(backoff, signal);
		backoff = Math.min(5000, backoff * 2);
	}
}

/** Run in the foreground until interrupted. No repository, setup or telemetry state is involved. */
export async function publish(path: string) {
	const config = hostConfig(JSON.parse(readFileSync(path, "utf8")));
	readGrant(config);
	const cancel = interrupts();
	const origin = new Origin.Producer();
	const route = origin.route(Path.from(config.scope));
	const track = route.broadcast.createTrack("snapshot", {
		timescale: Time.Timescale.MILLI,
		maxAge: Clock.Duration.ZERO,
	});
	if (!track) throw new Error("cannot create host snapshot track");
	const producer = new Snapshot.Producer<HostSnapshot>({ track, deltas: false });
	const next = sampler(config, cancel.signal);
	const running = relay(config, origin.consume(), cancel.signal);
	try {
		while (!cancel.signal.aborted) {
			const value = await next();
			if (cancel.signal.aborted) break;
			producer.update(value, Time.Timestamp.fromMillis(value.capturedAt));
			await pause(config.intervalMs, cancel.signal);
		}
	} finally {
		cancel.stop("shutdown");
		await running;
		producer.close();
		origin.close();
		cancel.close();
	}
}
