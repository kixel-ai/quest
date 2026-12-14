import { expect, test } from "bun:test";
import { recorder } from "../src/host-history";
import { rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";

test("the restricted reader sees actual intervals, not retries or carried-forward gauges", async () => {
	const { db, reader } = await sharedClickHouse();
	const cadence = 60000;
	const start = () => recorder(db, ["build"], cadence);
	let history = start();
	let received = 1700000000000;
	function frame(incarnation: string, sample: number, minute: number, epoch: string, value: number, status = "ok") {
		const observedAt = minute * cadence;
		return {
			version: 1,
			scope: "hosts/build",
			startedAt: incarnation.charCodeAt(0),
			incarnation,
			sample,
			capturedAt: observedAt + sample,
			sources: [
				{
					kind: "ci",
					id: "work",
					status,
					observation: {
						observedAt,
						reading: { kind: "ci", epoch, cpuSeconds: value, memoryBytes: 42 },
					},
				},
			],
		};
	}
	async function record(value: unknown, elapsed = cadence) {
		received += elapsed;
		history.observe("build", value, received);
		await history.flush();
	}
	const first = frame("a", 1, 1, "boot", 10);
	expect(() => history.observe("build", { ...first, scope: "hosts/other" })).toThrow();
	await record(first);
	await record(frame("a", 2, 1.5, "boot", 11), 5000);
	await record(frame("a", 3, 1, "boot", 10, "error"), 5000);
	await record(frame("a", 4, 1, "boot", 10, "error"));
	await record(frame("a", 6, 2, "boot", 70));
	history = start();
	await record(frame("a", 6, 2, "boot", 70));
	history = start();
	await record(frame("a", 10, 7, "boot", 190, "error"));
	await record(frame("a", 11, 7, "boot", 190, "error"));
	expect(await rows(reader, "SELECT status, toInt32(observed_at) AS at FROM v_host_current")).toEqual([
		{ status: "error", at: 7 * cadence },
	]);
	await record(frame("b", 1, 8, "boot", 250), 1);
	await record(frame("b", 2, 9, "boot", 5));
	await record(frame("b", 3, 10, "device", 10), 1);
	await record(frame("c", 1, 11, "reboot", 100));
	await record(frame("d", 1, 11, "reboot", 101));
	// A restart after a backwards clock correction puts an older producer beyond the upper bound.
	await record(frame("e", 1, 6, "reboot", 120));
	await record(frame("f", 1, 8, "reboot", 125));
	await record(frame("g", 1, 6.5, "reboot", 130));
	history = start();
	await record({ ...first, capturedAt: 99999999 });
	expect(await rows(reader, "SELECT incarnation FROM v_host_current")).toEqual([{ incarnation: "g" }]);
	expect(await rows(reader, "SELECT toInt32(count()) AS n FROM host_snapshots")).toEqual([{ n: 14 }]);
	const points = [
		[1, 10],
		[2, 70],
		[7, 190],
		[8, 250],
		[9, 5],
		[10, 10],
		[11, 100],
		[11, 101],
		[6, 120],
		[8, 125],
		[6.5, 130],
	] as const;
	const expected = points.map(([at, value], i) => {
		const prev = points[i - 1];
		const seconds = prev ? (at - prev[0]) * 60 : 0;
		const boundary = !prev
			? "first"
			: i === 5 || i === 6
				? "reset"
				: seconds <= 0
					? "nonpositive"
					: value < prev[1]
						? "decrease"
						: "ok";
		const delta = prev && boundary === "ok" ? value - prev[1] : null;
		return {
			value,
			boundary,
			delta,
			rate: delta === null ? null : delta / seconds,
			gap: seconds > 180,
		};
	});
	expect(
		await rows(
			reader,
			"SELECT value,boundary,delta,rate_per_second AS rate,gap FROM v_host_history(from_ms=0, until_ms=720000) WHERE name='cpuSeconds' ORDER BY started_at,sample",
		),
	).toEqual(expected);
	expect(
		await rows(
			reader,
			"SELECT value,boundary,delta,rate_per_second AS rate,gap FROM v_host_history(from_ms=390000, until_ms=420000) WHERE name='cpuSeconds'",
		),
	).toEqual([expected[10]]);
	expect(
		await rows(
			reader,
			"SELECT value,boundary,delta,rate_per_second AS rate,gap FROM v_host_history(from_ms=420000, until_ms=480000) WHERE name='cpuSeconds'",
		),
	).toEqual([expected[2]]);
	expect(
		await rows(
			reader,
			"SELECT value,unit,delta,gap FROM v_host_history(from_ms=0, until_ms=720000) WHERE name='memoryBytes' ORDER BY started_at,sample",
		),
	).toEqual(expected.map(({ gap }) => ({ value: 42, unit: "bytes", delta: null, gap })));
});
