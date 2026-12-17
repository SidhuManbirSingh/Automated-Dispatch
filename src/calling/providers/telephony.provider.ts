import crypto from "crypto";
import { config, hasRealCredentials } from "../../config";
import { logger } from "../../lib/logger";
import { RetellWebhookEvent } from "../../schemas";

export interface OutboundCallRequest {
  callLogId: string;
  retellCallId: string;
  fromNumber: string;
  toNumber: string;
  shiftId: string;
  shiftExternalId: string;
  siteCode: string;
  siteName: string;
  shiftBand: string;
  timeWindow: string;
  startTimeLabel: string;
  endTimeLabel: string;
  durationHours: number;
  payRateHourly: number;
  personId: string;
  guardExternalId: string;
  guardName: string;
  guardFirstName: string;
  attemptIndex: number;
}

export interface ITelephonyProvider {
  readonly mode: "mock" | "live";
  initiateCall(req: OutboundCallRequest): Promise<{ accepted: boolean; providerCallId: string }>;
  stopCall(retellCallId: string): Promise<void>;
}

export function computeWebhookSignature(rawBody: string): string {
  return crypto
    .createHmac("sha256", config.RETELL_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
}

export function verifyWebhookSignature(rawBody: string, signatureHeader?: string): boolean {
  if (!signatureHeader) return false;
  const expected = computeWebhookSignature(rawBody);
  const provided = signatureHeader.trim();
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

export function buildSimulatedWebhookEvent(
  req: OutboundCallRequest
): RetellWebhookEvent {
  // Deterministic realistic distribution across a wave so the growing outreach tree shows all states cleanly:
  // Call #1: Declined, Call #2: No Answer, Call #3: Voicemail, Call #4: Accepted (tentative accept!), Call #5+: varied
  const idx = req.attemptIndex;
  let outcomeCode: "TENTATIVE_ACCEPT" | "DECLINE" | "NO_ANSWER" | "VOICEMAIL_LEFT" = "DECLINE";
  let durationMs = 34000;
  let summary = "";
  let transcript: Array<{ role: string; content: string }> = [];

  if (idx === 0) {
    // First guard contacted (e.g., Manbir Singh +17789561186 on first open alert, or varied)
    outcomeCode = "DECLINE";
    durationMs = 29000;
    summary = `${req.guardName} (${req.guardExternalId}) declined ${req.shiftExternalId} (${req.timeWindow}) due to a schedule conflict.`;
    transcript = [
      { role: "agent", content: `Hi, is this ${req.guardFirstName}?` },
      { role: "user", content: "Yes, speaking." },
      {
        role: "agent",
        content: `Hi ${req.guardFirstName}, this is Guardteck Dispatch Bot with Guardteck Security. We have an open ${req.durationHours}-hour ${req.shiftBand.toLowerCase()} shift (${req.timeWindow}) at ${req.siteName} paying $${req.payRateHourly.toFixed(2)} CAD per hour. Are you tentatively available?`,
      },
      { role: "user", content: "Sorry, I cannot take that shift today." },
      { role: "agent", content: `No problem at all, ${req.guardFirstName}. I will mark you unavailable for this shift. Take care.` },
    ];
  } else if (idx === 1) {
    outcomeCode = "NO_ANSWER";
    durationMs = 30000;
    summary = `No answer from ${req.guardName} (${req.toNumber}) after 30s ring timeout.`;
    transcript = [
      { role: "agent", content: "[Ring Timeout 30s] No answer from candidate device." },
    ];
  } else if (idx === 2) {
    outcomeCode = "VOICEMAIL_LEFT";
    durationMs = 18000;
    summary = `AMD detected voicemail for ${req.guardName}; 15s Guardteck callback drop played.`;
    transcript = [
      {
        role: "agent",
        content: `[AMD Voicemail Drop] Hi ${req.guardFirstName}, this is Guardteck Dispatch Bot at Guardteck Security regarding an open ${req.shiftBand.toLowerCase()} shift (${req.timeWindow}) at ${req.siteName}. Please call dispatch to review.`,
      },
    ];
  } else if (idx === 3 || idx % 5 === 3) {
    outcomeCode = "TENTATIVE_ACCEPT";
    durationMs = 96000;
    summary = `${req.guardName} (${req.guardExternalId}) tentatively accepted ${req.shiftExternalId} (${req.timeWindow}) at ${req.siteName} ($${req.payRateHourly.toFixed(2)}/hr). Pending human dispatcher confirmation.`;
    transcript = [
      { role: "agent", content: `Hi, is this ${req.guardFirstName}?` },
      { role: "user", content: "Yeah, speaking. Who is calling?" },
      {
        role: "agent",
        content: `Hi ${req.guardFirstName}, this is Guardteck Dispatch Bot with Guardteck Security. We have an ${req.durationHours}-hour ${req.shiftBand.toLowerCase()} shift (${req.timeWindow}) at ${req.siteName} at $${req.payRateHourly.toFixed(2)} CAD/hr. Are you tentatively open to covering it?`,
      },
      { role: "user", content: "Yes, put me down for it. I can cover that shift." },
      {
        role: "agent",
        content:
          "Thank you. I have logged your tentative interest and submitted this to our human dispatch team for final review and approval. You will receive official confirmation via email and calendar invite once approved.",
      },
    ];
  } else if (idx % 2 === 0) {
    outcomeCode = "NO_ANSWER";
    durationMs = 30000;
    summary = `No answer from ${req.guardName} after 30s ring timeout.`;
    transcript = [{ role: "agent", content: "[Ring Timeout 30s] No answer." }];
  } else {
    outcomeCode = "DECLINE";
    durationMs = 26000;
    summary = `${req.guardName} declined ${req.shiftExternalId}.`;
    transcript = [
      { role: "agent", content: `Guardteck Dispatch Bot offered ${req.shiftExternalId} (${req.timeWindow}).` },
      { role: "user", content: "Not available for that window." },
    ];
  }

  return {
    event: "call_analyzed",
    call_id: req.retellCallId,
    call_type: "phone_call",
    from_number: req.fromNumber,
    to_number: req.toNumber,
    duration_ms: durationMs,
    transcript,
    retell_llm_dynamic_variables: {
      person_name: req.guardName,
      person_first_name: req.guardFirstName,
      person_id: req.personId,
      contact_phone: req.toNumber,
      shift_id: req.shiftId,
      shift_date: req.timeWindow.split(" ")[0] || req.timeWindow,
      start_time: req.startTimeLabel,
      end_time: req.endTimeLabel,
      pickup_location: req.siteName,
      dropoff_location: req.siteName,
      equipment_type: req.shiftBand,
      pay_rate: `$${req.payRateHourly.toFixed(2)} CAD/hr`,
      shift_duration_hours: req.durationHours,
      dispatch_desk_phone: "+18885550199",
    },
    call_analysis: {
      call_summary: summary,
      user_sentiment: outcomeCode === "TENTATIVE_ACCEPT" ? "Positive" : "Neutral",
      custom_analysis_data: {
        outcome_code: outcomeCode,
        person_notes: outcomeCode === "TENTATIVE_ACCEPT" ? "Officer confirmed availability." : "Unavailable.",
      },
    },
  };
}

export class MockRetellProvider implements ITelephonyProvider {
  public readonly mode = "mock" as const;

  public async initiateCall(req: OutboundCallRequest): Promise<{ accepted: boolean; providerCallId: string }> {
    logger.info(
      {
        mode: "mock",
        callId: req.retellCallId,
        from: req.fromNumber,
        to: req.toNumber,
        shift: req.shiftExternalId,
        guard: req.guardName,
      },
      "[DRY-RUN] Simulated Retell AI outbound call initiated"
    );
    return { accepted: true, providerCallId: req.retellCallId };
  }

  public async stopCall(retellCallId: string): Promise<void> {
    logger.info({ mode: "mock", callId: retellCallId }, "[DRY-RUN] Simulated Retell stop-phone-call issued");
  }
}

export class LiveRetellProvider implements ITelephonyProvider {
  public readonly mode = "live" as const;

  public async initiateCall(req: OutboundCallRequest): Promise<{ accepted: boolean; providerCallId: string }> {
    const resp = await fetch("https://api.retellai.com/v2/create-phone-call", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.RETELL_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from_number: req.fromNumber,
        to_number: req.toNumber,
        override_agent_id: config.RETELL_AGENT_ID,
        retell_llm_dynamic_variables: {
          shift_id: req.shiftId,
          person_id: req.personId,
          person_name: req.guardName,
          person_first_name: req.guardFirstName,
          shift_date: req.timeWindow.split(" ")[0] || req.timeWindow,
          start_time: req.startTimeLabel,
          end_time: req.endTimeLabel,
          shift_duration_hours: req.durationHours,
          pickup_location: req.siteName,
          dropoff_location: req.siteName,
          equipment_type: req.shiftBand,
          pay_rate: `$${req.payRateHourly.toFixed(2)} CAD/hr`,
          dispatch_desk_phone: "+18885550199",
        },
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`Retell API failed (${resp.status}): ${errBody}`);
    }
    const json = (await resp.json()) as { call_id?: string };
    return { accepted: true, providerCallId: json.call_id || req.retellCallId };
  }

  public async stopCall(retellCallId: string): Promise<void> {
    await fetch(`https://api.retellai.com/v2/stop-phone-call/${encodeURIComponent(retellCallId)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.RETELL_API_KEY}` },
    }).catch((err) => logger.warn({ err, retellCallId }, "Failed stopping live Retell call"));
  }
}

export function getTelephonyProvider(): ITelephonyProvider {
  if (config.CALLING_MODE === "live" && hasRealCredentials("retell")) {
    return new LiveRetellProvider();
  }
  return new MockRetellProvider();
}
