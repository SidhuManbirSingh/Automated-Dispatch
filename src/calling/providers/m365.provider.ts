import { config, hasRealCredentials } from "../../config";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";

export interface ShiftConfirmationContext {
  shiftId: string;
  shiftExternalId: string;
  siteCode: string;
  siteName: string;
  shiftBand: string;
  timeWindow: string;
  startTime: Date;
  endTime: Date;
  durationHours: number;
  payRateHourly: number;
  personId: string;
  guardExternalId: string;
  guardName: string;
  guardEmail: string;
  guardPhone: string;
  dispatcherName: string;
  dispatcherEmail: string;
  confirmedVia: "AI_APPROVAL" | "MANUAL_OVERRIDE";
}

export interface NotificationDispatchResult {
  mode: "MOCK" | "LIVE";
  teamsNotificationId: string;
  outlookEventId: string;
  outlookEmailId: string;
}

function buildTeamsAdaptiveCard(ctx: ShiftConfirmationContext) {
  return {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    type: "AdaptiveCard",
    version: "1.5",
    body: [
      {
        type: "TextBlock",
        text: "GUARDTECK SHIFT CONFIRMED",
        weight: "Bolder",
        size: "Large",
        color: "Good",
      },
      {
        type: "FactSet",
        facts: [
          { title: "Site:", value: `${ctx.siteCode} - ${ctx.siteName}` },
          { title: "Job ID:", value: ctx.shiftExternalId },
          { title: "Shift Band:", value: `${ctx.shiftBand} (${ctx.timeWindow})` },
          { title: "Guard:", value: `${ctx.guardName} (${ctx.guardExternalId})` },
          { title: "Phone:", value: ctx.guardPhone },
          { title: "Rate:", value: `$${ctx.payRateHourly.toFixed(2)} CAD/hr (${ctx.durationHours}h)` },
          { title: "Confirmed By:", value: `${ctx.dispatcherName} (${ctx.confirmedVia})` },
        ],
      },
    ],
  };
}

function buildOutlookEventPayload(ctx: ShiftConfirmationContext) {
  return {
    subject: `CONFIRMED SHIFT: ${ctx.shiftExternalId} (${ctx.siteCode} - ${ctx.shiftBand})`,
    body: {
      contentType: "HTML",
      content: `<p>Guardteck Security Shift Assignment Confirmed.</p>
        <p><strong>Officer:</strong> ${ctx.guardName} (${ctx.guardExternalId})<br/>
        <strong>Site:</strong> ${ctx.siteCode} - ${ctx.siteName}<br/>
        <strong>Window:</strong> ${ctx.timeWindow} (${ctx.durationHours} hrs)<br/>
        <strong>Pay Rate:</strong> $${ctx.payRateHourly.toFixed(2)} CAD/hr<br/>
        <strong>Approved By:</strong> ${ctx.dispatcherName}</p>`,
    },
    start: {
      dateTime: ctx.startTime.toISOString(),
      timeZone: "Pacific Standard Time",
    },
    end: {
      dateTime: ctx.endTime.toISOString(),
      timeZone: "Pacific Standard Time",
    },
    location: {
      displayName: `${ctx.siteCode} - ${ctx.siteName}`,
    },
    attendees: [
      { emailAddress: { address: ctx.guardEmail, name: ctx.guardName }, type: "required" },
      { emailAddress: { address: config.DISPATCH_SHARED_MAILBOX, name: "Guardteck Dispatch" }, type: "optional" },
    ],
    isReminderOn: true,
    reminderMinutesBeforeStart: 120,
  };
}

function buildOutlookEmailPayload(ctx: ShiftConfirmationContext) {
  return {
    message: {
      subject: `CONFIRMED: Guardteck Shift ${ctx.shiftExternalId} (${ctx.timeWindow})`,
      body: {
        contentType: "HTML",
        content: `<p>Hello ${ctx.guardName},</p>
          <p>Your shift assignment at <strong>${ctx.siteName}</strong> (${ctx.shiftExternalId}, ${ctx.timeWindow}) has been confirmed by ${ctx.dispatcherName}.</p>
          <p>Rate: $${ctx.payRateHourly.toFixed(2)} CAD/hr. Please arrive 15 minutes prior to post start.</p>`,
      },
      toRecipients: [{ emailAddress: { address: ctx.guardEmail } }],
      importance: "high",
    },
    saveToSentItems: true,
  };
}

export async function dispatchShiftConfirmationNotifications(
  ctx: ShiftConfirmationContext
): Promise<NotificationDispatchResult> {
  const useLive = config.NOTIFY_MODE === "live" && hasRealCredentials("teams") && hasRealCredentials("azure");
  const mode: "MOCK" | "LIVE" = useLive ? "LIVE" : "MOCK";

  const teamsCard = buildTeamsAdaptiveCard(ctx);
  const outlookEvent = buildOutlookEventPayload(ctx);
  const outlookEmail = buildOutlookEmailPayload(ctx);

  let teamsStatus = "SENT_MOCK";
  let outlookEventStatus = "SENT_MOCK";
  let outlookEmailStatus = "SENT_MOCK";

  if (useLive) {
    try {
      const resp = await fetch(config.TEAMS_APPROVAL_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(teamsCard),
      });
      teamsStatus = resp.ok ? "SENT_LIVE" : `FAILED_${resp.status}`;
    } catch (err) {
      logger.warn({ err }, "Live Teams webhook post failed; logged error");
      teamsStatus = "FAILED_NETWORK";
    }
    // Live Microsoft Graph calendar & mail integration activates when Entra ID app-only credentials are verified in Phase 4
    outlookEventStatus = "PENDING_GRAPH_CLIENT";
    outlookEmailStatus = "PENDING_GRAPH_CLIENT";
  }

  const [teamsLog, eventLog, emailLog] = await Promise.all([
    prisma.notificationLog.create({
      data: {
        shiftId: ctx.shiftId,
        personId: ctx.personId,
        channel: "TEAMS_CARD",
        mode,
        recipient: "#dispatch-approvals (Teams)",
        subject: `Shift Confirmed: ${ctx.shiftExternalId} -> ${ctx.guardName}`,
        payload: teamsCard,
        status: teamsStatus,
      },
    }),
    prisma.notificationLog.create({
      data: {
        shiftId: ctx.shiftId,
        personId: ctx.personId,
        channel: "OUTLOOK_EVENT",
        mode,
        recipient: ctx.guardEmail,
        subject: outlookEvent.subject,
        payload: outlookEvent,
        status: outlookEventStatus,
      },
    }),
    prisma.notificationLog.create({
      data: {
        shiftId: ctx.shiftId,
        personId: ctx.personId,
        channel: "OUTLOOK_EMAIL",
        mode,
        recipient: ctx.guardEmail,
        subject: outlookEmail.message.subject,
        payload: outlookEmail,
        status: outlookEmailStatus,
      },
    }),
  ]);

  logger.info(
    { mode, shiftExternalId: ctx.shiftExternalId, guardName: ctx.guardName, teamsLogId: teamsLog.id },
    "Dispatched Teams and Outlook confirmation notifications"
  );

  return {
    mode,
    teamsNotificationId: teamsLog.id,
    outlookEventId: eventLog.id,
    outlookEmailId: emailLog.id,
  };
}
