import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL(".", import.meta.url));
const jsonDirectory = join(directory, "json");
const registryPath = join(jsonDirectory, "population.json");
const multiversePath = join(jsonDirectory, "multiverse.people.th.json");
const dataDirectory = join(directory, "../../data");
const contentLocales = ["en", "th"] as const;

type PersonInfo = { nickname: string; firstname: string; gender: string; mean: string | null };

const MultiverseRole = {
  Warrior: "warrior",
  Monastic: "monastic",
  Lanna: "lanna",
  ThaiEverydayHeroes: "thai-everyday-heroes",
  ChornPlanetHeroes: "chorn-planet-heroes",
} as const;

type MultiverseRole = (typeof MultiverseRole)[keyof typeof MultiverseRole];

const storyRoles = new Map<string, MultiverseRole>([
  ["female-swordmaster-series", MultiverseRole.Warrior],
  ["นักรบแห่งขุนเขาสายน้ำ", MultiverseRole.Warrior],
  ["monastic-life-stories", MultiverseRole.Monastic],
  ["women-monastic-life-stories", MultiverseRole.Monastic],
  ["lanna-young-men-stories", MultiverseRole.Lanna],
  ["lanna-women-stories", MultiverseRole.Lanna],
  ["thai-everyday-heroes", MultiverseRole.ThaiEverydayHeroes],
  ["chorn-planet-heroes", MultiverseRole.ChornPlanetHeroes],
]);

type Person = {
  id: number;
  people_id: string;
  gendercide: string;
  age?: number;
  is_web: boolean;
  is_warrior: boolean;
  is_multiverse: boolean;
  role: MultiverseRole | null;
  is_style: boolean;
  is_drama: boolean;
  th_info: PersonInfo;
  en_info: PersonInfo;
};

type StoredPerson = Omit<Person, "gendercide" | "is_warrior" | "is_drama"> & {
  gendercide?: string;
  is_warrior?: boolean;
  is_drama?: boolean;
};

type Character = {
  number: number;
  people_id: string;
  story: string;
  character_id?: string;
  is_web?: boolean;
};

function readArray<T>(path: string): T[] {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert(Array.isArray(value), `${path} must contain a JSON array`);
  return value as T[];
}

function readContentSlugs(path: string, label: string): Set<string> {
  const slugs = new Set<string>();
  for (const record of readArray<{ slug?: unknown }>(path)) {
    assert(typeof record?.slug === "string" && record.slug.trim(), `Invalid ${label} slug in ${path}`);
    assert(!slugs.has(record.slug), `Duplicate ${label} slug: ${record.slug}`);
    slugs.add(record.slug);
  }
  return slugs;
}

function readDramaPeople(path: string): Set<string> {
  const peopleIds = new Set<string>();
  const slugs = new Set<string>();
  for (const record of readArray<{ slug?: unknown; people_id?: unknown }>(path)) {
    assert(typeof record?.slug === "string" && record.slug.trim(), `Invalid Drama slug in ${path}`);
    assert(!slugs.has(record.slug), `Duplicate Drama slug ${record.slug} in ${path}`);
    slugs.add(record.slug);
    assert(Array.isArray(record.people_id) && record.people_id.length, `Invalid Drama cast: ${record.slug}`);
    for (const peopleId of record.people_id) {
      assert(typeof peopleId === "string" && peopleId.trim(), `Invalid Drama people_id: ${record.slug}`);
      peopleIds.add(peopleId);
    }
  }
  return peopleIds;
}

function peopleId({ nickname, firstname }: Pick<PersonInfo, "nickname" | "firstname">): string {
  assert(nickname.trim() && firstname.trim(), "Both English names are required");
  const id = [nickname, firstname].map((part) => part.trim().toLowerCase().replace(/\s+/g, "-")).join("-");
  assert(/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(id), `Invalid people_id: ${id}`);
  return id;
}

function genderFields(gender: string) {
  if (gender === "ผู้ชาย" || gender === "ภิกษุ") return { prefix: "m", en: "Male" };
  if (gender === "ผู้หญิง" || gender === "ภิกษุณี") return { prefix: "w", en: "Female" };
  throw new Error(`Unsupported gender: ${gender}`);
}

function readMultiverse() {
  const rows = readArray<Character>(multiversePath);
  assert(rows.length, "Multiverse dataset is empty");
  const characters = new Map<string, { character: Character; role: MultiverseRole }>();
  for (const character of rows) {
    const { number, people_id, story } = character;
    assert(people_id && !characters.has(people_id), `Missing or repeated Multiverse people_id on row ${number}`);
    assert(!("image" in character || "video" in character || "vdo" in character),
      `Media belongs in the dedicated datasets: ${people_id}`);
    const role = storyRoles.get(story);
    assert(role, `No Multiverse role configured for story: ${story}`);
    characters.set(people_id, { character, role });
  }
  return characters;
}

function readMembership() {
  const styles = new Set<string>();
  const warriors = new Set<string>();
  const drama = new Set<string>();
  for (const locale of contentLocales) {
    const stylePath = join(dataDirectory, `styles/begin/content/style.content.${locale}.json`);
    const warriorPath = join(dataDirectory, `multiverse/begin/content/warrior.content.${locale}.json`);
    const dramaPath = join(dataDirectory, `drama/begin/content/drama.content.${locale}.json`);
    for (const id of readContentSlugs(stylePath, "Style")) styles.add(id);
    for (const id of readContentSlugs(warriorPath, "Warrior")) warriors.add(id);
    for (const id of readDramaPeople(dramaPath)) drama.add(id);
  }

  return { styles, warriors, drama, characters: readMultiverse() };
}

