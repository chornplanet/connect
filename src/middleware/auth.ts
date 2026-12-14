import { createMiddleware } from "hono/factory";
import type { AppContext } from "../types/env";
import { errorPayload } from "../lib/errors";
import { requestId } from "../lib/http";

function timingSafeEqual(left: string, right: string): boolean {
  const maxLength = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < maxLength; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

export const requireBearer = createMiddleware<AppContext>(async (c, next) => {
  const header = c.req.header("authorization");
  const match = header === undefined ? null : /^Bearer\s+(.+)$/i.exec(header.trim());

  if (!match) {
    return c.json(
      errorPayload("UNAUTHORIZED", "A valid Bearer token is required.", requestId(c)),
      401,
      { "WWW-Authenticate": 'Bearer realm="chornplanet-people"' },
    );
  }

  const expected = c.env.API_TOKEN;
  if (!expected) {
    console.error("API_TOKEN is not configured.");
    return c.json(
      errorPayload("AUTH_NOT_CONFIGURED", "Authentication is not configured.", requestId(c)),
      500,
    );
  }

  if (!timingSafeEqual(match[1].trim(), expected)) {
    return c.json(
      errorPayload("UNAUTHORIZED", "A valid Bearer token is required.", requestId(c)),
      401,
      { "WWW-Authenticate": 'Bearer realm="chornplanet-people"' },
    );
  }

  await next();
});
