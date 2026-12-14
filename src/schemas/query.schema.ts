import { z } from "zod";
import { ROLES } from "../types/people";
import { peopleIdSchema } from "./people.schema";

export const booleanQuerySchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true")
  .optional();

const pageSchema = z.coerce.number().int().min(1).default(1);
const limitSchema = z.coerce.number().int().min(1).max(100).default(20);

export const listQuerySchema = z
  .object({
    page: pageSchema,
    limit: limitSchema,
    project: z.string().trim().toLowerCase().min(1).max(100).optional(),
    role: z.enum(ROLES).optional(),
    gender: z
      .enum(["male", "female", "Male", "Female"])
      .transform((value) => value.toLowerCase())
      .pipe(z.enum(["male", "female"]))
      .optional(),
    include_deleted: booleanQuerySchema,
    is_web: booleanQuerySchema,
    is_warrior: booleanQuerySchema,
    is_multiverse: booleanQuerySchema,
    is_style: booleanQuerySchema,
    is_drama: booleanQuerySchema,
    sort: z.enum(["id", "people_id", "updated_at", "created_at", "nickname"]).default("id"),
    order: z.enum(["asc", "desc"]).default("asc"),
  })
  .strict();

export const searchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(100),
    lang: z.enum(["th", "en", "all"]).default("all"),
    page: pageSchema,
    limit: limitSchema,
    include_deleted: booleanQuerySchema,
  })
  .strict();

export const changesQuerySchema = z
  .object({
    cursor: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(100),
  })
  .strict();

export const getPersonQuerySchema = z
  .object({
    include_deleted: booleanQuerySchema,
  })
  .strict();

export const peopleIdParamSchema = z.object({
  people_id: peopleIdSchema,
});

export type ListQuery = z.infer<typeof listQuerySchema>;
export type SearchQuery = z.infer<typeof searchQuerySchema>;
export type ChangesQuery = z.infer<typeof changesQuerySchema>;
