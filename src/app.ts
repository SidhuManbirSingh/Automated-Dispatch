import fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { logger } from "./lib/logger";
import { healthRoutes } from "./routes/health.routes";
import { consoleUiRoutes } from "./console/ui.routes";
import { consoleApiRoutes } from "./console/console.routes";
import { callingWebhookRoutes } from "./calling/webhook.routes";

export function buildApp(): FastifyInstance {
  const app = fastify({
    logger: false,
    trustProxy: true,
  });

  app.register(helmet, {
    contentSecurityPolicy: false,
  });

  app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
  });

  app.register(cors, {
    origin: "*",
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  });

  // Health Probes
  app.register(healthRoutes);

  // Part 1: Dispatcher Web Console (UI + Authenticated RBAC REST API)
  app.register(consoleUiRoutes);
  app.register(consoleApiRoutes);

  // Part 2: Outbound AI Calling Workflow (Signed Webhook Ingestion)
  app.register(callingWebhookRoutes);

  app.setErrorHandler((error, _request, reply) => {
    logger.error({ err: error }, "Unhandled HTTP error");
    reply.status(error.statusCode || 500).send({
      error: error.name || "InternalServerError",
      message: error.message || "An unexpected error occurred",
      statusCode: error.statusCode || 500,
    });
  });

  return app;
}
