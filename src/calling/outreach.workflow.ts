import { config } from "../config";
import { logger } from "../lib/logger";
import { prisma, toDbCallOutcome } from "../lib/prisma";
import { RetellWebhookEvent } from "../schemas";
import { linePoolService } from "./line-pool.service";
import {
  buildSimulatedWebhookEvent,
  getTelephonyProvider,
  OutboundCallRequest,
} from "./providers/telephony.provider";

const activeShiftAbortFlags = new Map<string, boolean>();
const activeShiftTimers = new Map<string, Set<NodeJS.Timeout>>();

function registerShiftTimer(shiftId: string, timer: NodeJS.Timeout): void {
  let set = activeShiftTimers.get(shiftId);
  if (!set) {
    set = new Set();
    activeShiftTimers.set(shiftId, set);
  }
  set.add(timer);
}

function clearShiftTimers(shiftId: string): void {
  const set = activeShiftTimers.get(shiftId);
  if (set) {
    for (const t of set) clearTimeout(t);
    set.clear();
    activeShiftTimers.delete(shiftId);
  }
}

export async function cancelAiOutreachForShift(shiftId: string): Promise<void> {
  activeShiftAbortFlags.set(shiftId, true);
  clearShiftTimers(shiftId);

  const releasedCallIds = await linePoolService.releaseLinesForShift(shiftId);
  const provider = getTelephonyProvider();
  for (const cid of releasedCallIds) {
    await provider.stopCall(cid);
  }

  // Mark any still-in-progress AI calls as FAILED/cancelled while leaving SCHEDULED untouched for Not Yet Contacted visibility
  await prisma.callLog.updateMany({
    where: {
      shiftId,
      source: "AI",
      status: { in: ["INITIATED", "RINGING", "IN_PROGRESS"] },
    },
    data: {
      status: "FAILED",
      endedAt: new Date(),
      summary: "Cancelled automatically after shift coverage resolution or manual dispatcher override.",
    },
  });
}

export async function processRetellWebhookEvent(payload: RetellWebhookEvent): Promise<{
  status: "processed" | "already_processed";
  callId: string;
  outcome: string;
  shiftId: string;
}> {
  const { call_id, duration_ms, transcript, retell_llm_dynamic_variables, call_analysis } = payload;
  const durationSeconds = Math.round((duration_ms || 0) / 1000);
  const outcomeCode = call_analysis?.custom_analysis_data?.outcome_code || "INCONCLUSIVE";
  const nowDate = new Date();

  const existingCall = await prisma.callLog.findUnique({
    where: { retellCallId: call_id },
  });

  if (existingCall && existingCall.status === "COMPLETED") {
    logger.info({ callId: call_id, outcomeCode }, "Duplicate Retell webhook ignored (DB call already COMPLETED)");
    return {
      status: "already_processed",
      callId: call_id,
      outcome: outcomeCode,
      shiftId: existingCall.shiftId,
    };
  }

  const shift = await prisma.shift.findFirst({
    where: {
      OR: [
        { id: retell_llm_dynamic_variables.shift_id },
        { externalId: retell_llm_dynamic_variables.shift_id },
      ],
    },
  });
  const person = await prisma.person.findFirst({
    where: {
      OR: [
        { id: retell_llm_dynamic_variables.person_id },
        { externalId: retell_llm_dynamic_variables.person_id },
      ],
    },
  });

  const targetShiftId = existingCall?.shiftId ?? shift?.id ?? retell_llm_dynamic_variables.shift_id;
  const targetPersonId = existingCall?.personId ?? person?.id ?? retell_llm_dynamic_variables.person_id;

  await linePoolService.releaseLineByCallId([existingCall?.id || "", call_id]);

  const transcriptText =
    transcript && transcript.length > 0
      ? transcript.map((t) => `${t.role === "agent" ? "Guardteck Dispatch Bot" : retell_llm_dynamic_variables.person_name}: ${t.content}`).join("\n")
      : `Call ${call_id} completed with outcome ${outcomeCode}.`;

  const summaryText =
    call_analysis?.call_summary ||
    `${retell_llm_dynamic_variables.person_name} outcome: ${outcomeCode}.`;

  const dbOutcome = toDbCallOutcome(outcomeCode);
  const terminalCallStatus =
    dbOutcome === "NO_ANSWER"
      ? "NO_ANSWER"
      : dbOutcome === "VOICEMAIL_LEFT"
        ? "VOICEMAIL"
        : "COMPLETED";

  const callLogRecord = existingCall
    ? await prisma.callLog.update({
        where: { id: existingCall.id },
        data: {
          status: terminalCallStatus,
          outcome: dbOutcome,
          endedAt: nowDate,
          durationSeconds,
          transcript: transcriptText,
          summary: summaryText,
          costUsd: config.CALLING_MODE === "mock" ? 0 : 0.14,
        },
      })
    : await prisma.callLog.create({
        data: {
          shiftId: targetShiftId,
          personId: targetPersonId,
          retellCallId: call_id,
          source: "AI",
          direction: "OUTBOUND",
          status: terminalCallStatus,
          outcome: dbOutcome,
          startedAt: new Date(nowDate.getTime() - durationSeconds * 1000),
          endedAt: nowDate,
          durationSeconds,
          transcript: transcriptText,
          summary: summaryText,
          costUsd: config.CALLING_MODE === "mock" ? 0 : 0.14,
        },
      });

  if (outcomeCode === "TENTATIVE_ACCEPT" && shift && person) {
    // Only transition if shift is not already ASSIGNED/RESOLVED
    if (shift.status !== "ASSIGNED" && shift.status !== "COMPLETED") {
      await prisma.shift.update({
        where: { id: shift.id },
        data: { status: "PENDING_DISPATCHER_APPROVAL" },
      });

      const expiresAt = new Date(Date.now() + 20 * 60 * 1000);
      await prisma.approvalQueue.upsert({
        where: { callLogId: callLogRecord.id },
        create: {
          callLogId: callLogRecord.id,
          shiftId: shift.id,
          personId: person.id,
          status: "PENDING",
          expiresAt,
        },
        update: {
          status: "PENDING",
          expiresAt,
        },
      });

      await prisma.siteAlert.updateMany({
        where: { shiftId: shift.id, status: { not: "RESOLVED" } },
        data: { status: "AWAITING_CONFIRMATION" },
      });

      // Mid-burst race condition mitigation: stop launching further calls & release remaining active lines
      await cancelAiOutreachForShift(shift.id);
    }
  } else if (outcomeCode === "DNC_REQUEST" && person) {
    await prisma.person.update({
      where: { id: person.id },
      data: {
        dncFlag: true,
        status: "DNC_DO_NOT_CALL",
        dncTimestamp: nowDate,
        dncReason: "Requested DNC opt-out during automated outreach",
      },
    });
  }

  logger.info(
    { callId: call_id, outcomeCode, shiftId: targetShiftId, durationSeconds },
    "Processed Retell call-complete event"
  );

  return {
    status: "processed",
    callId: call_id,
    outcome: outcomeCode,
    shiftId: targetShiftId,
  };
}

