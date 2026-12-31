import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppContext } from "./types/env";
import { requireBearer } from "./middleware/auth";
import { errorPayload, isApiError } from "./lib/errors";
import { requestId } from "./lib/http";
import { healthRoutes } from "./routes/health";
import { buildWebpRoutes } from "./routes/build-webp";
import { contentPath, contentRoutes } from "./routes/content";
import { dispatchHubJobs, dramaHubCallbacks } from "./services/drama-hub";
import { peopleRoutes } from "./routes/people";
import { peopleImageCallbacks } from "./routes/people-images";
import { songRoutes } from "./routes/songs";
import { dramaTrailerAlias, dramaTrailerPath, dramaTrailerRoutes, existingDramaTrailerPath } from "./routes/drama-trailers";
import { dramaContentAlias, dramaContentAliasRoutes, dramaContentPath, dramaContentRoutes } from "./routes/drama-contents";
import { dramaPagePath, dramaPageRoutes } from "./routes/drama-pages";
import { zonePath, zoneRoutes } from "./routes/zones";
import { mcpRoutes } from "./mcp";
export { DramaWrites } from "./services/drama-writes";
export { DramaPublication } from "./services/drama-publication";

const app = new Hono<AppContext>();

app.use("*", async (c, next) => {
  const id = crypto.randomUUID();
  c.set("requestId", id);
  c.header("X-Request-Id", id);
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  await next();
});

app.use("/v1/*", requireBearer);
app.use(`${existingDramaTrailerPath}/*`, requireBearer);

app.route("/health", healthRoutes);
app.route("/v1/build_webp", buildWebpRoutes);
app.route("/", dramaHubCallbacks);
app.route("/", peopleImageCallbacks);
app.route("/v1/people", peopleRoutes);
app.route("/v1/songs", songRoutes);
app.route(contentPath, contentRoutes);
app.route(dramaTrailerPath, dramaTrailerRoutes);
app.route(dramaTrailerAlias, dramaTrailerRoutes);
app.route(existingDramaTrailerPath, dramaTrailerRoutes);
app.route(dramaContentPath, dramaContentRoutes);
app.route(dramaContentAlias, dramaContentAliasRoutes);
app.route(dramaPagePath, dramaPageRoutes);
app.route(zonePath, zoneRoutes);
app.route("/", mcpRoutes);

app.notFound((c) =>
  c.json(errorPayload("NOT_FOUND", "Route not found.", requestId(c)), 404, {
    "Cache-Control": "no-store",
  }),
);

app.onError((error, c) => {
  if (isApiError(error)) {
    return c.json(
      errorPayload(error.code, error.message, requestId(c), error.details),
      error.status as ContentfulStatusCode,
      { "Cache-Control": "no-store" },
    );
  }

  if (error instanceof HTTPException) {
    return c.json(
      errorPayload(
        error.status === 404 ? "NOT_FOUND" : "REQUEST_ERROR",
        error.status === 404 ? "Route not found." : "Request failed.",
        requestId(c),
      ),
      error.status,
      { "Cache-Control": "no-store" },
    );
  }

  console.error("Unhandled API error.", {
    request_id: requestId(c),
    name: error.name,
    message: error.message,
  });
  return c.json(
    errorPayload("INTERNAL_ERROR", "The request could not be completed.", requestId(c)),
    500,
    { "Cache-Control": "no-store" },
  );
});

export default Object.assign(app, {
  scheduled(_controller: ScheduledController, env: AppContext["Bindings"], ctx: ExecutionContext) {
    ctx.waitUntil(dispatchHubJobs(env));
  },
});
