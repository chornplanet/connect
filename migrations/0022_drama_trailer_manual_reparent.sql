DROP TRIGGER drama_trailers_immutable_episode;

-- REST and MCP still treat parent_id and ep as create-only. A direct D1 correction
-- may move an active leaf without renumbering any existing children or siblings.
CREATE TRIGGER drama_trailers_validate_episode_correction
BEFORE UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PARENT_INACTIVE') WHERE NEW.parent_id IS NULL OR (
    NEW.parent_id <> OLD.drama_trailer_id AND NOT EXISTS (
      SELECT 1 FROM drama_trailers WHERE drama_trailer_id = NEW.parent_id AND deleted_at IS NULL
    )
  );
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_IMMUTABLE') WHERE NEW.parent_id = OLD.parent_id;
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_CORRECTION_REQUIRES_ACTIVE_LEAF')
  WHERE OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM drama_trailers WHERE parent_id = OLD.drama_trailer_id AND id <> OLD.id
  );
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_NOT_NEXT')
  WHERE typeof(NEW.ep) <> 'integer' OR NEW.ep <> CASE
    WHEN NEW.parent_id = OLD.drama_trailer_id THEN 1
    ELSE (SELECT MAX(ep) + 1 FROM drama_trailers
      WHERE parent_id = NEW.parent_id OR drama_trailer_id = NEW.parent_id)
  END;
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_CORRECTION_REQUIRES_AUDIT')
  WHERE NEW.version <> OLD.version OR NOT EXISTS (
    SELECT 1 FROM drama_trailer_change_log WHERE drama_trailer_id = OLD.drama_trailer_id AND version = OLD.version
  );
END;

CREATE TRIGGER drama_trailers_audit_episode_correction
AFTER UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  INSERT INTO drama_trailer_change_log
    (drama_trailer_id, operation, version, snapshot, previous_snapshot, changed_fields, created_at)
  SELECT OLD.drama_trailer_id, 'update', OLD.version + 1,
    json_set(snapshot, '$.parent_id', NEW.parent_id, '$.ep', NEW.ep),
    json_set(snapshot, '$.parent_id', OLD.parent_id, '$.ep', OLD.ep),
    CASE WHEN OLD.ep = NEW.ep THEN json_array('parent_id') ELSE json_array('parent_id', 'ep') END,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM drama_trailer_change_log WHERE drama_trailer_id = OLD.drama_trailer_id AND version = OLD.version;

  UPDATE drama_trailers SET version = OLD.version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = OLD.id;
END;
