/**
 * Loads and validates the backend's environment variables once at startup.
 *
 * Every other file reads configuration from the exported `env` object, never from
 * process.env directly. The rules live in config/env.schema.ts (parseEnv). Invalid or
 * missing values stop the process with a list of variable NAMES and rules; values are
 * never printed, so secrets don't reach logs.
 *
 * .env is NOT loaded when NODE_ENV=test is already set in the process, so automated tests
 * can never pick up real database URIs or Atlas credentials from a developer's .env.
 * See .env.example for every variable.
 */
import dotenv from 'dotenv';
import { parseEnv } from './env.schema.js';

if (process.env.NODE_ENV !== 'test') dotenv.config();

const result = parseEnv(process.env);

if (!result.ok) {
  console.error(`❌ Invalid environment variables:\n${result.problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}

for (const warning of result.warnings) console.warn(`⚠️ ${warning}`);

export const env = result.env;
