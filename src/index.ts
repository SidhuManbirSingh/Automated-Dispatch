import { buildApp } from "./app";
import { config } from "./config";
import { logger } from "./lib/logger";
import { checkDatabaseConnection } from "./lib/prisma";
import { ensureDatabaseSchemaAndSeed } from "./lib/seed-db";
import { linePoolService } from "./calling/line-pool.service";

async function main() {
  const app = buildApp();

  const dbConnected = await checkDatabaseConnection();
  if (dbConnected) {
    logger.info("MySQL Database connected successfully via Prisma ORM");
    await ensureDatabaseSchemaAndSeed();
    linePoolService.startReaper();
  } else {
    logger.fatal("MySQL Database connection failed. Ensure MySQL 8 is running and DATABASE_URL is valid.");
    process.exit(1);
  }

  try {
    const address = await app.listen({
      port: config.PORT,
      host: config.HOST,
    });
    logger.info(
      {
        callingMode: config.CALLING_MODE,
        notifyMode: config.NOTIFY_MODE,
        authMode: config.AUTH_MODE,
      },
      `GUARDTECK DISPATCH CONSOLE live at: ${address}`
    );
  } catch (err) {
    logger.fatal({ err }, "Fatal error starting server");
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Received shutdown signal, terminating server gracefully...");
    try {
      linePoolService.stopReaper();
      await app.close();
      logger.info("HTTP server closed.");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "Top-level unhandled exception");
  process.exit(1);
});
