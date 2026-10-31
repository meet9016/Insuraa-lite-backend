/**
 * withTransaction(): runs a function inside a MongoDB transaction with automatic retry,
 * commit and abort. Used where several documents must change together (tenant + owner +
 * membership, subscription + payment + tenant). Requires a replica set (Atlas always is one).
 */
import mongoose, { ClientSession } from 'mongoose';

/**
 * Runs `fn` in a MongoDB transaction (needs a replica set; MongoDB Atlas always has one).
 * Retries on transient errors and commits or aborts for you.
 */
export const withTransaction = async <T>(fn: (session: ClientSession) => Promise<T>): Promise<T> => {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};
