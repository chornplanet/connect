ALTER TABLE drama_trailers ADD COLUMN is_asset_image INTEGER NOT NULL DEFAULT 0
  CHECK (is_asset_image IN (0, 1));

ALTER TABLE drama_trailers ADD COLUMN is_asset_video INTEGER NOT NULL DEFAULT 0
  CHECK (is_asset_video IN (0, 1));
