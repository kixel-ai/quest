// The filters every report area shares.

/** The window is bound separately from the query text, as are all report filters. */
export const DAYS = "{days:UInt16}";
export const WINDOW = `days = ${DAYS}`;
/** Daily count charts list every day of the window, so a quiet day reads as zero rather than a gap. */
export const FILL = `ORDER BY day WITH FILL FROM toDate(now64(3) - toIntervalDay(${DAYS}), 'UTC') TO toDate(now64(3), 'UTC') + 1`;
export const REPO = "({repo:String} = '' OR repository = {repo:String})";
export const HOST = "({host:String} = '' OR host = {host:String})";
/**
 * Sources keyed by repository ID take the label {@link shown} gives a row: a plain name selects the resolved rows posted
 * under it, `<name> (id 0)` the unresolved rows posted under that name, and `<name> (id N)` ID N whatever its rows' names.
 */
export const REPO_ID = `({repo:String} = '' OR if(repository_id = 0, {repo:String} = concat(repository, ' (id 0)'),
	{repo:String} = repository OR endsWith({repo:String}, concat(' (id ', toString(repository_id), ')'))))`;

/** The label of an ID-keyed row: its repository's, or an unresolved row's name marked `(id 0)`, which {@link REPO_ID}
 * reads. Apply it outside the filtered read, so the label never shadows the `repository` column the filter compares. */
export function shown(label = "repository") {
	return `if(repository_id = 0, concat(${label}, ' (id 0)'), ${label})`;
}

/** Chart SQL sorted by its time column, with one series per label. */
export const byTime = (sql: string, order: string) => `SELECT * FROM (${sql}) ORDER BY ${order}`;

/** One panel's text and SQL. */
export interface Query {
	title: string;
	description?: string;
	sql: string;
}
