-- The overview reconciliation populates this from the successfully saved R2
-- document. The database alone cannot establish publication.
ALTER TABLE drama_trailers ADD COLUMN is_published INTEGER NOT NULL DEFAULT 0
  CHECK (is_published IN (0, 1));

-- The old completion path inferred this from R2. Re-establish it on Hub.
UPDATE drama_trailers SET is_base_png = 0 WHERE is_base_png = 1;

-- Fill any remaining legacy-only date before the new API accepts plan edits.
UPDATE drama_trailers SET publish_plan_date = publish_date
WHERE publish_plan_date IS NULL AND publish_date IS NOT NULL;
