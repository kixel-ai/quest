-- Cards stopped reading the author's write access from `vouched`, so the column has no reader or writer left.
ALTER TABLE pulls DROP COLUMN vouched;