export async function startAiOutreachForAlert(alertId: string): Promise<{
  status: string;
  mode: "mock" | "live";
  alertId: string;
  shiftId: string;
  shiftExternalId: string;
  queuedCount: number;
}> {
  const alert = await prisma.siteAlert.findUnique({
    where: { id: alertId },
    include: {
      shift: { include: { site: true } },
    },
  });

  if (!alert) {
    throw new Error("Alert not found");
  }
  if (alert.status === "RESOLVED" || alert.shift.status === "ASSIGNED") {
    throw new Error("Alert is already resolved");
  }

  const shift = alert.shift;
  const site = shift.site;

  // Find officers already assigned in the same day + shiftBand so we do not double-book them
  const sameBandShifts = await prisma.shift.findMany({
    where: {
      siteCode: shift.siteCode,
      shiftDate: shift.shiftDate,
      shiftBand: shift.shiftBand,
      assignedPersonId: { not: null },
    },
    select: { assignedPersonId: true },
  });
  const busyOfficerIds = new Set(
    sameBandShifts.map((s) => s.assignedPersonId).filter((id): id is string => Boolean(id))
  );

  // Find already-contacted officers for this shift
  const existingCalls = await prisma.callLog.findMany({
    where: { shiftId: shift.id },
    select: { personId: true, status: true },
  });
  const alreadyScheduledOrCalled = new Set(existingCalls.map((c) => c.personId));

  const trained = await prisma.personSiteTraining.findMany({
    where: {
      site: { code: shift.siteCode },
      person: { status: "ACTIVE", dncFlag: false },
    },
    include: { person: true },
    orderBy: { person: { externalId: "asc" } },
  });

  let candidates = trained
    .map((t) => t.person)
    .filter((p) => !busyOfficerIds.has(p.id) && !alreadyScheduledOrCalled.has(p.id));

  // Position Manbir Singh (+17789561186) at index 3 (4th call in the wave) when eligible so the dry-run tree visibly
  // grows through Declined -> No Answer -> Voicemail -> Accepted (Manbir Singh)
  const testGuardIdx = candidates.findIndex(
    (p) => p.phone === config.TEST_DISPATCH_PHONE || p.externalId === "200001042"
  );
  if (testGuardIdx !== -1 && candidates.length >= 4 && testGuardIdx !== 3) {
    const [testGuard] = candidates.splice(testGuardIdx, 1);
    candidates.splice(3, 0, testGuard!);
  }

  const now = new Date();
  await prisma.siteAlert.update({
    where: { id: alert.id },
    data: {
      status: "AI_CALLING",
      aiWorkflowStartedAt: alert.aiWorkflowStartedAt ?? now,
    },
  });

  await prisma.shift.update({
    where: { id: shift.id },
    data: { status: "DISPATCH_IN_PROGRESS" },
  });

  const batchTs = Date.now();
  const queuedRequests: OutboundCallRequest[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const officer = candidates[i]!;
    const retellCallId = `call_${shift.siteCode.toLowerCase()}_${batchTs}_${i + 1}`;
    const created = await prisma.callLog.create({
      data: {
        shiftId: shift.id,
        personId: officer.id,
        retellCallId,
        source: "AI",
        direction: "OUTBOUND",
        status: "SCHEDULED",
        attemptNumber: 1,
        maxAttempts: 3,
        summary: `Queued in AI outreach wave for ${shift.externalId} (${shift.timeWindow || shift.shiftBand}).`,
      },
    });

    const parts = (shift.timeWindow || "").split(" ");
    const hoursPart = parts[1] || "0700-1500";
    const [startLabel, endLabel] = hoursPart.split("-");

    queuedRequests.push({
      callLogId: created.id,
      retellCallId,
      fromNumber: config.TWILIO_TOLLFREE_LINE_1,
      toNumber: officer.phone,
      shiftId: shift.id,
      shiftExternalId: shift.externalId,
      siteCode: shift.siteCode,
      siteName: site.name,
      shiftBand: shift.shiftBand,
      timeWindow: shift.timeWindow || `${shift.shiftBand}`,
      startTimeLabel: startLabel || "0700",
      endTimeLabel: endLabel || "1500",
      durationHours: shift.durationHours,
      payRateHourly: Number(shift.payRateHourly),
      personId: officer.id,
      guardExternalId: officer.externalId,
      guardName: `${officer.firstName} ${officer.lastName}`,
      guardFirstName: officer.firstName,
      attemptIndex: i,
    });
  }

  // Launch background non-blocking outreach wave
  activeShiftAbortFlags.set(shift.id, false);
  void runOutreachWave(shift.id, queuedRequests);

  const provider = getTelephonyProvider();
  return {
    status: "AI_CALLING_STARTED",
    mode: provider.mode,
    alertId: alert.id,
    shiftId: shift.id,
    shiftExternalId: shift.externalId,
    queuedCount: queuedRequests.length,
  };
}

