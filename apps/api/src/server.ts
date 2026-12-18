import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDeps } from "./deps.js";
import { createRedis } from "./store/redis.js";

/** Provider calls slower than this log at warn. */
const PROVIDER_SLOW_MS = 5000;

const config = loadConfig();
const redis = createRedis(config.REDIS_URL);
const deps = createDeps(config, redis, undefined, {
  log: (err, msg) => app.log.error({ err }, msg),
  warn: (data, msg) => app.log.warn(data, msg),
  providers: {
    // How long each provider HTTP attempt took. Slow or failed calls log at warn.
    onCall: (call) => {
      const ok = call.outcome === "response" && call.status !== undefined && call.status < 400;
      const slow = call.ms > PROVIDER_SLOW_MS;
      app.log[ok && !slow ? "info" : "warn"](call, "provider call");
    },
  },
});
const app = await buildApp(deps, {
  logger: true,
  trustProxy: config.NODE_ENV === "production",
});

const SHUTDOWN_GRACE_MS = 10_000;
const shutdown = async () => {
  // Event streams are ended by a preClose hook; the timeout covers anything else left open.
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS))]);
  // Let background prefetches finish writing to the cache, but don't hang on them.
  // Unfinished session runs are picked up again by recover() on the next start.
  await Promise.race([
    Promise.all([deps.search.idle(), deps.runner.idle()]),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
  redis.disconnect();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: config.PORT, host: "0.0.0.0" });
const recovered = await deps.runner.recover();
if (recovered) app.log.info({ recovered }, "restarted interrupted sessions");
