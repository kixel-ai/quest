import { DurableObject } from "cloudflare:workers";

function retired(): never {
	throw new Error("The hosted forge has retired.");
}

/** Keeps the previous deploy's RPC names while its requests drain. Pending alarms expire here. */
export class Refs extends DurableObject<Env> {
	alarm() {}

	begin(_repo: unknown, _refs: unknown): Promise<{ id: string } | { busy: string }> {
		return retired();
	}

	end(_id: unknown, _repo: unknown, _push: unknown): Promise<void> {
		return retired();
	}

	sync(_repo: unknown): Promise<void> {
		return retired();
	}

	settle(_repo: unknown): Promise<void> {
		return retired();
	}

	index(_repo: unknown, _scope: unknown): Promise<void> {
		return retired();
	}

	daily(_now: unknown): Promise<void> {
		return retired();
	}

	erase(): Promise<void> {
		return retired();
	}

	mergeBases(_forks: unknown): (string | null | undefined)[] {
		return retired();
	}

	committedAt(_sha: unknown): number | null {
		return retired();
	}

	known(_shas: unknown): boolean {
		return retired();
	}
}

/** A previously scheduled mirror alarm may arrive after the deploy that stopped scheduling it. */
export class Mirror extends DurableObject<Env> {
	alarm() {}

	ask(_id: unknown): Promise<void> {
		return retired();
	}
}
