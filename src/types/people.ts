export const THAI_GENDERS = ["ผู้หญิง", "ผู้ชาย", "ภิกษุ", "ภิกษุณี"] as const;
export type ThaiGender = (typeof THAI_GENDERS)[number];

export const ENGLISH_GENDERS = ["Female", "Male"] as const;
export type EnglishGender = (typeof ENGLISH_GENDERS)[number];

export const ROLES = [
  "warrior",
  "monastic",
  "lanna",
  "thai-everyday-heroes",
  "chorn-planet-heroes",
] as const;
export type Role = (typeof ROLES)[number];

export const THAI_TO_ENGLISH_GENDER: Record<ThaiGender, EnglishGender> = {
  "ผู้ชาย": "Male",
  "ภิกษุ": "Male",
  "ผู้หญิง": "Female",
  "ภิกษุณี": "Female",
};

export const GENDER_PREFIX: Record<ThaiGender, "m" | "w"> = {
  "ผู้ชาย": "m",
  "ภิกษุ": "m",
  "ผู้หญิง": "w",
  "ภิกษุณี": "w",
};

export interface ThaiInfo {
  nickname: string;
  firstname: string;
  gender: ThaiGender;
  mean: string | null;
  personality?: string;
  motivation?: string;
}

export interface EnglishInfo {
  nickname: string;
  firstname: string;
  gender: EnglishGender;
  mean: string | null;
  personality?: string;
  motivation?: string;
}

export interface ThaiInfoInput {
  nickname: string;
  firstname: string;
  gender: ThaiGender;
  mean: string | null;
  personality?: string | null;
  motivation?: string | null;
}

export interface EnglishInfoInput {
  nickname: string;
  firstname: string;
  gender: EnglishGender;
  mean: string | null;
  personality?: string | null;
  motivation?: string | null;
}

export type AnyInfoInput = ThaiInfoInput | EnglishInfoInput;

export interface Person {
  id: number;
  people_id: string;
  gendercide: string;
  age?: number;
  is_web: boolean;
  is_warrior: boolean;
  is_multiverse: boolean;
  role: Role | null;
  is_style: boolean;
  is_drama: boolean;
  th_info: ThaiInfo;
  en_info: EnglishInfo;
}

export type ChangeType = "create" | "update" | "delete";

export interface PersonMeta {
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  change_id?: number;
  change_type?: ChangeType;
}

export interface PersonRecord {
  person: Person;
  meta: PersonMeta;
}

export interface CursorMeta {
  since: number;
  next: number;
  latest: number;
  has_more: boolean;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  total_pages: number;
}

export type SyncAction = "upsert" | "delete";
export type SyncStatus = "applied" | "conflict" | "not_found" | "validation_error";

export interface SyncResult {
  operation_id: string;
  action: SyncAction;
  status: SyncStatus;
  people_id: string | null;
  version: number | null;
  change_id: number | null;
  error_code?: string;
  message?: string;
  replayed: boolean;
}

export interface SyncResponse {
  results: SyncResult[];
  changes: PersonRecord[];
  cursor: CursorMeta;
}

export interface PopulationRow {
  id: number;
  people_id: string;
  gendercide: string;
  age: number | null;
  is_web: number;
  is_warrior: number;
  is_multiverse: number;
  role: string | null;
  is_style: number;
  is_drama: number;
  th_info: string;
  en_info: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  change_id?: number;
  change_type?: string;
  [key: string]: unknown;
}
