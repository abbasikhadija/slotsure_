// Vercel serverless entrypoint. Builds the Express app once per cold start and
// exports it as the request handler Vercel's Node.js runtime invokes directly
// (an Express app is already a plain (req, res) => {} function). Never call
// app.listen here: Vercel owns the socket, not this module.
//
// Module-scope evaluation only happens again on a cold start; a warm invocation
// reuses this already-evaluated module, so the pool created below (and the
// connect-pg-simple session store created inside createApp) are reused across
// requests on the same function instance rather than rebuilt per request.
//
// server/src/index.js remains the separate local/standalone entrypoint (Docker,
// Caddy) and is not used here; it still calls app.listen for that path.
import { createApp } from '../server/src/app.js';
import { readConfig, readAuthConfig } from '../server/src/config.js';
import { createPool } from '../server/src/db/pool.js';

const settings = readConfig();
const auth = readAuthConfig();
const config = {
  ...auth,
  timeZone: settings.timeZone,
  // Forced regardless of env: Vercel serves client/dist as static files directly
  // (see vercel.json), so this API process never serves the compiled client; and
  // every request reaches this function through exactly one Vercel-operated
  // proxy hop, so trusting one hop for client IP/protocol is correct here.
  serveClient: false,
  trustProxy: 1,
};
const pool = createPool();
const app = createApp({ pool, config });

export default app;
