// Models: health.

import { duration, e, empty, fmt, money, num, panel, pct, pill, table, utc } from "./display.js";
import { age, stack, time } from "./shared.js";
import { D, now } from "./state.js";

export function modelHealthTab() {
	const durations = D.durations ?? [];
	const span = (p50, p90) => [p50, p90].map((ms) => duration(ms == null ? null : ms / 1000)).join(" / ");
	const durationPanel = panel(
		"Session duration · 2h vs prior 7d",
		D.durations === null
			? empty("Session durations unavailable.")
			: durations.length
				? table(
						["Model", "Sessions", "p50 / p90", "Baseline sessions", "Baseline p50 / p90", "Freshness"],
						durations.map((x) => [
							e(x.m),
							num(x.rn),
							span(x.rp, x.r90),
							num(x.bn),
							span(x.bp, x.b90),
							x.fresh ? age(x.fresh) : "—",
						]),
					)
				: empty("No session durations."),
	);

	// Compact A/B experiments table with sample targets & ETAs
	const observed = new Map((D.experiments ?? []).map((x) => [x.cell, x]));
	const expRows = (D.designs ?? []).map((design) => {
		const obs = observed.get(design.cell) ?? {};
		const ctrl = observed.get(`arm:${design.cohort}:${design.control}`);
		const isCtrl = design.arm === design.control;
		const costKey = design.surface === "writer" ? "mean_usd" : "per_pr_usd";
		const cost = obs[costKey];
		const deltaCost = !isCtrl && cost != null && ctrl?.[costKey] != null ? cost - ctrl[costKey] : null;
		const target = obs.target_prs;
		const progress = target ? `${num(obs.merged_prs ?? 0)} / ${num(target)}` : num(obs.prs ?? 0);
		const eta = design.ended
			? pill(`Ended ${e(design.ended)}`, "muted")
			: obs.eta_at
				? utc(obs.eta_at) <= now
					? pill("Ready", "green")
					: fmt(time(obs.eta_at))
				: "—";
		return [
			e(design.cohort),
			e(design.surface),
			`${e(design.label)} (${e(design.arm)}${isCtrl ? " · ctrl" : ""})`,
			progress,
			eta,
			obs.merged_7d ? `${pct(obs.escape_7d_pct)} (${num(obs.escaped_7d)}/${num(obs.merged_7d)})` : "—",
			money(cost),
			deltaCost == null
				? "—"
				: `<span class="${deltaCost <= 0 ? "green" : "red"}">${deltaCost > 0 ? "+" : "−"}${money(Math.abs(deltaCost))}</span>`,
		];
	});
	const expPanel = expRows.length
		? panel(
				"A/B experiments",
				table(
					["Experiment", "Surface", "Arm", "Merged / target", "ETA", "7d escape %", "API / PR", "Δ vs control"],
					expRows,
				),
			)
		: "";

	const mixPanel = panel(
		"Top active models · 14d (≥10 sessions)",
		table(
			["Model", "Effort", "Sessions", "Est. cost", "API value"],
			(D.models ?? []).map((x) => [e(x.m), e(x.e || "—"), num(x.n), money(x.c), money(x.a)]),
		),
	);

	return stack(durationPanel + expPanel + mixPanel);
}
