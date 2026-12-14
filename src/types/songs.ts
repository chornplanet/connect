import type { Song } from "../schemas/song.schema";

export interface SongMeta {
  id: number;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface SongRecord {
  song: Song;
  meta: SongMeta;
}

export interface SongRow extends Omit<Song, "genre" | "versions" | "mood" | "rhythm">, SongMeta {
  genre: string;
  versions: string;
  mood: string;
  rhythm: string;
}

export type SongOperation = "create" | "update" | "delete" | "restore";
