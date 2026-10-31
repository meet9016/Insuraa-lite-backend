/**
 * Is a background worker running right now (on any server of this environment)?
 *
 * The provisioning worker beats every HEARTBEAT_EVERY_MS (workerHeartbeat.model.ts). A heartbeat
 * older than HEARTBEAT_STALE_MS means no worker: it stopped, crashed, or none was started
 * (PROVISIONING_MODE=off or RUN_JOBS=false everywhere). Read from the database, so it is right
 * even when the API server and the worker are different processes.
 */
import { env } from '../../../config/env.js';
import { WorkerHeartbeat, IWorkerHeartbeat } from './workerHeartbeat.model.js';

export const HEARTBEAT_EVERY_MS = () => Math.min(env.PROVISIONING_WORKER_INTERVAL_MS, 10_000);
export const HEARTBEAT_STALE_MS = 30_000;

export class WorkerHealth {
  /** Records that this worker is alive (upsert). */
  static async beat(workerId: string, startedAt: Date): Promise<void> {
    await WorkerHeartbeat.updateOne(
      { _id: workerId },
      { $set: { role: 'provisioning', environment: env.APP_ENV, provisioningMode: env.PROVISIONING_MODE, beatAt: new Date() }, $setOnInsert: { startedAt } },
      { upsert: true }
    );
  }

  /** Removes this worker's heartbeat (it is stopping): new deletions are refused from now on. */
  static async remove(workerId: string): Promise<void> {
    await WorkerHeartbeat.deleteOne({ _id: workerId });
  }

  /** The freshest live provisioning worker of this environment, or null when none is running. */
  static async liveProvisioningWorker(now = Date.now()): Promise<Pick<IWorkerHeartbeat, '_id' | 'beatAt' | 'provisioningMode'> | null> {
    return WorkerHeartbeat.findOne({ role: 'provisioning', environment: env.APP_ENV, provisioningMode: { $ne: 'off' }, beatAt: { $gte: new Date(now - HEARTBEAT_STALE_MS) } })
      .sort({ beatAt: -1 })
      .select('_id beatAt provisioningMode')
      .lean<Pick<IWorkerHeartbeat, '_id' | 'beatAt' | 'provisioningMode'>>();
  }
}
