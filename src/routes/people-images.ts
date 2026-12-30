import { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../lib/errors";
import { parseJsonBody } from "../lib/http";
import { peopleIdSchema } from "../schemas/people.schema";
import { requireHubCallback } from "../services/drama-hub";
import { getPerson, updatePerson } from "../services/people.service";
import type { AppContext } from "../types/env";

export const peopleImageCallbacks = new Hono<AppContext>();

const imageRequest = z.strictObject({
  filename: z.string().max(255).regex(/^[a-z0-9-]+(?: and [a-z0-9-]+)*(?: \([a-z0-9-]+\))*\.webp$/),
  etag: z.string().min(1).max(128).optional(),
  verify_only: z.literal(true).optional(),
}).refine((request) => !request.verify_only || request.etag, {
  path: ["etag"],
  message: "An ETag is required to verify an uploaded image.",
});

peopleImageCallbacks.post("/internal/people/images", async (c) => {
  await requireHubCallback(c);
  const { filename, etag, verify_only } = await parseJsonBody(c, imageRequest);
  const { DB, DRAMA_ASSET_BUCKET: assets } = c.env;
  if (!assets) throw new ApiError(503, "ASSETS_UNAVAILABLE", "The asset bucket is not configured.");

  const ids = [...new Set(filename.slice(0, -5).replace(/(?: \([a-z0-9-]+\))+$/, "").split(" and "))];
  if (!ids.every((id) => peopleIdSchema.safeParse(id).success)) {
    throw new ApiError(400, "INVALID_PEOPLE_IMAGE", "The filename must reference valid people IDs.");
  }
  if (etag) {
    const object = await assets.head(`people/${filename}`);
    if (!object?.size || object.etag !== etag.replace(/^"|"$/g, "") ||
        object.httpMetadata?.contentType !== "image/webp" || object.customMetadata?.deleted_at) {
      throw new ApiError(409, "ASSET_NOT_VERIFIED", "The uploaded image could not be verified.");
    }
  }
  if (verify_only) return c.body(null, 204);

  const records = await Promise.all(ids.map((id) => getPerson(DB, id, false)));
  if (!etag) return c.body(null, 204);
  const referenceImage = `https://assets.chornplanet.com/people/${encodeURIComponent(filename)}`;
  for (const { person, meta } of records) {
    await updatePerson(DB, person.people_id, {}, meta.version, { referenceImage });
  }
  return c.body(null, 204);
});
