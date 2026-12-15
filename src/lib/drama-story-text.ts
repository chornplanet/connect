import { publicationTags, type DramaContent } from "../schemas/drama-content.schema";

export function formatMusicTemplate(titleTh: string, titleEn: string, songTitle: string, artist: string) {
  return `🎬 ${titleTh}\n${titleEn}\n\n🎵 ${songTitle} — ${artist}`;
}

export function formatDramaStoryText(content: DramaContent) {
  const story = content.long_story.replace(/\r\n?/g, "\n").trimEnd();
  const tags = publicationTags(content).website.join(" ");
  return `title:\n${content.title}\n\nstory:\n\n${story}\n\n${content.music_template}\n\ntags:\n${tags}\n`;
}
