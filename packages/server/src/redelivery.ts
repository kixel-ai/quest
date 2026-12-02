import { array, link, string } from "@kixel-ai/quest-core/github/client";

/** Queue one new attempt per unsuccessful GUID since the last sweep, including failed retries. */
export async function redeliver(request: (path: string, method: string) => Promise<Response>, since: number) {
	const failed = new Map<string, number>();
	const succeeded = new Set<string>();
	let path: string | undefined = "/app/hook/deliveries?per_page=100";
	while (path) {
		const response = await request(path, "GET");
		if (!response.ok) throw new Error(`list deliveries: HTTP ${response.status}`);
		let older = false;
		for (const attempt of array(await response.json())) {
			if (Date.parse(string(attempt.delivered_at)) < since) {
				older = true;
				continue;
			}
			const guid = string(attempt.guid);
			if (attempt.status === "OK") succeeded.add(guid);
			else if (!failed.has(guid)) {
				if (typeof attempt.id !== "number" || !Number.isSafeInteger(attempt.id))
					throw new Error("invalid delivery id");
				failed.set(guid, attempt.id);
			}
		}
		path = older ? undefined : link(response, "next");
	}
	const failures: unknown[] = [];
	for (const [guid, id] of failed) {
		if (succeeded.has(guid)) continue;
		try {
			const response = await request(`/app/hook/deliveries/${id}/attempts`, "POST");
			await response.body?.cancel();
			if (!response.ok) throw new Error(`retry delivery ${guid}: HTTP ${response.status}`);
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, "GitHub refused redelivery attempts");
}

/** Sweep the retained history on boot and the elapsed window each hour thereafter. */
export function recovery(request: (path: string, method: string) => Promise<Response>) {
	let since = 0;
	async function sweep() {
		const start = Date.now();
		try {
			await redeliver(request, since);
			// Overlap the next window past GitHub's 10 s delivery timeout and clock skew, so an attempt still in flight
			// when this sweep listed is seen next time; a GUID that since succeeded is skipped.
			since = start - 300_000;
		} catch (error) {
			console.error("GitHub redelivery sweep failed", error);
		} finally {
			setTimeout(sweep, 3_600_000);
		}
	}
	void sweep();
}
