/**
 * Platform database connection lifecycle.
 *
 * connectDatabase() opens the default Mongoose connection from PLATFORM_MONGODB_URI. Every
 * existing model is registered on that default connection, so they all keep working. (Tenant
 * data such as customers still lives here until tenant connections are added.) It checks that
 * the connected database is the one config/env.ts approved for APP_ENV, and exits the process
 * on failure. disconnectDatabase() closes it on shutdown. Used by server.ts and the scripts.
 * MONGODB_URI is not read and there is no fallback to it.
 * Logs host and database name only; errors are logged as "Name: message" with any MongoDB
 * credentials redacted (config/redact.ts), never the URI or the raw error object.
 */
import mongoose from 'mongoose';
import { env } from './env.js';
import { describeError } from './redact.js';

export const connectDatabase = async (): Promise<void> => {
  try {
    mongoose.set('strictQuery', true);

    const conn = await mongoose.connect(env.PLATFORM_MONGODB_URI, { serverSelectionTimeoutMS: 15000 });

    // Defensive: the database actually opened must be the one validated for this APP_ENV.
    if (conn.connection.name !== env.PLATFORM_DB_NAME) {
      throw new Error(`Connected to an unexpected database for APP_ENV=${env.APP_ENV}.`);
    }
    console.log(`✅ Platform database connected: ${conn.connection.host}/${conn.connection.name} (APP_ENV=${env.APP_ENV})`);

    mongoose.connection.on('error', (err) => {
      console.error('❌ Platform database error:', describeError(err));
    });

    mongoose.connection.on('disconnected', () => {
      console.warn('⚠️ Platform database disconnected. Attempting reconnection...');
    });
  } catch (error) {
    console.error('❌ Failed to connect to the platform database:', describeError(error));
    await mongoose.disconnect().catch(() => undefined);
    process.exit(1);
  }
};

export const disconnectDatabase = async (): Promise<void> => {
  try {
    await mongoose.connection.close();
    console.log('Platform database connection closed.');
  } catch (error) {
    console.error('Error while disconnecting the platform database:', describeError(error));
  }
};
