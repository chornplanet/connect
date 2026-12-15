type StoryText = {
  titleTh: string;
  titleEn: string;
  longStory: string;
  songTitle: string;
  artist: string;
  tags: readonly string[];
};

export function formatDramaStoryText({ titleTh, titleEn, longStory, songTitle, artist, tags }: StoryText) {
  const singleLine = (value: string) => value.trim().replace(/[ \t]*[\r\n]+[ \t]*/g, " ");
  if (!titleTh.trim() || !titleEn.trim()) throw new Error("Drama Trailer is missing a title.");
  let body = longStory.replace(/\r\n?/g, "\n")
    .replace(/^\uFEFF?title:\n[^\n]+\n[ \t]*\nstory:\n(?:[ \t]*\n)?/u, "")
    .trimEnd();

  // Recognize publication markers only at the end, where an old footer can
  // include stale titles, soundtrack credits or hashtags.
  const trailingTags = /\n[ \t\n]*tags:\n#[^\s#]+(?:[ \t]+#[^\s#]+)*$/u;
  const trailingSong = /(?:^|\n)🎵 [^\n]+ [—–-] [^\n]+$/u;
  const trailingTitles = /(?:^|\n)🎬 [^\n]+(?:\n(?!🎬|🎵|tags:)[^\n]+)?$/u;
  const withoutTags = body.replace(trailingTags, "").trimEnd();
  const withoutSong = withoutTags.replace(trailingSong, "").trimEnd();
  const withoutTitles = withoutSong.replace(trailingTitles, "").trimEnd();
  if (withoutSong !== withoutTags || withoutTitles !== withoutSong) body = withoutTitles;
  if (!body.trim()) throw new Error("Thai long_story has no narrative after removing publication formatting.");

  const thaiTitle = singleLine(titleTh);
  return [
    "title:", thaiTitle, "", "story:", "", body, "",
    `🎬 ${thaiTitle}`, singleLine(titleEn), "",
    `🎵 ${singleLine(songTitle)} — ${singleLine(artist)}`, "",
    "tags:", tags.join(" "), "",
  ].join("\n");
}
