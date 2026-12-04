-- The read-only user `/api/query` connects as. Its settings are CONST, so no query can lift them; `final` applies
-- FINAL to every table it reads, so even a raw-table query sees one row per key. The server sets the user's password
-- after migrating; until then the hash matches no password. Each is replaced whole, so a rerun leaves exactly this.
CREATE SETTINGS PROFILE OR REPLACE quest_reader SETTINGS
	readonly = 1 CONST,
	max_execution_time = 10 CONST,
	max_memory_usage = 1000000000 CONST,
	max_result_rows = 100000 CONST,
	max_result_bytes = 67108864 CONST,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST;
CREATE ROLE OR REPLACE quest_reader;
GRANT SELECT ON quest.* TO quest_reader;
CREATE USER OR REPLACE quest_ro
	IDENTIFIED WITH sha256_hash BY '0000000000000000000000000000000000000000000000000000000000000000'
	DEFAULT DATABASE quest
	SETTINGS PROFILE quest_reader;
GRANT quest_reader TO quest_ro;
ALTER USER quest_ro DEFAULT ROLE quest_reader;
