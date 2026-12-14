-- Apply after the R2 Worker cutover. Never discard unverified legacy data.
CREATE TABLE drama_contents_cutover_guard (
  remaining_rows INTEGER NOT NULL CHECK (remaining_rows = 0)
);
INSERT INTO drama_contents_cutover_guard
SELECT (SELECT COUNT(*) FROM drama_contents) + (SELECT COUNT(*) FROM drama_content_change_log);
DROP TABLE drama_content_change_log;
DROP TABLE drama_contents;
DROP TABLE drama_contents_cutover_guard;