type Membership = ReturnType<typeof readMembership>;

function getContentFlags(id: string, { styles, warriors, drama, characters }: Membership) {
  const isStyle = styles.has(id);
  const isWarrior = warriors.has(id);
  const isDrama = drama.has(id);
  return {
    is_web: isStyle || isWarrior || isDrama,
    is_warrior: isWarrior,
    is_multiverse: characters.has(id),
    role: characters.get(id)?.role ?? null,
    is_style: isStyle,
    is_drama: isDrama,
  };
}

function checkRegistry(
  people: Person[],
  membership: Membership,
) {
  assert(people.length, "Registry is empty");
  const peopleIds = new Set<string>();
  const rowIds = new Set<number>();
  const codes = new Set<string>();
  for (const person of people) {
    const gender = genderFields(person.th_info.gender);
    assert(Number.isInteger(person.id) && person.id > 0 && !rowIds.has(person.id), `Invalid or duplicate id: ${person.id}`);
    assert(new RegExp(`^${gender.prefix}\\d{4,}$`).test(person.gendercide) && !codes.has(person.gendercide),
      `Invalid or duplicate gendercide: ${person.gendercide}`);
    assert(person.people_id === peopleId(person.en_info) && !peopleIds.has(person.people_id),
      `Invalid or duplicate people_id: ${person.people_id}`);
    const entry = membership.characters.get(person.people_id);
    for (const [key, value] of Object.entries(getContentFlags(person.people_id, membership))) {
      assert(person[key as keyof ReturnType<typeof getContentFlags>] === value,
        `Missing or stale ${key} for ${person.people_id}. Run --apply to sync it.`);
    }
    if (entry?.role === MultiverseRole.Warrior) {
      assert(person.gendercide === entry.character.character_id,
        `Warrior gendercide disagrees: ${person.people_id}`);
    }
    const fields = Object.keys(person);
    const expectedFields = [
      "id", "people_id", "gendercide", ...(person.age === undefined ? [] : ["age"]),
      "is_web", "is_warrior", "is_multiverse", "role", "is_style", "is_drama", "th_info", "en_info",
    ];
    assert(JSON.stringify(fields) === JSON.stringify(expectedFields),
      `Misordered fields for ${person.people_id}. Run --apply to sync them.`);
    assert(person.th_info.nickname.trim() && person.th_info.firstname.trim() && typeof person.th_info.mean === "string",
      `Invalid Thai info: ${person.people_id}`);
    assert(person.en_info.gender === gender.en && (person.en_info.mean === null || typeof person.en_info.mean === "string"),
      `Invalid English info: ${person.people_id}`);
    peopleIds.add(person.people_id);
    rowIds.add(person.id);
    codes.add(person.gendercide);
  }
  for (const [label, referencedIds] of [
    ["Multiverse", membership.characters.keys()],
    ["Style", membership.styles],
    ["Warrior", membership.warriors],
    ["Drama", membership.drama],
  ] as const) {
    for (const id of referencedIds) assert(peopleIds.has(id), `Unresolved ${label} people_id: ${id}`);
  }
  console.log(`${people.length} people, ${membership.characters.size} linked Multiverse characters`);
}

function syncPeople() {
  const staged = mkdtempSync(join(jsonDirectory, ".people-stage-"));
  const temporary = join(staged, "population.json");
  try {
    const current = readFileSync(registryPath, "utf8");
    const registry = readArray<StoredPerson>(registryPath);
    const membership = readMembership();
    const nextCode = new Map<string, number>();
    for (const person of registry) {
      const match = /^([mw])(\d{4,})$/.exec(person.gendercide ?? "");
      if (match) nextCode.set(match[1], Math.max(nextCode.get(match[1]) ?? 0, Number(match[2])));
    }

    const people = registry.map((person): Person => {
      const { id, people_id, th_info, en_info, age } = person;
      let gendercide = person.gendercide;
      if (!gendercide) {
        const { prefix } = genderFields(th_info.gender);
        const next = (nextCode.get(prefix) ?? 0) + 1;
        nextCode.set(prefix, next);
        gendercide = `${prefix}${String(next).padStart(4, "0")}`;
        console.log(`Assigned ${gendercide} to ${people_id}.`);
      }
      return {
        id,
        people_id,
        gendercide,
        ...(age === undefined ? {} : { age }),
        ...getContentFlags(people_id, membership),
        th_info,
        en_info,
      };
    });
    checkRegistry(people, membership);

    const output = `${JSON.stringify(people, null, 2)}\n`;
    if (output === current) return;
    writeFileSync(temporary, output);
    renameSync(temporary, registryPath);
    console.log("Updated content flags in json/population.json.");
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
    rmdirSync(staged);
  }
}

const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && ["--check", "--apply"].includes(args[0])),
  "Usage: node .system/connect/head_people.ts [--check|--apply]");
if (args[0] === "--apply") {
  const lock = join(jsonDirectory, ".people-lock");
  mkdirSync(lock);
  try {
    syncPeople();
  } finally {
    rmdirSync(lock);
  }
} else {
  checkRegistry(readArray<Person>(registryPath), readMembership());
}
