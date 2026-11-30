-- Automatic classes: a low PR lands on its own when its review record names a class its base's risk file lists under
-- `## Automatic`, and every path it changed fits that class's scope.

-- The default branch's risk file as last indexed, as { sha, classes, problems }: its blob, its `## Automatic` classes
-- as `quest/core` reads them ({ name, scope, rule }), and what keeps it from being read; sha null where it has none.
-- Each repository's object fills it on its next read. `classes`, the older `## Merges on its own` list, is left as the
-- Worker one deploy back wrote it, so a rollback reads it as before; a later PR drops it.
ALTER TABLE repositories ADD COLUMN risk TEXT;

-- The `## Automatic` class its review record named, which the factory page counts a tapped PR toward; null for none.
-- Rows already here gain it on a rebuild (`just rebuild`), which derives it from the closed PR's body in the raw store;
-- rows seeded from before the raw store have no body there, and keep it null.
ALTER TABLE closed_pulls ADD COLUMN recorded_class TEXT;
