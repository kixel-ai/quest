-- The CLI stopped sampling shell calls, so the Shell CPU and Shell exits views read only history, and
-- ui_shell_cpu fails on ClickHouse 26.8 (AMBIGUOUS_COLUMN_NAME). sessions.shell_groups stays for the wire's `shell` field.
DROP VIEW IF EXISTS ui_shell_cpu;
DROP VIEW IF EXISTS ui_shell_exits;
DROP VIEW IF EXISTS v_shell_cpu;
DROP VIEW IF EXISTS v_shell_groups;