async function runOutreachWave(shiftId: string, queue: OutboundCallRequest[]): Promise<void> {
  const provider = getTelephonyProvider();

  for (const req of queue) {
    if (activeShiftAbortFlags.get(shiftId)) {
      logger.info({ shiftId }, "Outreach wave stopped (shift accepted, cancelled, or manually resolved)");
      return;
    }

    // Check DB state before initiating next call
    const currentShift = await prisma.shift.findUnique({ where: { id: shiftId } });
    if (!currentShift || currentShift.status === "ASSIGNED" || currentShift.status === "PENDING_DISPATCHER_APPROVAL") {
      activeShiftAbortFlags.set(shiftId, true);
      return;
    }

    // Acquire a slot from the 5-line pool (wait briefly if all 5 lines are busy)
    let channel = await linePoolService.acquireLine({
      callId: req.callLogId,
      shiftId,
      personId: req.personId,
    });

    while (!channel) {
      if (activeShiftAbortFlags.get(shiftId)) return;
      await new Promise((r) => setTimeout(r, 800));
      channel = await linePoolService.acquireLine({
        callId: req.callLogId,
        shiftId,
        personId: req.personId,
      });
    }

    if (activeShiftAbortFlags.get(shiftId)) {
      await linePoolService.releaseLineByCallId([req.callLogId]);
      return;
    }

    await linePoolService.waitForCpsToken();
    if (activeShiftAbortFlags.get(shiftId)) {
      await linePoolService.releaseLineByCallId([req.callLogId]);
      return;
    }

    req.fromNumber = channel.phone;

    await prisma.callLog.update({
      where: { id: req.callLogId },
      data: {
        status: "IN_PROGRESS",
        startedAt: new Date(),
        summary: `Active outbound call on ${channel.lineLabel} (${channel.phone}) to ${req.guardName} (${req.toNumber}).`,
      },
    });

    try {
      await provider.initiateCall(req);
    } catch (err) {
      logger.error({ err, callId: req.retellCallId }, "Outbound call initiation failed");
      await linePoolService.releaseLineByCallId([req.callLogId]);
      await prisma.callLog.update({
        where: { id: req.callLogId },
        data: { status: "FAILED", endedAt: new Date(), outcome: "ERROR", summary: "Provider initiation failed." },
      });
      continue;
    }

    if (provider.mode === "mock") {
      // Staggered completion so the dispatcher sees the outreach tree grow step-by-step
      const completionDelayMs = config.MOCK_CALL_STEP_MS + (req.attemptIndex % 3) * 700;
      const timer = setTimeout(() => {
        if (activeShiftAbortFlags.get(shiftId)) return;
        const simEvent = buildSimulatedWebhookEvent(req);
        void processRetellWebhookEvent(simEvent).catch((err) =>
          logger.error({ err, callId: req.retellCallId }, "Simulated webhook completion error")
        );
      }, completionDelayMs);
      registerShiftTimer(shiftId, timer);
    }
  }
}
