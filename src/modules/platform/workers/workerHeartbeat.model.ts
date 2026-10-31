/**
 * Heartbeats of the background workers (platform collection `workerheartbeats`).
 *
 * A running provisioning worker (jobs/provisioning.worker.ts) writes its row every few seconds and
 * removes it when it stops. Actions that only a worker can carry out (a client's permanent
 * deletion) are accepted only while a fresh heartbeat exists (workerHealth.ts), whichever server
 * the worker runs on. Rows of crashed workers simply go stale and are removed after a day.
 */
import { Model, Schema, model } from 'mongoose';

export const WORKER_ROLES = ['provisioning'] as const;

export interface IWorkerHeartbeat {
  _id: string;
  role: (typeof WORKER_ROLES)[number];
  environment: string;
  provisioningMode: string;
  startedAt: Date;
  beatAt: Date;
}

const workerHeartbeatSchema = new Schema<IWorkerHeartbeat>(
  {
    _id: { type: String, required: true, match: /^[A-Za-z0-9:._-]{1,128}$/ },
    role: { type: String, enum: WORKER_ROLES, required: true },
    environment: { type: String, required: true },
    provisioningMode: { type: String, required: true },
    startedAt: { type: Date, required: true },
    beatAt: { type: Date, required: true },
  },
  { versionKey: false }
);

workerHeartbeatSchema.index({ role: 1, environment: 1, beatAt: -1 });
workerHeartbeatSchema.index({ beatAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export const WorkerHeartbeat: Model<IWorkerHeartbeat> = model<IWorkerHeartbeat>('WorkerHeartbeat', workerHeartbeatSchema);
