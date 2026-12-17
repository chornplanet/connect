ALTER TABLE drama_trailers ADD COLUMN is_base_png INTEGER NOT NULL DEFAULT 0
  CHECK (is_base_png IN (0, 1));

ALTER TABLE drama_trailers ADD COLUMN is_created_webp_open_graph INTEGER NOT NULL DEFAULT 0
  CHECK (is_created_webp_open_graph IN (0, 1));

-- Numeric IDs can differ in other databases. Seed only the reviewed identities.
UPDATE drama_trailers
SET is_base_png = 1, is_created_webp_open_graph = (id <= 4)
WHERE (id, drama_trailer_id) IN (
  (1, 'after-the-rain'),
  (2, 'every-step-still-matters'),
  (3, 'for-the-one-who-waits'),
  (4, 'the-day-no-one-sees-us'),
  (5, 'the-missing-sky'),
  (6, 'classroom-behind-the-screen')
);
