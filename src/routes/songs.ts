import { Hono } from "hono";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import { getPersonQuerySchema } from "../schemas/query.schema";
import {
  duplicateSongSchema,
  patchSongSchema,
  songInputSchema,
  songListSchema,
  songParamSchema,
  songSearchSchema,
} from "../schemas/song.schema";
import { changeSong, checkDuplicateSong, createSong, getSong, getSongStatistics, listSongs, searchSongs } from "../services/song.service";
import type { AppContext } from "../types/env";

export const songRoutes = new Hono<AppContext>();

songRoutes.get("/", async (c) => c.json(await listSongs(c.env.DB, parseQuery(c, songListSchema))));
songRoutes.get("/search", async (c) => c.json(await searchSongs(c.env.DB, parseQuery(c, songSearchSchema))));
songRoutes.get("/statistics", async (c) => c.json({ data: await getSongStatistics(c.env.DB) }));
songRoutes.get("/check-duplicate", async (c) => c.json({
  data: await checkDuplicateSong(c.env.DB, parseQuery(c, duplicateSongSchema)),
}));

songRoutes.post("/", async (c) => {
  const data = await createSong(c.env.DB, await parseJsonBody(c, songInputSchema));
  setRecordHeaders(c, data.meta.version);
  c.header("Location", `/v1/songs/${encodeURIComponent(data.song.song_id)}`);
  return c.json({ data }, 201);
});

songRoutes.get("/:song_id", async (c) => {
  const { song_id } = parseParams(c, songParamSchema);
  const { include_deleted } = parseQuery(c, getPersonQuerySchema);
  const data = await getSong(c.env.DB, song_id, include_deleted);
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

songRoutes.patch("/:song_id", async (c) => {
  const { song_id } = parseParams(c, songParamSchema);
  const version = readExpectedVersion(c);
  const patch = await parseJsonBody(c, patchSongSchema);
  const data = await changeSong(c.env.DB, song_id, version, { operation: "update", patch });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

songRoutes.delete("/:song_id", async (c) => {
  const { song_id } = parseParams(c, songParamSchema);
  const data = await changeSong(c.env.DB, song_id, readExpectedVersion(c), { operation: "delete" });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});

songRoutes.post("/:song_id/restore", async (c) => {
  const { song_id } = parseParams(c, songParamSchema);
  const data = await changeSong(c.env.DB, song_id, readExpectedVersion(c), { operation: "restore" });
  setRecordHeaders(c, data.meta.version);
  return c.json({ data });
});
