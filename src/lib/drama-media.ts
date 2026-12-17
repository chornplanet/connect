import { z } from "zod";
import { MAX_BODY_BYTES } from "./http";

const variantSchema = z.strictObject({
  src: z.string(), alt: z.string(), width: z.number().int().positive(), height: z.number().int().positive(),
  quality: z.number().int().min(1).max(100), is_generated: z.literal(true).optional(),
});
const imageSchema = z.strictObject({
  src: z.string(), alt: z.string(), category: z.literal("default"),
  is_remove: z.literal(true).optional(),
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

export const imageVariantNames = ["mobile", "thumbnail", "desktop", "open_graph"] as const;
export type DramaImageManifest = z.infer<typeof dramaImageManifest>;

export function* dramaImageEntries(manifest: DramaImageManifest) {
  for (const group of ["square", "desktop", "verticals"] as const) {
    for (const [index, image] of manifest.image[group].entries()) {
      const variants = imageVariantNames.flatMap<{ name: typeof imageVariantNames[number]; variant: z.infer<typeof variantSchema> }>(
        (name) => {
          if (name === "open_graph") return "open_graph" in image ? [{ name, variant: image.open_graph }] : [];
          return [{ name, variant: image[name] }];
        },
      );
      yield { group, index, image, variants };
    }
  }
}

export function dramaAssetKey(src: string, directory: string) {
  const prefix = `/assets/${directory}/`;
  const suffix = src.slice(prefix.length);
  const validSuffix = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;
  return src.startsWith(prefix) && validSuffix.test(suffix) ? src.slice("/assets/".length) : null;
}

export async function readDramaImageManifest(object: R2ObjectBody, id: string) {
  if (object.size > MAX_BODY_BYTES || object.customMetadata?.deleted_at) {
    await object.body.cancel();
    return null;
  }
  const text = await object.text();
  let raw: unknown;
  try {
    // Read legacy manifests during cutover; canonical writers never emit this field.
    raw = JSON.parse(text, (key, value) => key === "regenerate" && value === false ? undefined : value);
  } catch {
    return null;
  }
  const manifest = dramaImageManifest.safeParse(raw);
  return manifest.success && manifest.data.drama_trailer_id === id ? { manifest: manifest.data, text } : null;
}

export function preserveGeneratedVariants(next: DramaImageManifest, previous?: DramaImageManifest) {
  const verified = new Map<string, string>();
  const removed = new Set<string>();
  if (previous) {
    for (const { image, variants } of dramaImageEntries(previous)) {
      if (image.is_remove) removed.add(image.src);
      for (const { variant } of variants) {
        if (variant.is_generated) verified.set(variant.src, image.src);
      }
    }
  }
  let complete = true;
  for (const { image, variants } of dramaImageEntries(next)) {
    if (removed.has(image.src)) image.is_remove = true;
    for (const { variant } of variants) {
      if (verified.get(variant.src) === image.src) variant.is_generated = true;
      else complete = false;
    }
  }
  return complete;
}

export function buildDramaMedia(id: string, directory: string) {
  const root = `/assets/${directory}`;
  const name = id[0].toUpperCase() + id.slice(1);
  function image(folder: string, file: string, alt: string) {
    const base = `${root}/${folder}`;
    const variant = (size: string, width: number, height: number, quality: number, extension = "webp") => ({
      src: `${base}/${size}/${file}.${extension}`, alt, width, height, quality,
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
