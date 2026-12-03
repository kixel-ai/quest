// Who may do what in a repository: members of its account may read and act, and an organization's owners maintain.

/** What a person may do in a repository: read, write (any member), or maintain (an organization's owner). */
export const Access = { read: 1, write: 2, maintain: 3 } as const;
export type Access = (typeof Access)[keyof typeof Access];

/** The role `org_memberships` stores for the person whose own account it is, and for an organization's owner. */
export const ADMIN = "admin";

/** Whether person `?1` belongs to any allowed account, separating organization members from external contributors. */
export const ELIGIBLE = "EXISTS (SELECT 1 FROM org_memberships WHERE github_id = ?1)";

/**
 * Whether person `person`, the SQL expression for their id, `?1` unless given, holds at least `level` in repository
 * `r`: a member of the account its installation is on reads and writes, and an owner maintains. With `checkedAfter`, a
 * SQL parameter, only a membership checked after it grants.
 */
export function holds(level: Access, person = "?1", checkedAfter?: string): string {
	const role = level === Access.maintain ? ` AND m.role = '${ADMIN}'` : "";
	const fresh = checkedAfter ? ` AND m.checked_at > ${checkedAfter}` : "";
	return `(EXISTS (SELECT 1 FROM org_memberships m JOIN installations i ON i.account_id = m.account_id
		WHERE m.github_id = ${person} AND i.id = r.installation_id${role}${fresh}))`;
}
