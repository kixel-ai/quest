-- Applied migrations never change, so this drops 0002's `decisions.disputes`, which no sender posts and no reader selects:
-- dispute rulings are read from the review posts instead.
ALTER TABLE decisions DROP COLUMN IF EXISTS disputes;
