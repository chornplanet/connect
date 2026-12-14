import { z } from "zod";
import {
  ENGLISH_GENDERS,
  THAI_GENDERS,
  THAI_TO_ENGLISH_GENDER,
  GENDER_PREFIX,
} from "../types/people";

export const peopleIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/, "people_id must be a lowercase hyphenated slug");

export const gendercideSchema = z
  .string()
  .trim()
  .regex(/^[mw]\d{4,}$/, "gendercide must be m#### or w####");

export const ageSchema = z.number().int().min(0).max(150);

export const thaiGenderSchema = z.enum(THAI_GENDERS);
export const englishGenderSchema = z.enum(ENGLISH_GENDERS);
export const roleValueSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "role must be lowercase kebab-case");
export const roleSchema = roleValueSchema.nullable();

export const thaiInfoSchema = z
  .object({
    nickname: z.string().trim().min(1).max(200),
    firstname: z.string().trim().min(1).max(200),
    gender: thaiGenderSchema,
    mean: z.string().max(1000).nullable(),
    personality: z.string().max(5000).nullable().optional(),
    motivation: z.string().max(5000).nullable().optional(),
  })
  .strict();

export const englishInfoSchema = z
  .object({
    nickname: z.string().trim().min(1).max(200),
    firstname: z.string().trim().min(1).max(200),
    gender: englishGenderSchema,
    mean: z.string().max(1000).nullable(),
    personality: z.string().max(5000).nullable().optional(),
    motivation: z.string().max(5000).nullable().optional(),
  })
  .strict();

export const personInputSchema = z
  .object({
    people_id: peopleIdSchema.optional(),
    gendercide: gendercideSchema.optional(),
    age: ageSchema.optional(),
    is_web: z.boolean(),
    is_warrior: z.boolean(),
    is_multiverse: z.boolean(),
    role: roleSchema,
    is_style: z.boolean(),
    is_drama: z.boolean(),
    th_info: thaiInfoSchema,
    en_info: englishInfoSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const expectedEnglishGender = THAI_TO_ENGLISH_GENDER[value.th_info.gender];
    if (value.en_info.gender !== expectedEnglishGender) {
      ctx.addIssue({
        code: "custom",
        path: ["en_info", "gender"],
        message: `en_info.gender must be ${expectedEnglishGender} for th_info.gender ${value.th_info.gender}`,
      });
    }
    if (value.gendercide) {
      const prefix = GENDER_PREFIX[value.th_info.gender];
      if (!value.gendercide.startsWith(prefix)) {
        ctx.addIssue({
          code: "custom",
          path: ["gendercide"],
          message: `gendercide must start with ${prefix} for this gender`,
        });
      }
    }
  });

export const patchPersonSchema = z
  .object({
    age: ageSchema.nullable().optional(),
    is_web: z.boolean().optional(),
    is_warrior: z.boolean().optional(),
    is_multiverse: z.boolean().optional(),
    role: roleSchema.optional(),
    is_style: z.boolean().optional(),
    is_drama: z.boolean().optional(),
    th_info: thaiInfoSchema.partial().optional(),
    en_info: englishInfoSchema.partial().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

export const operationIdSchema = z
  .string()
  .trim()
  .min(8)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/, "operation_id contains unsupported characters");

const syncUpsertSchema = z
  .object({
    operation_id: operationIdSchema,
    action: z.literal("upsert"),
    version: z.number().int().min(1).optional(),
    person: personInputSchema,
  })
  .strict();

const syncDeleteSchema = z
  .object({
    operation_id: operationIdSchema,
    action: z.literal("delete"),
    people_id: peopleIdSchema,
    version: z.number().int().min(1),
  })
  .strict();

export const syncChangeSchema = z.discriminatedUnion("action", [
  syncUpsertSchema,
  syncDeleteSchema,
]);

export const syncRequestSchema = z
  .object({
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.number().int().min(1).max(100).default(100),
    changes: z.array(syncChangeSchema).max(50).default([]),
  })
  .strict();

export type PersonInput = z.infer<typeof personInputSchema>;
export type PersonPatch = z.infer<typeof patchPersonSchema>;
export type SyncChange = z.infer<typeof syncChangeSchema>;
export type SyncRequest = z.infer<typeof syncRequestSchema>;
