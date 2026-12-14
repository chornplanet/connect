ALTER TABLE drama_trailers ADD COLUMN lead_character_role TEXT CHECK (
  lead_character_role IS NULL OR (
    json_valid(lead_character_role)
    AND json_type(lead_character_role) = 'object'
    AND COALESCE(json_type(lead_character_role, '$.th'), '') = 'text'
    AND COALESCE(json_type(lead_character_role, '$.en'), '') = 'text'
    AND length(trim(json_extract(lead_character_role, '$.th'),
      char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) BETWEEN 1 AND 200
    AND length(trim(json_extract(lead_character_role, '$.en'),
      char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) BETWEEN 1 AND 200
    AND json_remove(lead_character_role, '$.th', '$.en') = '{}'
  )
);

-- Enrichment does not edit historical references. Restore the original trigger
-- in this same migration so normal edits and restores still verify eligibility.
DROP TRIGGER drama_trailers_active_references_update;

WITH roles(drama_trailer_id, people_id, th, en) AS (
  VALUES
    ('after-the-rain', 'phak-phakathon', 'เจ้าของร้านอาหาร', 'Restaurant Owner'),
    ('every-step-still-matters', 'guy-kanthon', 'อดีตเกษตรกร', 'Former Farmer'),
    ('for-the-one-who-waits', 'aun-arunwadee', 'แม่ค้าขายอาหาร', 'Food Vendor'),
    ('the-day-no-one-sees-us', 'natee-thanawat', 'ผู้สำเร็จการศึกษาใหม่ที่กำลังหางาน', 'Recent Graduate Seeking Work')
)
UPDATE drama_trailers AS trailer
SET lead_character_role = json_object('th', roles.th, 'en', roles.en)
FROM roles JOIN drama_trailer_people AS cp
  ON cp.drama_trailer_id = roles.drama_trailer_id AND cp.people_id = roles.people_id AND cp.position = 1
WHERE trailer.drama_trailer_id = roles.drama_trailer_id AND trailer.lead_character_role IS NULL;

CREATE TRIGGER drama_trailers_active_references_update
BEFORE UPDATE ON drama_trailers
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_SONG_INACTIVE')
  WHERE json_extract(NEW.soundtrack, '$.song_id') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM songs WHERE song_id = json_extract(NEW.soundtrack, '$.song_id') AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DRAMA_CAST_INELIGIBLE')
  WHERE EXISTS (
    SELECT 1 FROM drama_trailer_people AS cp
    JOIN population AS p ON p.people_id = cp.people_id
    WHERE cp.drama_trailer_id = OLD.drama_trailer_id AND (p.deleted_at IS NOT NULL OR p.is_drama <> 1)
  );
END;

CREATE TRIGGER drama_trailers_lead_character_role_insert
BEFORE INSERT ON drama_trailers
WHEN NEW.lead_character_role IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_LEAD_ROLE_REQUIRED');
END;

CREATE TRIGGER drama_trailers_lead_character_role_update
BEFORE UPDATE OF lead_character_role ON drama_trailers
WHEN NEW.lead_character_role IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DRAMA_LEAD_ROLE_REQUIRED');
END;

-- Fail and roll back if any row was not covered by the reviewed mapping.
UPDATE drama_trailers SET lead_character_role = NULL WHERE lead_character_role IS NULL;
