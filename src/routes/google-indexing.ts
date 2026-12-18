import { Hono } from "hono";
import { parseJsonBody, parseParams, parseQuery } from "../lib/http";
import { requireBearer } from "../middleware/auth";
import {
  indexingBatchSchema, indexingDateSchema, indexingIdSchema, indexingQuerySchema, indexingRecordSchema,
} from "../schemas/google-indexing.schema";
import {
  createIndexingRecord, deleteIndexingRecord, getIndexingRecord, listIndexingRecords,
  replaceIndexingRecord, upsertIndexingSnapshot,
} from "../services/google-indexing.service";
import type { AppContext } from "../types/env";

export const googleIndexingPath = "/google-indexing/v1";
export const googleIndexingRoutes = new Hono<AppContext>();
googleIndexingRoutes.use("*", requireBearer);

googleIndexingRoutes.get("/records", async (c) =>
  c.json(await listIndexingRecords(c.env.DB, parseQuery(c, indexingQuerySchema))),
);

googleIndexingRoutes.post("/records", async (c) => {
  const data = await createIndexingRecord(c.env.DB, await parseJsonBody(c, indexingRecordSchema));
  c.header("Location", `${googleIndexingPath}/records/${data.id}`);
  return c.json({ data }, 201);
});

googleIndexingRoutes.get("/records/:id", async (c) => {
  const { id } = parseParams(c, indexingIdSchema);
  return c.json({ data: await getIndexingRecord(c.env.DB, id) });
});

googleIndexingRoutes.put("/records/:id", async (c) => {
  const { id } = parseParams(c, indexingIdSchema);
  const row = await parseJsonBody(c, indexingRecordSchema);
  return c.json({ data: await replaceIndexingRecord(c.env.DB, id, row) });
});

googleIndexingRoutes.delete("/records/:id", async (c) => {
  const { id } = parseParams(c, indexingIdSchema);
  await deleteIndexingRecord(c.env.DB, id);
  return c.body(null, 204);
});

googleIndexingRoutes.put("/snapshots/:date", async (c) => {
  const { date } = parseParams(c, indexingDateSchema);
  const { rows } = await parseJsonBody(c, indexingBatchSchema);
  return c.json({ data: await upsertIndexingSnapshot(c.env.DB, date, rows) });
});
