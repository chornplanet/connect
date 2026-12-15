import { expect, it } from "vitest";
import { buildDramaMedia } from "../src/lib/drama-media";

it("generates the square, desktop, ten verticals, and intro manifest from a trailer directory", () => {
  const id = "the-day-no-one-sees-us";
  const directory = `drama/life-story-2569/${id}`;
  const root = `/assets/${directory}`;
  const name = "The-day-no-one-sees-us";
  const { image, video } = buildDramaMedia(id, directory);

  function item(folder: string, file: string, alt: string, ratio: string, heights: number[], desktopWidth: number) {
    const variant = (kind: string, width: number, height: number, quality: number, extension = "webp") => ({
      src: `${root}/${folder}/${kind}/${file}.${extension}`, alt, width, height, quality, regenerate: false,
    });
    return {
      src: `${root}/${folder}/${file}.png`, alt, ratio, category: "default",
      ...(folder !== "verticals" && { is_display: true }),
      mobile: variant("mobile", 960, heights[0], 78),
      thumbnail: variant("thumbnail", 640, heights[1], 72),
      desktop: variant("desktop", desktopWidth, heights[2], 82),
      ...(folder === "desktop" && { open_graph: variant("open_graph", 1200, 630, 82, "png") }),
    };
  }

  expect(image).toEqual({
    drama_trailer_id: id,
    image: {
      square: [item("square", "s.default", `${name} square image`, "1:1", [960, 640, 1080], 1080)],
      desktop: [item("desktop", "d.default", `${name}-4 desktop image`, "16:9", [540, 360, 1080], 1920)],
      verticals: Array.from({ length: 10 }, (_, i) =>
        item("verticals", `v.${i + 1}`, `${name}-${i + 1} vertical image`, "9:16", [1707, 1138, 1920], 1080)),
    },
  });
  expect(video).toEqual({
    drama_trailer_id: id, highlight: true, watchSlug: `/drama/${id}/intro`,
    vdo: { short: [{ src: `${root}/video/short.intro.mp4`, ratio: "9:16", category: "intro" }] },
  });
});
