import { z } from "zod";

const variantSchema = z.strictObject({
  src: z.string(), alt: z.string(), width: z.number().int().positive(), height: z.number().int().positive(),
  quality: z.number().int().min(1).max(100), regenerate: z.literal(false),
});
const imageSchema = z.strictObject({
  src: z.string(), alt: z.string(), category: z.literal("default"),
  mobile: variantSchema, thumbnail: variantSchema, desktop: variantSchema,
});
export const dramaImageManifest = z.strictObject({
  drama_trailer_id: z.string(),
  image: z.strictObject({
    square: z.array(imageSchema.extend({ ratio: z.literal("1:1"), is_display: z.literal(true) })).length(1),
    desktop: z.array(imageSchema.extend({
      ratio: z.literal("16:9"), is_display: z.literal(true), open_graph: variantSchema,
    })).length(1),
    verticals: z.array(imageSchema.extend({ ratio: z.literal("9:16") })).length(10),
  }),
});
export const dramaVideoManifest = z.strictObject({
  drama_trailer_id: z.string(), highlight: z.literal(true), watchSlug: z.string(),
  vdo: z.strictObject({
    short: z.array(z.strictObject({ src: z.string(), ratio: z.literal("9:16"), category: z.literal("intro") })).length(1),
  }),
});

export function buildDramaMedia(id: string, directory: string) {
  const root = `/assets/${directory}`;
  const name = id[0].toUpperCase() + id.slice(1);
  function image(folder: string, file: string, alt: string) {
    const base = `${root}/${folder}`;
    const variant = (size: string, width: number, height: number, quality: number, extension = "webp") => ({
      src: `${base}/${size}/${file}.${extension}`, alt, width, height, quality, regenerate: false as const,
    });
    return { src: `${base}/${file}.png`, alt, variant };
  }

  const { variant: square, ...squareBase } = image("square", "s.default", `${name} square image`);
  const { variant: desktop, ...desktopBase } = image("desktop", "d.default", `${name}-4 desktop image`);
  return {
    image: dramaImageManifest.parse({
      drama_trailer_id: id,
      image: {
        square: [{
          ...squareBase, ratio: "1:1", category: "default", is_display: true,
          mobile: square("mobile", 960, 960, 78),
          thumbnail: square("thumbnail", 640, 640, 72),
          desktop: square("desktop", 1080, 1080, 82),
        }],
        desktop: [{
          ...desktopBase, ratio: "16:9", category: "default", is_display: true,
          mobile: desktop("mobile", 960, 540, 78),
          thumbnail: desktop("thumbnail", 640, 360, 72),
          desktop: desktop("desktop", 1920, 1080, 82),
          open_graph: desktop("open_graph", 1200, 630, 82, "png"),
        }],
        verticals: Array.from({ length: 10 }, (_, index) => {
          const number = index + 1;
          const { variant, ...base } = image("verticals", `v.${number}`, `${name}-${number} vertical image`);
          return {
            ...base, ratio: "9:16", category: "default",
            mobile: variant("mobile", 960, 1707, 78),
            thumbnail: variant("thumbnail", 640, 1138, 72),
            desktop: variant("desktop", 1080, 1920, 82),
          };
        }),
      },
    }),
    video: dramaVideoManifest.parse({
      drama_trailer_id: id, highlight: true, watchSlug: `/drama/${id}/intro`,
      vdo: { short: [{ src: `${root}/video/short.intro.mp4`, ratio: "9:16", category: "intro" }] },
    }),
  };
}
