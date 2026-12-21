const leaseDurationMs = 30 * 60 * 1000;

export type WebpJob = {
  drama_trailer_id: string;
  year: number;
  status: "queued" | "running" | "failed" | "completed";
  detail: string | null;
  hub_phase?: HubPhase;
};

export async function queueWebpJob(db: D1Database, id: string, year: number) {
  const now = Date.now();
  await db.prepare(`INSERT INTO drama_webp_jobs (drama_trailer_id, year, status, updated_at)
    SELECT drama_trailer_id, year, 'queued', ? FROM drama_trailers
    WHERE drama_trailer_id = ? AND year = ? AND deleted_at IS NULL
      AND (is_asset_image = 0 OR is_asset_video = 0)
    ON CONFLICT(drama_trailer_id) DO UPDATE SET year = excluded.year, status = 'queued',
      updated_at = excluded.updated_at, lease_id = NULL, lease_until = NULL, detail = NULL
    WHERE drama_webp_jobs.hub_phase IS NULL AND
      (drama_webp_jobs.year <> excluded.year OR drama_webp_jobs.status IN ('failed', 'completed'))`)
    .bind(now, id, year).run();
  return readWebpJob(db, id);
}

export async function readWebpJob(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT job.drama_trailer_id, job.year,
    CASE WHEN job.hub_phase IS NULL AND job.status = 'running' AND job.lease_until <= ? THEN 'queued'
      ELSE job.status END AS status, job.detail, job.hub_phase
    FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE job.drama_trailer_id = ? AND job.year = trailer.year AND trailer.deleted_at IS NULL`)
    .bind(Date.now(), id).first<WebpJob>();
  if (row && !row.hub_phase) delete row.hub_phase;
  return row;
}

export function claimWebpJob(db: D1Database) {
  const now = Date.now();
  return db.prepare(`UPDATE drama_webp_jobs SET status = 'running', updated_at = ?, lease_id = ?, lease_until = ?
    WHERE drama_trailer_id = (
      SELECT job.drama_trailer_id FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
       WHERE job.year = trailer.year AND trailer.deleted_at IS NULL AND job.hub_phase IS NULL
         AND (trailer.is_asset_image = 0 OR trailer.is_asset_video = 0)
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

export async function recordManualWebpResult(db: D1Database, id: string, year: number, detail: string | null) {
  await db.prepare(`INSERT INTO drama_webp_jobs (drama_trailer_id, year, status, updated_at, detail)
    SELECT drama_trailer_id, year, ?, ?, ? FROM drama_trailers
    WHERE drama_trailer_id = ? AND year = ? AND deleted_at IS NULL
    ON CONFLICT(drama_trailer_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at,
      detail = excluded.detail, lease_id = NULL, lease_until = NULL
    WHERE drama_webp_jobs.year = excluded.year AND drama_webp_jobs.hub_phase IS NULL
      AND drama_webp_jobs.status <> 'running'`)
    .bind(detail ? "failed" : "completed", Date.now(), detail, id, year).run();
}

export type HubPhase = "build" | "cleanup" | "standalone_cleanup";

export type HubJob = {
  drama_trailer_id: string;
  year: number;
  hub_job_id: string;
  hub_phase: HubPhase;
  hub_dispatch_at: number;
};

export async function queueHubJob(db: D1Database, id: string, year: number, phase: HubPhase, force = false) {
  const now = Date.now();
  const eligibility = phase === "build" ? "" : "AND is_asset_image = 1 AND is_asset_video = 1";
  await db.prepare(`INSERT INTO drama_webp_jobs
      (drama_trailer_id, year, status, updated_at, hub_phase, hub_job_id, hub_dispatch_at)
    SELECT drama_trailer_id, year, 'running', ?, ?, ?, ? FROM drama_trailers
     WHERE drama_trailer_id = ? AND year = ? AND deleted_at IS NULL ${eligibility}
    ON CONFLICT(drama_trailer_id) DO UPDATE SET year = excluded.year, status = 'running',
      updated_at = excluded.updated_at, hub_phase = CASE
         WHEN excluded.hub_phase <> 'build' AND drama_webp_jobs.year = excluded.year AND drama_webp_jobs.hub_phase = 'cleanup'
          AND drama_webp_jobs.status = 'failed'
          THEN 'cleanup' ELSE excluded.hub_phase END,
      hub_job_id = excluded.hub_job_id, hub_dispatch_at = excluded.hub_dispatch_at,
      detail = NULL, lease_id = NULL, lease_until = NULL
    WHERE drama_webp_jobs.year <> excluded.year
      OR drama_webp_jobs.hub_phase IS NULL
       OR (drama_webp_jobs.status <> 'running' AND (
         drama_webp_jobs.status <> 'completed'
         OR drama_webp_jobs.hub_phase <> 'standalone_cleanup'
         OR excluded.hub_phase <> 'standalone_cleanup'
         OR ?
       ))`)
    .bind(now, phase, crypto.randomUUID(), now, id, year, Number(force)).run();
  return readWebpJob(db, id);
}

export function activeHubJob(db: D1Database, id: string, jobId: string, phase: HubPhase) {
  return db.prepare(`SELECT job.drama_trailer_id, job.year, hub_job_id, hub_phase, hub_dispatch_at
    FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE job.drama_trailer_id = ? AND hub_job_id = ? AND hub_phase = ? AND job.status = 'running'
      AND job.year = trailer.year AND trailer.deleted_at IS NULL`)
    .bind(id, jobId, phase).first<HubJob>();
}

export async function advanceHubJob(db: D1Database, job: HubJob, detail: string | null) {
  const now = Date.now();
  const continueCleanup = job.hub_phase === "build" && detail === null;
  await db.prepare(`UPDATE drama_webp_jobs SET status = ?, detail = ?, updated_at = ?,
    hub_phase = ?, hub_dispatch_at = ?
    WHERE drama_trailer_id = ? AND hub_job_id = ? AND hub_phase = ? AND status = 'running'`)
    .bind(continueCleanup ? "running" : detail ? "failed" : "completed", detail, now,
      continueCleanup ? "cleanup" : job.hub_phase, continueCleanup ? now : null,
      job.drama_trailer_id, job.hub_job_id, job.hub_phase).run();
}

export async function dueHubJobs(db: D1Database) {
  const { results } = await db.prepare(`SELECT job.drama_trailer_id, job.year, hub_job_id, hub_phase, hub_dispatch_at
    FROM drama_webp_jobs job JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE hub_phase IS NOT NULL AND job.status = 'running' AND hub_dispatch_at <= ?
      AND job.year = trailer.year AND trailer.deleted_at IS NULL
    ORDER BY hub_dispatch_at, job.drama_trailer_id LIMIT 8`).bind(Date.now()).all<HubJob>();
  return results;
}

export async function reserveHubDispatch(db: D1Database, job: HubJob) {
  const result = await db.prepare(`UPDATE drama_webp_jobs SET hub_dispatch_at = ?
    WHERE drama_trailer_id = ? AND hub_job_id = ? AND hub_phase = ? AND hub_dispatch_at = ? AND status = 'running'`)
    .bind(Date.now() + 60_000, job.drama_trailer_id, job.hub_job_id, job.hub_phase, job.hub_dispatch_at).run();
  return result.meta.changes === 1;
}

export async function recordHubDispatch(db: D1Database, job: HubJob, detail: string | null) {
  await db.prepare(`UPDATE drama_webp_jobs SET detail = ?
    WHERE drama_trailer_id = ? AND hub_job_id = ? AND hub_phase = ? AND status = 'running'`)
    .bind(detail, job.drama_trailer_id, job.hub_job_id, job.hub_phase).run();
}

export async function retryHubCleanup(db: D1Database, trailer?: string) {
  const sql = `SELECT job.drama_trailer_id, job.year,
      trailer.is_base_png, trailer.is_asset_image, trailer.is_asset_video, trailer.is_published FROM drama_webp_jobs job
    JOIN drama_trailers trailer USING (drama_trailer_id)
    WHERE hub_phase = 'cleanup' AND job.status = 'failed' AND trailer.is_asset_image = 1 AND trailer.is_asset_video = 1
      AND job.year = trailer.year AND trailer.deleted_at IS NULL`;
  const query = trailer ? db.prepare(`${sql} AND job.drama_trailer_id = ?`).bind(trailer) : db.prepare(sql);
  return (await query.all<{ drama_trailer_id: string; year: number; is_base_png: number;
    is_asset_image: number; is_asset_video: number; is_published: number }>()).results;
}
