import peopleSeed from "./fixtures/people.seed.json";

export const songArtist = peopleSeed[0];

export function songPayload(songId: string, overrides = {}) {
  return {
    song_id: songId,
    people_id: songArtist.people_id,
    song_name: "ยังไหว...ไปต่อ",
    language: "th",
    genre: ["Thai Pop", "Thai Pop", "Inspirational Pop"],
    versions: ["Warm Pop", "Warm Pop", "Modern Pop"],
    format: "short-hook",
    duration_seconds: 60,
    theme: null,
    mood: ["Warm", "Hopeful", "Warm"],
    rhythm: { tempo: "Moderate", bpm: 96, time_signature: "4/4", accents: [1, 3] },
    lyrics: " [Verse]\nทดสอบการบันทึกเนื้อเพลง\n\n[Chorus]\nUnicode café 🎵\n",
    ...overrides,
  };
}
