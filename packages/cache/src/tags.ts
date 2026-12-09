export interface RulesetApi {
	get<T>(path: string): Promise<T>;
	all<T>(path: string): Promise<{ items: T[] }>;
}

/** A ruleset as GitHub lists it, and the rules and ref conditions it reads back with them. */
interface Ruleset {
	id: number;
	target?: string;
	enforcement: string;
	conditions?: { ref_name?: { include?: string[]; exclude?: string[] } } | null;
	rules?: { type: string }[];
	/** Who may skip its rules; GitHub shows it only to a reader allowed to edit the ruleset, which the App is. */
	bypass_actors?: { actor_id: number | null; actor_type: string }[];
}

/** GitHub Actions' own App, whose token any writer's workflow on any branch holds. */
const ACTIONS_APP = 15368;

/**
 * Whether `actor` may bypass a tag ruleset without letting an ordinary writer create the tag: an organization or
 * enterprise owner, the repository's Admin or Maintain role, or an App other than GitHub Actions, whose key its
 * installer keeps. The Write role, teams, deploy keys, and anything newer are not.
 */
function trustedBypass(actor: { actor_id: number | null; actor_type: string }): boolean {
	switch (actor.actor_type) {
		case "OrganizationAdmin":
		case "EnterpriseOwner":
			return true;
		case "RepositoryRole":
			// GitHub's built-in roles: 2 is Maintain and 5 is Admin.
			return actor.actor_id === 2 || actor.actor_id === 5;
		case "Integration":
			return actor.actor_id !== null && actor.actor_id !== ACTIONS_APP;
		default:
			return false;
	}
}

/**
 * Whether GitHub's ref `pattern` matches `ref`, as its rulesets read fnmatch: `*` and `?` stop at `/`. Null for syntax
 * this does not read (`**`, classes, braces, escapes), which a caller must take the safe way.
 */
export function refMatches(pattern: string, ref: string): boolean | null {
	if (pattern === "~ALL") return true;
	if (/\*\*|[[\]{}\\~]/.test(pattern)) return null;
	const source = pattern
		.replace(/[.+^$|()]/g, "\\$&")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]");
	return new RegExp(`^${source}$`).test(ref);
}

/**
 * Whether the repository at `path`'s active tag rulesets, its organization's included, restrict both creating and
 * updating `ref` for everyone but a {@link trustedBypass} actor, so no ordinary writer could have put a run on it.
 * A ruleset that lets anyone else bypass it, or whose bypass list GitHub leaves out, guards nothing. Throws when
 * GitHub cannot say, so a failed read never admits a push.
 */
export async function tagGuarded(api: RulesetApi, path: string, ref: string): Promise<boolean> {
	const { items } = await api.all<Ruleset>(`${path}/rulesets?targets=tag&includes_parents=true&per_page=100`);
	const blocked = new Set<string>();
	for (const listed of items) {
		if (listed.enforcement !== "active" || (listed.target !== undefined && listed.target !== "tag")) continue;
		// The list leaves out each ruleset's conditions and rules.
		const ruleset = await api.get<Ruleset>(`${path}/rulesets/${listed.id}`);
		if (ruleset.enforcement !== "active" || ruleset.target !== "tag") continue;
		const names = ruleset.conditions?.ref_name;
		// An include pattern this cannot read matches nothing, and an exclude pattern it cannot read matches everything.
		if (!(names?.include ?? []).some((pattern) => refMatches(pattern, ref) === true)) continue;
		if ((names?.exclude ?? []).some((pattern) => refMatches(pattern, ref) !== false)) continue;
		if (ruleset.bypass_actors === undefined || !ruleset.bypass_actors.every(trustedBypass)) continue;
		for (const rule of ruleset.rules ?? []) blocked.add(rule.type);
	}
	return blocked.has("creation") && blocked.has("update");
}
