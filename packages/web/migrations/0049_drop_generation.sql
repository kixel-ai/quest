-- Drops `repositories.generation`, which 0043 left because the Worker one deploy back still read it; no Worker reads or sends it now.
ALTER TABLE repositories DROP COLUMN generation;
