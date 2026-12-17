import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { config } from "../config";
import { logger } from "../lib/logger";
import { RetellWebhookEventSchema } from "../schemas";
import { processRetellWebhookEvent } from "./outreach.workflow";
import { verifyWebhookSignature } from "./providers/telephony.provider";

export const callingWebhookRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.post("/webhook/retell-call-complete", async (req, reply) => {
    const signatureHeader = req.headers["x-retell-signature"] as string | undefined;
    const rawBody = JSON.stringify(req.body ?? {});

    if (config.CALLING_MODE === "live" || signatureHeader) {
      if (!verifyWebhookSignature(rawBody, signatureHeader)) {
        logger.warn("Rejected Retell webhook with invalid or missing X-Retell-Signature");
        return reply.status(401).send({ error: "Invalid webhook signature" });
      }
    }

    const parse = RetellWebhookEventSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Invalid payload", details: parse.error.errors });
    }

    const result = await processRetellWebhookEvent(parse.data);
    return reply.status(200).send(result);
  });
};
