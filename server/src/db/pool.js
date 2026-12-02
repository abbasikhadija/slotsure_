import pg from 'pg';
import { readConfig } from '../config.js';

// Memoized in module scope: a warm serverless invocation re-imports this module
// from cache rather than re-evaluating it, so one process reuses one pool instead
// of opening a fresh set of connections per invocation. Local/standalone usage
// (server/src/index.js) also calls this once at startup, so the memoization is
// harmless there too.
let cachedPool;

function requiresSsl(databaseUrl) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    return false;
  }
  if (url.searchParams.get('sslmode') === 'disable') return false;
  // Managed poolers (Neon, Supabase, Vercel Postgres, RDS, etc.) are reached over
  // a network hop and require TLS; a bare local/loopback host does not.
  return !['localhost', '127.0.0.1', '::1'].includes(url.hostname);
}

export function createPool() {
  if (cachedPool) return cachedPool;
  const { databaseUrl } = readConfig();
  if (!databaseUrl)
    throw new Error('DATABASE_URL is required for database access');
  cachedPool = new pg.Pool({
    connectionString: databaseUrl,
    // A serverless function instance handles requests one at a time, so a single
    // connection per warm instance is enough; it also keeps each instance from
    // opening many connections against a pooled/limited remote database.
    max: 1,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    ...(requiresSsl(databaseUrl)
      ? { ssl: { rejectUnauthorized: true } }
      : {}),
  });
  cachedPool.on('error', () =>
    console.error('Unexpected idle database connection error.'),
  );
  return cachedPool;
}
