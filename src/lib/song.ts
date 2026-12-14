import type { Song } from "../schemas/song.schema";
import type { SongRecord, SongRow } from "../types/songs";
import { normalizeNameKey } from "./name-key";

export function songNameKey(name: string): string {
  return normalizeNameKey(name, "");
}

export function rowToSongRecord(row: SongRow): SongRecord {
  const { id, version, created_at, updated_at, deleted_at } = row;
  return {
    song: {
      song_id: row.song_id,
      people_id: row.people_id,
      song_name: row.song_name,
      language: row.language,
      genre: JSON.parse(row.genre),
      versions: JSON.parse(row.versions),
      format: row.format,
      duration_seconds: row.duration_seconds,
      theme: row.theme,
      mood: JSON.parse(row.mood),
      rhythm: JSON.parse(row.rhythm),
      lyrics: row.lyrics,
    },
    meta: { id, version, created_at, updated_at, deleted_at },
  };
}

export function songValues(song: Song) {
  return [
    song.people_id, song.song_name, songNameKey(song.song_name), song.language,
    JSON.stringify(song.genre), JSON.stringify(song.versions), song.format,
    song.duration_seconds, song.theme, JSON.stringify(song.mood),
    JSON.stringify(song.rhythm), song.lyrics,
  ];
}
