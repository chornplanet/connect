CREATE TABLE drama_webp_jobs (
  drama_trailer_id TEXT PRIMARY KEY REFERENCES drama_trailers(drama_trailer_id),
  year INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'failed', 'completed')),
  updated_at INTEGER NOT NULL,
  lease_id TEXT,
  lease_until INTEGER,
  detail TEXT
);

CREATE INDEX idx_drama_webp_jobs_claim ON drama_webp_jobs (status, updated_at);
