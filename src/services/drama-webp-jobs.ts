const leaseDurationMs = 30 * 60 * 1000;

export type WebpJob = {
  drama_trailer_id: string;
  year: number;
  status: "queued" | "running" | "failed" | "completed";
  detail: string | null;
};

export async function queueWebpJob(db: D1Database, id: string, year: number) {
  const now = Date.now();
  await db.prepare(`INSERT INTO drama_webp_jobs (drama_trailer_id, year, status, updated_at)
    SELECT drama_trailer_id, year, 'queued', ? FROM drama_trailers
    WHERE drama_trailer_id = ? AND year = ? AND deleted_at IS NULL AND is_created_webp_open_graph = 0
    ON CONFLICT(drama_trailer_id) DO UPDATE SET year = excluded.year, status = 'queued',
      updated_at = excluded.updated_at, lease_id = NULL, lease_until = NULL, detail = NULL
    WHERE drama_webp_jobs.year <> excluded.year OR drama_webp_jobs.status IN ('failed', 'completed')`)
    .bind(now, id, year).run();
  return readWebpJob(db, id);
}

export function readWebpJob(db: D1Database, id: string) {
  return db.prepare(`SELECT job.drama_trailer_id, job.year,
    CASE WHEN trailer.is_created_webp_open_graph = 1 THEN 'completed'
      WHEN job.status = 'running' AND job.lease_until <= ? THEN 'queued'
      ELSE job.status END AS status, job.detail
    FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE job.drama_trailer_id = ? AND job.year = trailer.year AND trailer.deleted_at IS NULL`)
    .bind(Date.now(), id).first<WebpJob>();
}

export function claimWebpJob(db: D1Database) {
  const now = Date.now();
  return db.prepare(`UPDATE drama_webp_jobs SET status = 'running', updated_at = ?, lease_id = ?, lease_until = ?
    WHERE drama_trailer_id = (
      SELECT job.drama_trailer_id FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
      WHERE job.year = trailer.year AND trailer.deleted_at IS NULL AND trailer.is_created_webp_open_graph = 0
        AND (job.status = 'queued' OR (job.status = 'running' AND job.lease_until <= ?))
      ORDER BY job.updated_at, job.drama_trailer_id LIMIT 1
    ) RETURNING drama_trailer_id, year, lease_id`)
    .bind(now, crypto.randomUUID(), now + leaseDurationMs, now)
    .first<{ drama_trailer_id: string; year: number; lease_id: string }>();
}

export function getWebpLease(db: D1Database, id: string, lease: string) {
  return db.prepare(`SELECT job.year FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE job.drama_trailer_id = ? AND job.lease_id = ? AND job.status = 'running'
      AND job.lease_until > ? AND job.year = trailer.year AND trailer.deleted_at IS NULL`)
    .bind(id, lease, Date.now()).first<{ year: number }>();
}

export async function finishWebpJob(db: D1Database, id: string, lease: string, detail: string | null) {
  const now = Date.now();
  return db.prepare(`UPDATE drama_webp_jobs SET status = ?, detail = ?, updated_at = ?,
    lease_id = NULL, lease_until = NULL WHERE drama_trailer_id = ? AND lease_id = ? AND lease_until > ? RETURNING status`)
    .bind(detail === null ? "completed" : "failed", detail, now, id, lease, now)
    .first<{ status: "completed" | "failed" }>();
}
