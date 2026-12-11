/**
 * Process entry point: connects to MongoDB, starts the HTTP server from createApp(),
 * starts the lifecycle job (trials, retention, paid plans) and the provisioning worker when RUN_JOBS=true (the worker
 * only runs when PROVISIONING_MODE is mock or atlas), and shuts down gracefully on SIGINT/SIGTERM:
 * stop the worker, close tenant database connections, then the platform connection.
 * The extraction worker (AI policy reading) runs on EVERY instance, whatever RUN_JOBS says: a job is
 * processed by the instance whose disk holds its uploaded file. The email worker also runs on every
 * instance (atomic claims; it checks the SMTP login once at startup).
 * Node.js 22.13 or newer is required (pdfjs-dist, openai); older versions stop with a clear message.
 */
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { Server } from 'http';
import { startLifecycleJob } from './jobs/lifecycle.job.js';
import { startCustomerVaultJob } from './jobs/customerVault.job.js';
import { startDriveSyncJob } from './jobs/driveSync.job.js';
import { provisioningWorker } from './jobs/provisioning.worker.js';
import { setProvisioningNudge } from './modules/platform/atlas/provisioning.service.js';
import { tenantConnections } from './core/db/tenantConnections.js';
import { extractionWorker } from './jobs/extraction.worker.js';
import { emailWorker } from './jobs/email.worker.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`❌ Node.js ${process.versions.node} is too old: Insuraa needs Node.js 22.13 or newer (24 LTS recommended).`);
  process.exit(1);
}

const startServer = async (): Promise<void> => {
  // Connect to database
  await connectDatabase();

  const app = createApp();
  const jobsTimer = env.RUN_JOBS ? startLifecycleJob() : undefined;
  if (env.RUN_JOBS) {
    setProvisioningNudge(() => provisioningWorker.nudge());
    await provisioningWorker.start();
    startCustomerVaultJob();
    // Copies new agency documents to connected Google Drives; idle while the compliance gate is closed.
    startDriveSyncJob();
  }

  await extractionWorker().start();
  // Email queue: every instance helps deliver (atomic claims), whatever RUN_JOBS says.
  await emailWorker().start();

  const server: Server = app.listen(env.PORT, () => {
    console.log(`🚀 Insuraa Lite Server running on http://localhost:${env.PORT} in ${env.NODE_ENV} mode`);
    console.log(`📋 Health check: http://localhost:${env.PORT}/api/health`);
  });

  const gracefulShutdown = async (signal: string) => {
    console.log(`\n🛑 Received ${signal}. Starting graceful shutdown...`);
    if (jobsTimer) clearInterval(jobsTimer);
    server.close(async () => {
      console.log('HTTP server closed.');
      await provisioningWorker.stop();
      await extractionWorker().stop();
      await emailWorker().stop();
      await tenantConnections.closeAll();
      await disconnectDatabase();
      console.log('Server shutdown complete. Exiting process.');
      process.exit(0);
    });

    // Force exit if shutdown takes too long
    setTimeout(() => {
      console.error('Forced shutdown due to timeout.');
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  process.on('unhandledRejection', (reason: unknown) => {
    console.error('Unhandled Promise Rejection:', reason);
  });

  process.on('uncaughtException', (error: Error) => {
    console.error('Uncaught Exception:', error);
    process.exit(1);
  });
};

startServer().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

