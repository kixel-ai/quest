/** Give Bun the run's budget, keeping a lower limit such as the server suite's ClickHouse pool size. */
export function parallelArgs(args: string[], budget: string | undefined): string[] {
	if (budget === undefined) return args;
	if (!/^[1-9]\d*$/.test(budget) || !Number.isSafeInteger(Number(budget)))
		throw new Error(`QUEST_WORKERS must be a positive integer, not ${budget}`);
	const workers = Number(budget);
	let parallel = false;
	const forwarded = args.map((arg) => {
		if (arg !== "--parallel" && !arg.startsWith("--parallel=")) return arg;
		parallel = true;
		if (arg === "--parallel") return `--parallel=${workers}`;
		const value = arg.slice("--parallel=".length);
		if (!/^[1-9]\d*$/.test(value)) throw new Error(`--parallel must be a positive integer, not ${value}`);
		return `--parallel=${Math.min(Number(value), workers)}`;
	});
	if (!parallel) forwarded.unshift(`--parallel=${workers}`);
	return forwarded;
}
