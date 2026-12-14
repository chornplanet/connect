import { Hono } from "hono";
import type { AppContext } from "../types/env";
import {
  parseJsonBody,
  parseParams,
  parseQuery,
  readExpectedVersion,
  setRecordHeaders,
} from "../lib/http";
import {
  changesQuerySchema,
  getPersonQuerySchema,
  listQuerySchema,
  peopleIdParamSchema,
  searchQuerySchema,
} from "../schemas/query.schema";
import {
  patchPersonSchema,
  personInputSchema,
  syncRequestSchema,
} from "../schemas/people.schema";
import {
  createPerson,
  deletePerson,
  exportPeopleJson,
  getChanges,
  getPerson,
  getStatistics,
  listPeople,
  searchPeople,
  updatePerson,
} from "../services/people.service";
import { processSync } from "../services/sync.service";

export const peopleRoutes = new Hono<AppContext>();

peopleRoutes.get("/", async (c) => {
  const query = parseQuery(c, listQuerySchema);
  const result = await listPeople(c.env.DB, query);
  return c.json(result);
});

peopleRoutes.get("/search", async (c) => {
  const query = parseQuery(c, searchQuerySchema);
  const result = await searchPeople(c.env.DB, query);
  return c.json({
    ...result,
    query: { q: query.q, lang: query.lang },
  });
});

peopleRoutes.get("/statistics", async (c) => {
  const statistics = await getStatistics(c.env.DB);
  return c.json({ data: statistics });
});

peopleRoutes.get("/export", async (c) => {
  const json = await exportPeopleJson(c.env.DB);
  return c.body(json, 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": 'attachment; filename="population.json"',
    "Cache-Control": "no-store",
  });
});

peopleRoutes.get("/changes", async (c) => {
  const query = parseQuery(c, changesQuerySchema);
  const result = await getChanges(c.env.DB, query.cursor, query.limit);
  return c.json(result);
});

peopleRoutes.post("/sync", async (c) => {
  const body = await parseJsonBody(c, syncRequestSchema);
  const result = await processSync(c.env.DB, body);
  c.header("Cache-Control", "no-store");
  return c.json(result);
});

peopleRoutes.post("/", async (c) => {
  const input = await parseJsonBody(c, personInputSchema);
  const outcome = await createPerson(c.env.DB, input);
  setRecordHeaders(c, outcome.record.meta.version);
  c.header("Location", `/v1/people/${encodeURIComponent(outcome.record.person.people_id)}`);
  return c.json({ data: outcome.record }, 201);
});

peopleRoutes.get("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const query = parseQuery(c, getPersonQuerySchema);
  const record = await getPerson(c.env.DB, people_id, query.include_deleted === true);
  setRecordHeaders(c, record.meta.version);
  return c.json({ data: record });
});

peopleRoutes.patch("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const expectedVersion = readExpectedVersion(c);
  const patch = await parseJsonBody(c, patchPersonSchema);
  const outcome = await updatePerson(c.env.DB, people_id, patch, expectedVersion);
  setRecordHeaders(c, outcome.record.meta.version);
  return c.json({ data: outcome.record });
});

peopleRoutes.delete("/:people_id", async (c) => {
  const { people_id } = parseParams(c, peopleIdParamSchema);
  const expectedVersion = readExpectedVersion(c);
  const outcome = await deletePerson(c.env.DB, people_id, expectedVersion);
  setRecordHeaders(c, outcome.record.meta.version);
  return c.json({ data: outcome.record });
});
