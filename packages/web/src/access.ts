// Who may do what in a repository: members of its account may read and act, and an organization's owners maintain.
// A repository's outside collaborators hold a grant on it alone, which only the call sites that name `granted` honor.

/** What a person may do in a repository: read, write (any member), or maintain (an organization's owner). */
export const Access = { read: 1, write: 2, maintain: 3 } as const;
export type Access = (typeof Access)[keyof typeof Access];

/** The role `org_memberships` stores for the person whose own account it is, and for an organization's owner. */
export const ADMIN = "admin";

/** Whether person `?1` belongs to any allowed account, which every page but a collaborator's few asks. */
export const ELIGIBLE = "EXISTS (SELECT 1 FROM org_memberships WHERE github_id = ?1)";

/**
 * Whether the person `id` names is anyone this site serves: a member, or an outside collaborator GitHub lists a
 * repository to under an allowed account, indexed yet or not, so an index gap such as a reinstall never signs them out.
 */
export function admits(id: string): string {
	return `(EXISTS (SELECT 1 FROM org_memberships WHERE github_id = ${id}) OR EXISTS (SELECT 1 FROM repo_grants g
		JOIN accounts a ON a.github_id = g.account_id WHERE g.github_id = ${id}))`;
}

/** {@link admits} for person `?1`. */
export const ADMITTED = admits("?1");

/**
 * Whether person `?1` holds at least `level` in repository `r`: a member of the account its installation is on reads
 * and writes, and an owner maintains. Negative ids belong to the retired forge and grant nothing.
 */
export function holds(level: Access): string {
	const role = level === Access.maintain ? ` AND m.role = '${ADMIN}'` : "";
	return `(r.id > 0 AND EXISTS (SELECT 1 FROM org_memberships m JOIN installations i ON i.account_id = m.account_id
		WHERE m.github_id = ?1 AND i.id = r.installation_id${role}))`;
}

/**
 * {@link holds}, or an outside collaborator's grant of at least `level` on repository `r`, which never maintains. Only
 * for what a collaborator's `quest` needs: their forge reads and their own records, never a page or report.
 */
export function granted(level: Access): string {
	if (level === Access.maintain) return holds(level);
	return `(${holds(level)} OR (r.id > 0 AND EXISTS (SELECT 1 FROM repo_grants g JOIN installations i ON i.account_id = g.account_id
		WHERE g.github_id = ?1 AND g.repository_id = r.id AND i.id = r.installation_id AND g.level >= ${level})))`;
}
