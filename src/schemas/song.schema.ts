import { z } from "zod";
import { peopleIdSchema } from "./people.schema";
import { limitSchema, pageSchema } from "./query.schema";

export const songIdSchema = z.string().trim().min(3).max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "song_id must be lowercase kebab-case")
  .refine((value) => !["search", "statistics", "check-duplicate"].includes(value), {
    message: "song_id is reserved",
  });

const label = z.string().trim().min(1).max(100);
const songName = z.string().trim().min(1).max(300);
const categories = z.array(label).max(50);
const language = z.string().trim().toLowerCase().max(100).refine((value) => {
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}, { message: "language must be a valid language tag" });
const duration = z.number().int().positive();
const rhythm = z.object({
  tempo: label.optional(),
  bpm: z.number().positive().optional(),
  time_signature: label.optional(),
}).catchall(z.json());

const songFields = z.strictObject({
  people_id: peopleIdSchema,
  song_name: songName,
  language,
  genre: categories,
  versions: categories,
  format: label,
  duration_seconds: duration,
  theme: z.string().max(2000).nullable(),
  mood: categories,
  rhythm,
  lyrics: z.string().max(50000).refine((value) => value.trim().length > 0, {
    message: "lyrics must not be blank",
  }),
});

export const songInputSchema = songFields.extend({ song_id: songIdSchema });
export const patchSongSchema = songFields.partial().refine((value) => Object.keys(value).length > 0, {
  message: "At least one field is required",
});
export const duplicateSongSchema = songInputSchema.pick({
  people_id: true,
  song_name: true,
  song_id: true,
}).extend({ exclude_song_id: songIdSchema.optional() });
export const songParamSchema = z.object({ song_id: songIdSchema });

export const songListSchema = z.strictObject({
  page: pageSchema,
  limit: limitSchema,
  people_id: peopleIdSchema.optional(),
  language: language.optional(),
  genre: label.optional(),
  versions: label.optional(),
  format: label.optional(),
  mood: label.optional(),
  min_duration: z.coerce.number().pipe(duration).optional(),
  max_duration: z.coerce.number().pipe(duration).optional(),
  status: z.enum(["active", "deleted", "all"]).default("active"),
  sort: z.enum(["id", "song_id", "song_name", "duration_seconds", "created_at", "updated_at"]).default("id"),
  order: z.enum(["asc", "desc"]).default("asc"),
}).refine(({ min_duration, max_duration }) =>
  min_duration === undefined || max_duration === undefined || min_duration <= max_duration,
{ path: ["max_duration"], message: "max_duration must be at least min_duration" });

export const songSearchSchema = z.strictObject({
  page: pageSchema,
  limit: limitSchema,
  q: z.string().trim().min(1).max(100),
  status: z.enum(["active", "deleted", "all"]).default("active"),
});

export type Song = z.infer<typeof songInputSchema>;
export type SongPatch = z.infer<typeof patchSongSchema>;
export type SongDuplicate = z.infer<typeof duplicateSongSchema>;
export type SongList = z.infer<typeof songListSchema>;
export type SongSearch = z.infer<typeof songSearchSchema>;
