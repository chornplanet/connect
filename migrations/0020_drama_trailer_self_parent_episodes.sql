DROP TRIGGER drama_trailers_immutable_episode;
DROP TRIGGER drama_trailers_parent_active_insert;
DROP INDEX idx_drama_trailers_parent_ep;

-- Roots become self-parented and keep episode 1.
UPDATE drama_trailers
SET parent_id = drama_trailer_id
WHERE parent_id IS NULL;

-- Number each parent's children sequentially after that parent's new episode.
WITH RECURSIVE ordered AS (
  SELECT
    id,
    drama_trailer_id,
    parent_id,
    ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY ep, id) AS position
  FROM drama_trailers
  WHERE parent_id <> drama_trailer_id
),
renumbered(id, drama_trailer_id, ep) AS (
  SELECT id, drama_trailer_id, 1
  FROM drama_trailers
  WHERE parent_id = drama_trailer_id
  UNION ALL
  SELECT child.id, child.drama_trailer_id, parent.ep + child.position
  FROM ordered AS child
  JOIN renumbered AS parent ON child.parent_id = parent.drama_trailer_id
)
UPDATE drama_trailers
SET ep = (SELECT renumbered.ep FROM renumbered WHERE renumbered.id = drama_trailers.id)
WHERE id IN (SELECT id FROM renumbered);

CREATE TRIGGER drama_trailers_parent_active_insert
BEFORE INSERT ON drama_trailers
WHEN NEW.parent_id IS NULL OR (
  NEW.parent_id <> NEW.drama_trailer_id
  AND NOT EXISTS (
    SELECT 1 FROM drama_trailers
    WHERE drama_trailer_id = NEW.parent_id AND deleted_at IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_PARENT_INACTIVE');
END;

CREATE TRIGGER drama_trailers_immutable_episode
BEFORE UPDATE OF parent_id, ep ON drama_trailers
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.ep IS NOT OLD.ep
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_EPISODE_IMMUTABLE');
END;

CREATE UNIQUE INDEX idx_drama_trailers_parent_ep
  ON drama_trailers (parent_id, ep)
  WHERE parent_id IS NOT NULL;
