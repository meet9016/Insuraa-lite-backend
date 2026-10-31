/**
 * Test fixture run in a child process by tests/unit/platformDatabase.test.ts.
 * Calls connectDatabase() with whatever PLATFORM_MONGODB_URI the parent passed, so the test
 * can check the exit code and that nothing it prints contains the password. Never run by hand.
 */
import { connectDatabase, disconnectDatabase } from '../../../src/config/database.js';

const main = async () => {
  await connectDatabase();
  await disconnectDatabase();
};

void main();
