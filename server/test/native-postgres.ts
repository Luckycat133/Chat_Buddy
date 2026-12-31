import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDatabase } from '../../db/index.js';

/** Create a unique disposable native fixture, never a preexisting app DB. */
export async function createNativeTestDatabase(
  adminUrl: string,
  migrationsFolder = fileURLToPath(new URL('../../db/migrations', import.meta.url)),
) {
  const url = new URL(adminUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Use a disposable loopback PostgreSQL fixture');
  }
  const admin = postgres(url.href, { max: 1 });
  const name = 'cb_test_' + randomUUID().replaceAll('-', '');
  try {
    await admin`create database ${admin(name)}`;
  } catch (error) {
    await admin.end();
    throw error;
  }
  url.pathname = `/${name}`;
  const db = createDatabase({ databaseUrl: url.href });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      try {
        await db.$client.end({ timeout: 2 });
      } finally {
        await admin`drop database ${admin(name)} with (force)`;
      }
    } finally {
      await admin.end();
    }
  };
  try {
    await migrate(db, { migrationsFolder });
  } catch (error) {
    await close();
    throw error;
  }
  return { db, close };
}
