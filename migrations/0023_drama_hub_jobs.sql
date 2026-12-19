ALTER TABLE drama_webp_jobs ADD COLUMN hub_phase TEXT
  CHECK (hub_phase IN ('build', 'cleanup', 'standalone_cleanup'));
ALTER TABLE drama_webp_jobs ADD COLUMN hub_job_id TEXT;
ALTER TABLE drama_webp_jobs ADD COLUMN hub_dispatch_at INTEGER;

CREATE INDEX idx_drama_hub_jobs_dispatch ON drama_webp_jobs (hub_dispatch_at)
  WHERE hub_phase IS NOT NULL AND status = 'running';
