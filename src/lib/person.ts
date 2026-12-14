import { englishInfoSchema, thaiInfoSchema } from "../schemas/people.schema";
import {
  ROLES,
  type AnyInfoInput,
  type ChangeType,
  type EnglishInfo,
  type Person,
  type PersonMeta,
  type PersonRecord,
  type PopulationRow,
  type Role,
  type ThaiInfo,
} from "../types/people";

type AnyInfo = ThaiInfo | EnglishInfo;

export function normalizeInfo<T extends AnyInfoInput>(
  info: T,
): T extends { gender: "ผู้หญิง" | "ผู้ชาย" | "ภิกษุ" | "ภิกษุณี" }
  ? ThaiInfo
  : T extends { gender: "Female" | "Male" }
    ? EnglishInfo
    : AnyInfo {
  const base = {
    nickname: info.nickname,
    firstname: info.firstname,
    gender: info.gender,
    mean: info.mean,
  };
  return {
    ...base,
    ...(typeof info.personality === "string" ? { personality: info.personality } : {}),
    ...(typeof info.motivation === "string" ? { motivation: info.motivation } : {}),
  } as T extends { gender: "ผู้หญิง" | "ผู้ชาย" | "ภิกษุ" | "ภิกษุณี" }
    ? ThaiInfo
    : T extends { gender: "Female" | "Male" }
      ? EnglishInfo
      : AnyInfo;
}

function parseStoredInfo(value: unknown, locale: "th" | "en"): AnyInfo {
  if (typeof value !== "string") {
    throw new Error(`Stored ${locale}_info is not JSON text.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error(`Stored ${locale}_info contains invalid JSON.`);
  }
  const schema = locale === "th" ? thaiInfoSchema : englishInfoSchema;
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Stored ${locale}_info does not match the people schema.`);
  }
  return normalizeInfo(result.data as AnyInfoInput);
}

function parseRole(value: unknown): Role | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && (ROLES as readonly string[]).includes(value)) {
    return value as Role;
  }
  throw new Error("Stored role is not supported.");
}

function parseChangeType(value: unknown): ChangeType | undefined {
  if (value === "create" || value === "update" || value === "delete") return value;
  return undefined;
}

export function serializeInfo(info: AnyInfoInput): string {
  const normalized = normalizeInfo(info);
  const ordered: Record<string, string | null> = {
    nickname: normalized.nickname,
    firstname: normalized.firstname,
    gender: normalized.gender,
    mean: normalized.mean,
  };
  if (typeof normalized.personality === "string") ordered.personality = normalized.personality;
  if (typeof normalized.motivation === "string") ordered.motivation = normalized.motivation;
  return JSON.stringify(ordered);
}

export function rowToPerson(row: PopulationRow): Person {
  const age = row.age === null || row.age === undefined ? undefined : Number(row.age);
  return {
    id: Number(row.id),
    people_id: String(row.people_id),
    gendercide: String(row.gendercide),
    ...(age === undefined ? {} : { age }),
    is_web: Boolean(row.is_web),
    is_warrior: Boolean(row.is_warrior),
    is_multiverse: Boolean(row.is_multiverse),
    role: parseRole(row.role),
    is_style: Boolean(row.is_style),
    is_drama: Boolean(row.is_drama),
    th_info: parseStoredInfo(row.th_info, "th") as ThaiInfo,
    en_info: parseStoredInfo(row.en_info, "en") as EnglishInfo,
  };
}

export function rowToRecord(row: PopulationRow): PersonRecord {
  const meta: PersonMeta = {
    version: Number(row.version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
  };
  const changeId = row.change_id === undefined ? undefined : Number(row.change_id);
  const changeType = parseChangeType(row.change_type);
  if (changeId !== undefined) meta.change_id = changeId;
  if (changeType !== undefined) meta.change_type = changeType;
  return { person: rowToPerson(row), meta };
}

export function toPersonObject(person: Person): Person {
  const thInfo = normalizeInfo(person.th_info);
  const enInfo = normalizeInfo(person.en_info);
  return {
    id: person.id,
    people_id: person.people_id,
    gendercide: person.gendercide,
    ...(person.age === undefined ? {} : { age: person.age }),
    is_web: person.is_web,
    is_warrior: person.is_warrior,
    is_multiverse: person.is_multiverse,
    role: person.role,
    is_style: person.is_style,
    is_drama: person.is_drama,
    th_info: thInfo,
    en_info: enInfo,
  };
}

export function personSnapshot(person: Person): string {
  return JSON.stringify(toPersonObject(person));
}

export function computeChangedFields(current: Person, next: Person): string[] {
  const fields: Array<keyof Person> = [
    "age",
    "is_web",
    "is_warrior",
    "is_multiverse",
    "role",
    "is_style",
    "is_drama",
    "th_info",
    "en_info",
  ];
  return fields.filter((field) => JSON.stringify(current[field]) !== JSON.stringify(next[field]));
}

export type InfoPatch = {
  nickname?: string;
  firstname?: string;
  gender?: ThaiInfo["gender"] | EnglishInfo["gender"];
  mean?: string | null;
  personality?: string | null;
  motivation?: string | null;
};

export function mergeInfo<T extends AnyInfo>(current: T, patch: InfoPatch): T {
  const merged = { ...current } as Record<string, unknown>;
  if (patch.nickname !== undefined) merged.nickname = patch.nickname;
  if (patch.firstname !== undefined) merged.firstname = patch.firstname;
  if (patch.gender !== undefined) merged.gender = patch.gender;
  if (patch.mean !== undefined) merged.mean = patch.mean;
  if (patch.personality === null) delete merged.personality;
  else if (patch.personality !== undefined) merged.personality = patch.personality;
  if (patch.motivation === null) delete merged.motivation;
  else if (patch.motivation !== undefined) merged.motivation = patch.motivation;
  return merged as T;
}
