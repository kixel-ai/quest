// The environment variables naming the visibility server and its tokens, apart from the code that reads them, so a
// command's help can name them without loading it.

/** The variable naming the visibility server's origin, which ingest posts share. */
export const SERVER_URL = "QUEST_INGEST_URL";
/** The variable holding the read-only query token. */
export const QUERY_TOKEN = "QUEST_QUERY_TOKEN";
/** The variable naming the visibility server, which ingest posts and `quest query` share. */
export const INGEST_URL = SERVER_URL;
/** The variable holding this host's static ingest bearer token. */
export const INGEST_TOKEN = "QUEST_INGEST_TOKEN";
