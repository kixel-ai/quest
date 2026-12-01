-- Drops `repositories.generation`, which no Worker reads or sends since a deploy shipped the one that stopped (see 0043).
ALTER TABLE repositories DROP COLUMN generation;
