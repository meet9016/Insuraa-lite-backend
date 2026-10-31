/**
 * The 10 provisioning steps, in the order they run (see PROVISIONING_STEPS).
 * Each step is safe to run again: it first checks what an earlier attempt already did.
 *
 *   1 RESERVE_CAPACITY     take a project slot in the configured organization
 *   2 CREATE_PROJECT       the client's Atlas project (ID saved first, then ownership checked)
 *   3 CREATE_CLUSTER       one free M0 cluster
 *   4 WAIT_CLUSTER_READY   until Atlas says IDLE
 *   5 CREATE_DB_USER       a user that can only use this client's database
 *   6 CONFIGURE_NETWORK    only the backend's own IP may connect
 *   7 INITIALIZE_DATABASE  identity marker, collections, indexes
 *   8 VERIFY_CONNECTION    identity + isolation checks
 *   9 SAVE_MAPPING         link everything on the client record
 *  10 ACTIVATE             READY, trial starts
 */
import { PROVISIONING_STEPS } from '../../atlasRegistry.shared.js';
import { JobDoc, StepResult } from '../helpers.js';
import { reserveCapacity } from './1-reserveCapacity.js';
import { createProject } from './2-createProject.js';
import { createCluster } from './3-createCluster.js';
import { waitClusterReady } from './4-waitClusterReady.js';
import { createDbUser } from './5-createDbUser.js';
import { configureNetwork } from './6-configureNetwork.js';
import { initializeDatabase } from './7-initializeDatabase.js';
import { verifyConnection } from './8-verifyConnection.js';
import { saveMapping } from './9-saveMapping.js';
import { activate } from './10-activate.js';

export const STEPS: Record<(typeof PROVISIONING_STEPS)[number], (job: JobDoc) => Promise<StepResult>> = {
  RESERVE_CAPACITY: reserveCapacity,
  CREATE_PROJECT: createProject,
  CREATE_CLUSTER: createCluster,
  WAIT_CLUSTER_READY: waitClusterReady,
  CREATE_DB_USER: createDbUser,
  CONFIGURE_NETWORK: configureNetwork,
  INITIALIZE_DATABASE: initializeDatabase,
  VERIFY_CONNECTION: verifyConnection,
  SAVE_MAPPING: saveMapping,
  ACTIVATE: activate,
};
