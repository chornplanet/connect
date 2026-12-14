import { exports } from "cloudflare:workers";

export const API_TOKEN = "test-token";

export function api(
  path: string,
  init: RequestInit = {},
  token: string | null = API_TOKEN,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return exports.default.fetch(`https://api.test${path}`, { ...init, headers });
}

export function jsonBody(value: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}

export interface PersonPayload {
  people_id?: string;
  gendercide?: string;
  age?: number;
  is_web: boolean;
  is_warrior: boolean;
  is_multiverse: boolean;
  role: string | null;
  is_style: boolean;
  is_drama: boolean;
  th_info: {
    nickname: string;
    firstname: string;
    gender: string;
    mean: string | null;
    personality?: string;
    motivation?: string;
  };
  en_info: {
    nickname: string;
    firstname: string;
    gender: string;
    mean: string | null;
    personality?: string;
    motivation?: string;
  };
}

export function personPayload(
  suffix: string,
  overrides: Partial<PersonPayload> = {},
): PersonPayload {
  const id = suffix.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    is_web: false,
    is_warrior: false,
    is_multiverse: false,
    role: null,
    is_style: false,
    is_drama: false,
    th_info: {
      nickname: `ทดสอบ${suffix}`,
      firstname: `นามสกุล${suffix}`,
      gender: "ผู้หญิง",
      mean: `ความหมาย ${suffix}`,
    },
    en_info: {
      nickname: `Test${suffix}`,
      firstname: `Family${suffix}`,
      gender: "Female",
      mean: `Meaning ${suffix}`,
    },
    ...overrides,
  };
}

export async function createPerson(
  suffix: string,
  overrides: Partial<PersonPayload> = {},
): Promise<{ response: Response; body: ApiPersonResponse }> {
  const response = await api("/v1/people", jsonBody(personPayload(suffix, overrides)));
  const body = (await response.json()) as ApiPersonResponse;
  return { response, body };
}

export interface ApiMeta {
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  change_id?: number;
  change_type?: string;
}

export interface ApiPerson {
  id: number;
  people_id: string;
  gendercide: string;
  age?: number;
  is_web: boolean;
  is_warrior: boolean;
  is_multiverse: boolean;
  role: string | null;
  is_style: boolean;
  is_drama: boolean;
  th_info: Record<string, unknown>;
  en_info: Record<string, unknown>;
}

export interface ApiPersonResponse {
  data: {
    person: ApiPerson;
    meta: ApiMeta;
  };
  error?: {
    code: string;
    message: string;
    details?: unknown;
    request_id: string;
  };
}
