// One-off script for `npm run db:migrate:remote` (see root package.json and
// deploy/VERCEL.md). Run this BEFORE the first Vercel deploy: Vercel's build
// step only builds the client and bundles the API function, it never runs
// migrations, and the serverless function has no one-off/shell-job mechanism.
//
// Reuses the existing migrate() and seedConsultant() logic unchanged; this file
// only sequences them against whatever DATABASE_URL is already set in the
// calling shell's environment (a remote/pooled connection string), rather than
// reading server/.env, so a local .env file can never be mistaken for the
// remote target.
import pg from 'pg';
import { migrate } from './migrate.js';
import { seedConsultant } from './seed-consultant.js';

if (!process.env.DATABASE_URL) {
  console.error(
    'Set DATABASE_URL to the remote database before running db:migrate:remote.',
  );
  process.exitCode = 1;
} else {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await migrate(pool);
    console.log('Remote database migrations applied.');
    if (process.env.CONSULTANT_PASSWORD_HASH) {
      const created = await seedConsultant(pool, {
        name: process.env.CONSULTANT_NAME,
        email: process.env.CONSULTANT_EMAIL,
        passwordHash: process.env.CONSULTANT_PASSWORD_HASH,
      });
      console.log(
        created
          ? 'Consultant created.'
          : 'Consultant already exists; unchanged.',
      );
    } else {
      console.log(
        'CONSULTANT_PASSWORD_HASH not set; skipped consultant seeding.',
      );
    }
  } catch {
    console.error(
      'Remote migration/seed failed. Check DATABASE_URL, migrations and consultant seed values.',
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
