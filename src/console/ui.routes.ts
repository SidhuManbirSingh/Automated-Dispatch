import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { renderConsoleHtml } from "../views/console.html";

export const consoleUiRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const sendApp = (_req: unknown, reply: any) => {
    reply
      .header("Cache-Control", "no-cache, no-store, must-revalidate")
      .type("text/html; charset=utf-8")
      .send(renderConsoleHtml());
  };

  app.get("/", sendApp);
  app.get("/login", sendApp);
  app.get("/site", sendApp);
  app.get("/scheduling", sendApp);
  app.get("/schedule", sendApp);
  app.get("/alerts", sendApp);
  app.get("/queue", sendApp);
};
