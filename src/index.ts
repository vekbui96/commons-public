import { loadConfig } from "./config";
import { createGateway } from "./server";
import { createSnapshot } from "./snapshot";
import { openStore } from "./store";
import { createLogger } from "../vendor/node-kit/index.ts";
import { APP_NAME, VERSION } from "./server";

// The only entry point: one process, one port (8792): loopback on Windows (Funnel :10000),
// the container's own interface in Docker (Caddy on the edge network; no host port).
const config = loadConfig();
const store = openStore(config.dbPath);
const snapshot = createSnapshot(config.snapshotPath);
const server = createGateway({
  snapshot,
  store,
  trustProxy: config.trustProxy,
  allowedOrigins: config.allowedOrigins,
}).listen(config.port, config.host, () => {
  createLogger({ app: APP_NAME }).info(`commons-public listening on http://${config.host}:${config.port}`, {
    version: VERSION,
    snapshot: snapshot.status(),
    origins: config.allowedOrigins.length,
  });
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 50;

const stop = () => {
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
