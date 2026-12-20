ALTER TABLE drama_trailers ADD COLUMN publish_plan_date TEXT CHECK (publish_plan_date IS NULL OR (
  publish_plan_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  AND date(publish_plan_date, '+0 days') IS publish_plan_date
));

UPDATE drama_trailers SET publish_plan_date = publish_date WHERE publish_date IS NOT NULL;

CREATE INDEX idx_drama_trailers_publish_plan_date ON drama_trailers (publish_plan_date)
  WHERE deleted_at IS NULL AND publish_plan_date IS NOT NULL;

-- A correction can inherit a snapshot written before the plan date was backfilled.
DROP TRIGGER drama_trailers_audit_episode_correction;
CREATE TRIGGER drama_trailers_audit_episode_correction
AFTER UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  INSERT INTO drama_trailer_change_log
    (drama_trailer_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
  SELECT OLD.drama_trailer_id, 'update', OLD.version + 1,
    json_set(snapshot, '$.parent_id', NEW.parent_id, '$.ep', NEW.ep, '$.publish_plan_date', NEW.publish_plan_date),
    json_set(snapshot, '$.parent_id', OLD.parent_id, '$.ep', OLD.ep, '$.publish_plan_date', OLD.publish_plan_date),
    CASE WHEN OLD.ep = NEW.ep THEN json_array('parent_id') ELSE json_array('parent_id', 'ep') END,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (
    SELECT json_remove(snapshot, '$.is_youtube', '$.is_tiktok', '$.is_web') AS snapshot
    FROM drama_trailer_change_log WHERE drama_trailer_id = OLD.drama_trailer_id AND version = OLD.version
  );

  UPDATE drama_trailers SET version = OLD.version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = OLD.id;
END;
