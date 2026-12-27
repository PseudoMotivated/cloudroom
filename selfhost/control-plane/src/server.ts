import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createLxcSandboxDriver } from "../../lxc-driver/src/index.ts";
import { loadConfig } from "./config.ts";
import { createCoreApiRouter } from "./core-api/routes.ts";
import { createDesktopRouter } from "./desktop/routes.ts";
import { createFileState } from "./state.ts";

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(encoded.length),
  });
  res.end(encoded);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const state = createFileState(config.dataDir);
  const driver = createLxcSandboxDriver();

  const coreApiRouter = createCoreApiRouter({
    state,
    driver,
    dataDir: config.dataDir,
  });
  const desktopRouter = createDesktopRouter({
    config,
    state,
    driver,
  });

  const startedAt = Date.now();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host || `${config.listenHost}:${config.listenPort}`;
      const url = new URL(req.url || "/", `http://${host}`);

      if ((url.pathname === "/healthz" || url.pathname === "/health") && (req.method === "GET" || req.method === "HEAD")) {
        try {
          const lxc = await driver.health();
          writeJson(res, 200, {
            ok: true,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            sandboxes: state.listSandboxes().length,
            lxc,
          });
        } catch (err) {
          writeJson(res, 200, {
            ok: true,
            degraded: true,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            sandboxes: state.listSandboxes().length,
            lxcError: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (await coreApiRouter(req, res, url)) return;
      if (await desktopRouter(req, res, url)) return;

      writeJson(res, 404, { error: "Not found." });
    } catch (err) {
      console.error("[control-plane] request error:", err instanceof Error ? err.message : String(err));
      if (!res.headersSent) {
        writeJson(res, 500, { error: "Internal server error." });
      } else {
        res.end();
      }
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[control-plane] received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => {
      console.error("[control-plane] forced exit after shutdown timeout");
      process.exit(1);
    }, 5_000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listenPort, config.listenHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const configPath = join(config.dataDir, "control-plane.json");
  console.log("[control-plane] listening:", `http://${config.listenHost}:${config.listenPort}`);
  console.log("[control-plane] core callback URL:", config.coreCallbackUrl);
  console.log("[control-plane] CLOUDROOM_WEBSITE_URL:", config.websiteUrl);
  console.log("[control-plane] data dir:", config.dataDir);
  console.log("[control-plane] account id:", config.accountId);
  console.log("[control-plane] template:", config.sandboxTemplate);
  console.log(
    `[control-plane] handoff: set CLOUDROOM_WEBSITE_URL=${config.websiteUrl} and read desktopToken from ${configPath} (mode 0600)`,
  );
}

main().catch((err) => {
  console.error("[control-plane] fatal startup error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
