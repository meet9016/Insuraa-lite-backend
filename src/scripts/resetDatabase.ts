/**
 * `npm run db:reset -- --confirm=<database name>`: DESTRUCTIVE. Drops the whole database named in
 * PLATFORM_MONGODB_URI (every client, user, plan and customer). There is no undo; export first if unsure.
 *
 * The --confirm value must equal the database name, so it can't be run against the wrong
 * database by accident. It refuses to run when NODE_ENV=production.
 * Afterwards run `npm run bootstrap` to recreate the super admin, plans and indexes.
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';

const reset = async () => {
  if (env.NODE_ENV === 'production' || env.APP_ENV === 'production') throw new Error('db:reset is disabled in production.');
  if (!/_(dev|test)$/.test(env.PLATFORM_DB_NAME)) throw new Error('db:reset only drops databases whose name ends in _dev or _test.');

  await connectDatabase();
  const dbName = mongoose.connection.name;
  const confirm = process.argv.find((a) => a.startsWith('--confirm='))?.split('=')[1];
  if (confirm !== dbName) {
    throw new Error(`Refusing to drop "${dbName}". Re-run with --confirm=${dbName} if you are sure.`);
  }

  const collections = (await mongoose.connection.db!.listCollections().toArray()).map((c) => c.name);
  await mongoose.connection.dropDatabase();
  console.log(`🗑️  Dropped database "${dbName}" (${collections.length} collections: ${collections.join(', ') || 'none'})`);
  console.log('Next: npm run bootstrap');
};

reset()
  .catch((error) => {
    console.error('❌', error.message);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
