import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { config } from "../config";
import { logger } from "../lib/logger";
import { formatOutcomeLabel, isShiftInPast, prisma, toDbCallOutcome } from "../lib/prisma";
import { ensureDatabaseSchemaAndSeed } from "../lib/seed-db";
import { linePoolService } from "../calling/line-pool.service";
import { cancelAiOutreachForShift, startAiOutreachForAlert } from "../calling/outreach.workflow";
import { dispatchShiftConfirmationNotifications } from "../calling/providers/m365.provider";
import {
  assertCanModifyShift,
  AuthUser,
  canAccessSite,
  issueAuthToken,
  requireAuth,
} from "./auth.service";

const SsoLoginSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  role: z.enum(["ADMIN", "DISPATCHER"]).optional().default("DISPATCHER"),
});

const TestLoginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

const ManualCallSchema = z.object({
  personId: z.string().min(1),
  outcome: z.enum(["TENTATIVE_ACCEPT", "DECLINE", "NO_ANSWER", "VOICEMAIL_LEFT"]),
  notes: z.string().optional(),
  autoConfirm: z.boolean().optional().default(false),
});

const AssignGuardSchema = z.object({
  personId: z.string().min(1),
  notes: z.string().optional(),
});

const ApprovalActionSchema = z.object({
  action: z.enum(["APPROVE", "REJECT", "DECLINE"]),
  approvalQueueId: z.string().min(1),
  notes: z.string().optional(),
});

const UpdateHoursSchema = z.object({
  dateLabel: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startHour: z.string().regex(/^\d{4}$/),
  endHour: z.string().regex(/^\d{4}$/),
  durationHours: z.coerce.number().min(1).max(24).optional(),
});

function formatLocalDate(d: Date): string {
  const yr = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dy = String(d.getDate()).padStart(2, "0");
  return `${yr}-${mo}-${dy}`;
}

function formatLocalTs(d: Date): string {
  return `${formatLocalDate(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

async function confirmAndAssignShift(params: {
  shiftId: string;
  personId: string;
  user: AuthUser;
  confirmedVia: "AI_APPROVAL" | "MANUAL_OVERRIDE";
  approvalQueueId?: string;
  notes?: string;
}) {
  const [shift, person] = await Promise.all([
    prisma.shift.findUnique({ where: { id: params.shiftId }, include: { site: true } }),
    prisma.person.findUnique({ where: { id: params.personId } }),
  ]);

  if (!shift) throw new Error("Shift not found");
  if (!person) throw new Error("Guard not found");

  // Stop any running AI wave and release active lines for this shift
  await cancelAiOutreachForShift(shift.id);

  const now = new Date();
  const nextStatus = isShiftInPast(shift) ? "COMPLETED" : "ASSIGNED";

  await prisma.shift.update({
    where: { id: shift.id },
    data: {
      assignedPersonId: person.id,
      status: nextStatus,
      version: { increment: 1 },
    },
  });

  // Resolve alert if present
  await prisma.siteAlert.updateMany({
    where: { shiftId: shift.id },
    data: {
      status: "RESOLVED",
      resolvedBy: `${params.user.name} (${params.user.role})`,
      resolvedAt: now,
    },
  });

  let effectiveApprovalId = params.approvalQueueId;

  if (!effectiveApprovalId) {
    // Manual override assignment: record a manual call log + auto-approved queue record for audit trail & ShiftAssignment FK
    const manualCall = await prisma.callLog.create({
      data: {
        shiftId: shift.id,
        personId: person.id,
        retellCallId: `manual_assign_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        source: "MANUAL",
        direction: "OUTBOUND",
        status: "COMPLETED",
        outcome: "TENTATIVE_ACCEPT",
        startedAt: now,
        endedAt: now,
        durationSeconds: 0,
        summary: params.notes || `Manually assigned by ${params.user.name} (${params.user.role}).`,
        transcript: `[Manual Dispatcher Assignment] ${params.user.name} (${params.user.role}) assigned ${person.firstName} ${person.lastName} (${person.externalId}) to ${shift.externalId}.`,
      },
    });

    const manualAppr = await prisma.approvalQueue.create({
      data: {
        callLogId: manualCall.id,
        shiftId: shift.id,
        personId: person.id,
        status: "APPROVED",
        dispatcherId: params.user.email,
        dispatcherName: params.user.name,
        dispatcherNotes: params.notes || "Manual dispatcher override",
        actionTimestamp: now,
        expiresAt: now,
      },
    });
    effectiveApprovalId = manualAppr.id;
  } else {
    await prisma.approvalQueue.update({
      where: { id: effectiveApprovalId },
      data: {
        status: "APPROVED",
        dispatcherId: params.user.email,
        dispatcherName: params.user.name,
        dispatcherNotes: params.notes ?? null,
        actionTimestamp: now,
      },
    });
  }

  // Cancel any other pending approval records for this same shift
  await prisma.approvalQueue.updateMany({
    where: {
      shiftId: shift.id,
      id: { not: effectiveApprovalId },
      status: "PENDING",
    },
    data: { status: "CANCELLED_BY_SYSTEM", actionTimestamp: now },
  });

  // Remove any previous assignment for this shift+person pair conflict and upsert ShiftAssignment
  await prisma.shiftAssignment.deleteMany({
    where: { shiftId: shift.id },
  });

  await prisma.shiftAssignment.create({
    data: {
      shiftId: shift.id,
      personId: person.id,
      approvalQueueId: effectiveApprovalId,
      status: "CONFIRMED",
      confirmedAt: now,
    },
  });

  await prisma.person.update({
    where: { id: person.id },
    data: { totalShiftsCompleted: { increment: 1 } },
  });

  const notifications = await dispatchShiftConfirmationNotifications({
    shiftId: shift.id,
    shiftExternalId: shift.externalId,
    siteCode: shift.siteCode,
    siteName: shift.site.name,
    shiftBand: shift.shiftBand,
    timeWindow: shift.timeWindow || shift.shiftBand,
    startTime: shift.startTime,
    endTime: shift.endTime,
    durationHours: shift.durationHours,
    payRateHourly: Number(shift.payRateHourly),
    personId: person.id,
    guardExternalId: person.externalId,
    guardName: `${person.firstName} ${person.lastName}`,
    guardEmail: person.email,
    guardPhone: person.phone,
    dispatcherName: params.user.name,
    dispatcherEmail: params.user.email,
    confirmedVia: params.confirmedVia,
  });

  return { shiftId: shift.id, shiftExternalId: shift.externalId, assignedGuard: `${person.firstName} ${person.lastName}`, notifications };
}

export const consoleApiRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // ---------------------------------------------------------------------------
  // 1. AUTHENTICATION (Microsoft SSO Token + admin/admin Test Login)
  // ---------------------------------------------------------------------------

  app.post("/api/v1/auth/sso", async (req, reply) => {
    const parse = SsoLoginSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Provide valid name and email.", details: parse.error.errors });
    }
    const { name, email, role } = parse.data;

    // Look up or create DispatcherAccess policy row in MySQL
    const accessRow = await prisma.dispatcherAccess.upsert({
      where: { email: email.toLowerCase() },
      create: {
        email: email.toLowerCase(),
        displayName: name,
        role,
        allowedSites: ["AAA"],
        allowAllSites: config.MVP_ALLOW_ALL_SITES,
      },
      update: {
        displayName: name,
        role,
      },
    });

    const allowedSites = Array.isArray(accessRow.allowedSites)
      ? accessRow.allowedSites.map(String)
      : ["AAA"];

    const token = issueAuthToken({
      sub: accessRow.id,
      email: accessRow.email,
      name: accessRow.displayName,
      role: accessRow.role,
      authMethod: "MICROSOFT_SSO",
      allowAllSites: accessRow.allowAllSites,
      allowedSites,
    });

    return reply.status(200).send({
      token,
      authMode: config.AUTH_MODE,
      user: {
        email: accessRow.email,
        name: accessRow.displayName,
        role: accessRow.role,
        authMethod: "MICROSOFT_SSO",
        allowAllSites: accessRow.allowAllSites,
        allowedSites,
      },
    });
  });

  app.post("/api/v1/auth/login", async (req, reply) => {
    const parse = TestLoginSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Username and password are required." });
    }
    const u = parse.data.username.trim().toLowerCase();
    const p = parse.data.password.trim();

    let email = "";
    let displayName = "";
    let role: "ADMIN" | "DISPATCHER" = "DISPATCHER";

    if (u === "admin" && p === "admin") {
      email = "admin@guardteck.local";
      displayName = "Admin (Test)";
      role = "ADMIN";
    } else if (u === "dispatcher" && p === "dispatcher") {
      email = "dispatcher@guardteck.local";
      displayName = "Dispatcher (Test)";
      role = "DISPATCHER";
    } else {
      return reply.status(401).send({ error: "Invalid test credentials. Use admin/admin (Admin) or dispatcher/dispatcher (Dispatcher)." });
    }

    const accessRow = await prisma.dispatcherAccess.upsert({
      where: { email },
      create: {
        email,
        displayName,
        role,
        allowedSites: ["AAA"],
        allowAllSites: true,
      },
      update: { displayName, role },
    });

    const allowedSites = Array.isArray(accessRow.allowedSites) ? accessRow.allowedSites.map(String) : ["AAA"];
    const token = issueAuthToken({
      sub: accessRow.id,
      email: accessRow.email,
      name: accessRow.displayName,
      role: accessRow.role,
      authMethod: "TEST_CREDENTIALS",
      allowAllSites: accessRow.allowAllSites,
      allowedSites,
    });

    return reply.status(200).send({
      token,
      authMode: config.AUTH_MODE,
      user: {
        email: accessRow.email,
        name: accessRow.displayName,
        role: accessRow.role,
        authMethod: "TEST_CREDENTIALS",
        allowAllSites: accessRow.allowAllSites,
        allowedSites,
      },
    });
  });

  app.get("/api/v1/auth/me", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;
    return reply.status(200).send({
      user,
      modes: {
        callingMode: config.CALLING_MODE,
        notifyMode: config.NOTIFY_MODE,
        authMode: config.AUTH_MODE,
        mvpAllowAllSites: config.MVP_ALLOW_ALL_SITES,
      },
    });
  });

  // ---------------------------------------------------------------------------
  // 2. SITES & ROLE-BASED ACCESS CHECK (/site)
  // ---------------------------------------------------------------------------

  app.get("/api/v1/sites", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const sites = await prisma.site.findMany({ orderBy: { code: "asc" } });
    const enriched = await Promise.all(
      sites.map(async (s) => {
        const [guardCount, openAlertCount, totalSlots] = await Promise.all([
          prisma.personSiteTraining.count({ where: { siteId: s.id } }),
          prisma.siteAlert.count({ where: { siteCode: s.code, status: { not: "RESOLVED" } } }),
          prisma.shift.count({ where: { siteCode: s.code } }),
        ]);
        return {
          ...s,
          guardCount,
          openAlertCount,
          totalSlots,
          authorized: canAccessSite(user, s.code),
        };
      })
    );

    return reply.status(200).send(enriched);
  });

  app.get("/api/v1/sites/:siteCode/access", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { siteCode } = req.params as { siteCode: string };
    const code = siteCode.toUpperCase();
    const site = await prisma.site.findUnique({ where: { code } });
    if (!site) {
      return reply.status(404).send({ error: `Site ${code} not found.` });
    }

    const authorized = canAccessSite(user, code);
    if (!authorized) {
      return reply.status(403).send({
        authorized: false,
        error: `User ${user.email} is not authorized to access site ${code}.`,
      });
    }

    return reply.status(200).send({
      authorized: true,
      site,
      userRole: user.role,
      mvpAllowAllSites: config.MVP_ALLOW_ALL_SITES,
    });
  });

  // ---------------------------------------------------------------------------
  // 3. WEEKLY SITE SCHEDULE (7-Day Column Grid × Morning / Evening / Night)
  // ---------------------------------------------------------------------------

  app.get("/api/v1/sites/:siteCode/schedule", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { siteCode } = req.params as { siteCode: string };
    const code = siteCode.toUpperCase();
    if (!canAccessSite(user, code)) {
      return reply.status(403).send({ error: `Access denied for site ${code}.` });
    }

    const site = await prisma.site.findUnique({ where: { code } });
    if (!site) {
      return reply.status(404).send({ error: `Site ${code} not found.` });
    }

    const [shifts, trainedLinks, openAlertsCount, pendingApprovalsCount] = await Promise.all([
      prisma.shift.findMany({
        where: { siteCode: code },
        include: {
          assignedPerson: true,
          alert: true,
        },
        orderBy: [{ shiftDate: "asc" }, { shiftBand: "asc" }, { slotIndex: "asc" }],
      }),
      prisma.personSiteTraining.findMany({
        where: { siteId: site.id },
        include: {
          person: {
            include: { eligibilities: { include: { eligibility: true } } },
          },
        },
        orderBy: { person: { externalId: "asc" } },
      }),
      prisma.siteAlert.count({ where: { siteCode: code, status: { not: "RESOLVED" } } }),
      prisma.approvalQueue.count({ where: { status: "PENDING" } }),
    ]);

    const todayStr = formatLocalDate(new Date());
    const dayMap = new Map<
      string,
      {
        dateLabel: string;
        weekdayLabel: string;
        isToday: boolean;
        isPastDay: boolean;
        bands: Record<"MORNING" | "EVENING" | "NIGHT", Array<Record<string, unknown>>>;
      }
    >();

    for (const s of shifts) {
      const dateLabel = formatLocalDate(s.shiftDate);
      let dayEntry = dayMap.get(dateLabel);
      if (!dayEntry) {
        const weekdayLabel = s.shiftDate.toLocaleDateString("en-CA", {
          weekday: "short",
          month: "short",
          day: "numeric",
        });
        dayEntry = {
          dateLabel,
          weekdayLabel,
          isToday: dateLabel === todayStr,
          isPastDay: dateLabel < todayStr,
          bands: { MORNING: [], EVENING: [], NIGHT: [] },
        };
        dayMap.set(dateLabel, dayEntry);
      }

      const past = isShiftInPast(s);
      const uncovered = !s.assignedPersonId || s.status === "OPEN" || s.status === "DISPATCH_IN_PROGRESS" || s.status === "PENDING_DISPATCHER_APPROVAL";
      const canEdit = !past || user.role === "ADMIN";

      dayEntry.bands[s.shiftBand].push({
        id: s.id,
        externalId: s.externalId,
        siteCode: s.siteCode,
        shiftBand: s.shiftBand,
        slotIndex: s.slotIndex,
        timeWindow: s.timeWindow,
        durationHours: s.durationHours,
        equipmentType: s.equipmentType,
        payRateHourly: Number(s.payRateHourly),
        status: s.status,
        isPast: past,
        isUncovered: uncovered,
        canEdit,
        assignedGuard: s.assignedPerson
          ? {
              id: s.assignedPerson.id,
              externalId: s.assignedPerson.externalId,
              name: `${s.assignedPerson.firstName} ${s.assignedPerson.lastName}`,
              phone: s.assignedPerson.phone,
            }
          : null,
        alert: s.alert
          ? {
              id: s.alert.id,
              alertNumber: s.alert.alertNumber,
              status: s.alert.status,
              reason: s.alert.reason,
              aiStarted: Boolean(s.alert.aiWorkflowStartedAt),
            }
          : null,
      });
    }

    const guards = trainedLinks.map((t) => ({
      id: t.person.id,
      externalId: t.person.externalId,
      name: `${t.person.firstName} ${t.person.lastName}`,
      phone: t.person.phone,
      email: t.person.email,
      status: t.person.status,
      dncFlag: t.person.dncFlag,
      eligibilityCodes: t.person.eligibilities.map((e) => e.eligibility.code),
      totalShiftsCompleted: t.person.totalShiftsCompleted,
    }));

    return reply.status(200).send({
      site,
      userRole: user.role,
      modes: {
        callingMode: config.CALLING_MODE,
        notifyMode: config.NOTIFY_MODE,
      },
      summary: {
        totalGuards: guards.length,
        activeGuards: guards.filter((g) => !g.dncFlag && g.status === "ACTIVE").length,
        totalSlots: shifts.length,
        uncoveredSlots: shifts.filter((s) => !s.assignedPersonId).length,
        openAlerts: openAlertsCount,
        pendingApprovals: pendingApprovalsCount,
      },
      days: Array.from(dayMap.values()),
      guards,
    });
  });

  // ---------------------------------------------------------------------------
  // 4. SHIFT MUTATIONS (With Past-Shift Backdate RBAC Check)
  // ---------------------------------------------------------------------------

  app.post("/api/v1/shifts/:shiftId/call-off", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { shiftId } = req.params as { shiftId: string };
    const shift = await prisma.shift.findUnique({ where: { id: shiftId } });
    if (!shift) return reply.status(404).send({ error: "Shift not found." });
    if (!canAccessSite(user, shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    await prisma.shift.update({
      where: { id: shift.id },
      data: {
        assignedPersonId: null,
        status: "OPEN",
        version: { increment: 1 },
      },
    });

    const existingAlert = await prisma.siteAlert.findUnique({ where: { shiftId: shift.id } });
    let alert;
    if (existingAlert) {
      alert = await prisma.siteAlert.update({
        where: { id: existingAlert.id },
        data: {
          reason: "CALL_OFF",
          status: "OPEN",
          aiWorkflowStartedAt: null,
          resolvedBy: null,
          resolvedAt: null,
        },
      });
    } else {
      const maxRow = await prisma.siteAlert.aggregate({ _max: { alertNumber: true } });
      const nextNum = (maxRow._max.alertNumber ?? 0) + 1;
      alert = await prisma.siteAlert.create({
        data: {
          alertNumber: nextNum,
          shiftId: shift.id,
          siteCode: shift.siteCode,
          reason: "CALL_OFF",
          status: "OPEN",
        },
      });
    }

    logger.info({ shiftId: shift.id, alertNumber: alert.alertNumber, by: user.email }, "Shift marked as call-off and alert opened");
    return reply.status(200).send({ status: "CALL_OFF_LOGGED", shiftId: shift.id, alert });
  });

  app.post("/api/v1/shifts/:shiftId/assign", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { shiftId } = req.params as { shiftId: string };
    const parse = AssignGuardSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Valid personId is required." });
    }

    const shift = await prisma.shift.findUnique({ where: { id: shiftId } });
    if (!shift) return reply.status(404).send({ error: "Shift not found." });
    if (!canAccessSite(user, shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    const result = await confirmAndAssignShift({
      shiftId: shift.id,
      personId: parse.data.personId,
      user,
      confirmedVia: "MANUAL_OVERRIDE",
      notes: parse.data.notes,
    });

    return reply.status(200).send({ status: "ASSIGNED", ...result });
  });

  app.post("/api/v1/shifts/:shiftId/hours", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { shiftId } = req.params as { shiftId: string };
    const parse = UpdateHoursSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Invalid shift hours format (use HHMM).", details: parse.error.errors });
    }

    const shift = await prisma.shift.findUnique({ where: { id: shiftId } });
    if (!shift) return reply.status(404).send({ error: "Shift not found." });
    if (!canAccessSite(user, shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    const { startHour, endHour } = parse.data;
    const dateLabel = parse.data.dateLabel || formatLocalDate(shift.shiftDate);
    const [yr, mo, dy] = dateLabel.split("-").map(Number) as [number, number, number];
    const baseDate = new Date(yr, mo - 1, dy, 0, 0, 0, 0);
    const sh = Number(startHour.slice(0, 2));
    const sm = Number(startHour.slice(2, 4));
    const eh = Number(endHour.slice(0, 2));
    const em = Number(endHour.slice(2, 4));

    const startTime = new Date(baseDate);
    startTime.setHours(sh, sm, 0, 0);

    let durationHours = parse.data.durationHours;
    if (!durationHours) {
      const startMins = sh * 60 + sm;
      let endMins = eh * 60 + em;
      if (endMins <= startMins) endMins += 24 * 60;
      durationHours = Number(((endMins - startMins) / 60).toFixed(2));
    }
    const endTime = new Date(startTime.getTime() + durationHours * 3600 * 1000);
    const timeWindow = `${dateLabel} ${startHour}-${endHour}`;

    const updated = await prisma.shift.update({
      where: { id: shift.id },
      data: {
        shiftDate: baseDate,
        startTime,
        endTime,
        durationHours,
        timeWindow,
        version: { increment: 1 },
      },
    });

    return reply.status(200).send(updated);
  });

  // ---------------------------------------------------------------------------
  // 4B. OPEN SHIFTS TABLE & STRUCTURED PER-SHIFT OUTREACH BREAKDOWN
  // ---------------------------------------------------------------------------

  app.get("/api/v1/open-shifts", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const query = req.query as { site?: string; band?: string; status?: string };
    const siteFilter = query.site && query.site !== "ALL" ? query.site.toUpperCase() : undefined;
    const bandFilter = query.band && query.band !== "ALL" ? query.band.toUpperCase() : undefined;
    const statusFilter = query.status && query.status !== "ALL" ? query.status.toUpperCase() : undefined;

    if (siteFilter && !canAccessSite(user, siteFilter)) {
      return reply.status(403).send({ error: `Access denied for site ${siteFilter}.` });
    }

    const openShifts = await prisma.shift.findMany({
      where: {
        status: statusFilter
          ? (statusFilter as "OPEN" | "DISPATCH_IN_PROGRESS" | "PENDING_DISPATCHER_APPROVAL")
          : { in: ["OPEN", "DISPATCH_IN_PROGRESS", "PENDING_DISPATCHER_APPROVAL"] },
        ...(siteFilter ? { siteCode: siteFilter } : {}),
        ...(bandFilter ? { shiftBand: bandFilter as "MORNING" | "EVENING" | "NIGHT" } : {}),
      },
      include: {
        site: true,
        alert: true,
        callLogs: {
          select: { id: true, status: true, outcome: true },
        },
      },
      orderBy: [{ shiftDate: "asc" }, { shiftBand: "asc" }, { slotIndex: "asc" }],
    });

    const filtered = openShifts
      .filter((s) => canAccessSite(user, s.siteCode))
      .map((s) => {
        const called = s.callLogs.filter((c) => c.status !== "SCHEDULED");
        const yesCount = called.filter((c) => c.outcome === "TENTATIVE_ACCEPT").length;
        const noCount = called.filter((c) => c.outcome === "DECLINE").length;
        const didntPickCount = called.filter((c) => c.outcome === "NO_ANSWER" || c.outcome === "VOICEMAIL_LEFT").length;
        const callingNowCount = called.filter((c) => c.status === "IN_PROGRESS" || c.status === "RINGING" || c.status === "INITIATED").length;
        const queuedCount = s.callLogs.filter((c) => c.status === "SCHEDULED").length;

        return {
          id: s.id,
          externalId: s.externalId,
          siteCode: s.siteCode,
          siteName: s.site.name,
          siteColorBg: s.site.colorBg,
          siteColorText: s.site.colorText,
          siteColorBorder: s.site.colorBorder,
          shiftBand: s.shiftBand,
          slotIndex: s.slotIndex,
          dateLabel: formatLocalDate(s.shiftDate),
          timeWindow: s.timeWindow,
          durationHours: s.durationHours,
          equipmentType: s.equipmentType,
          payRateHourly: Number(s.payRateHourly),
          status: s.status,
          isPast: isShiftInPast(s),
          alertId: s.alert?.id ?? null,
          alertNumber: s.alert?.alertNumber ?? null,
          aiStarted: Boolean(s.alert?.aiWorkflowStartedAt || s.callLogs.length > 0),
          counts: {
            totalCalled: called.length,
            yesCount,
            noCount,
            didntPickCount,
            callingNowCount,
            queuedCount,
          },
        };
      });

    return reply.status(200).send(filtered);
  });

  app.get("/api/v1/shifts/:shiftId/outreach", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { shiftId } = req.params as { shiftId: string };
    const shift = await prisma.shift.findFirst({
      where: { OR: [{ id: shiftId }, { externalId: shiftId }] },
      include: {
        site: true,
        alert: true,
        assignedPerson: true,
        callLogs: {
          include: {
            person: { include: { eligibilities: { include: { eligibility: true } } } },
            approval: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!shift) return reply.status(404).send({ error: "Shift not found." });
    if (!canAccessSite(user, shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const trainedLinks = await prisma.personSiteTraining.findMany({
      where: {
        siteId: shift.site.id,
        person: { status: "ACTIVE", dncFlag: false },
      },
      include: {
        person: { include: { eligibilities: { include: { eligibility: true } } } },
      },
      orderBy: { person: { externalId: "asc" } },
    });

    const formatLogItem = (c: (typeof shift.callLogs)[number]) => ({
      callLogId: c.id,
      source: c.source,
      guardId: c.person.id,
      guardExternalId: c.person.externalId,
      guardName: `${c.person.firstName} ${c.person.lastName}`,
      phone: c.person.phone,
      email: c.person.email,
      eligibilityCodes: c.person.eligibilities.map((e) => e.eligibility.code),
      status: c.status,
      outcomeCode: c.outcome,
      outcomeLabel: formatOutcomeLabel(c.outcome, c.status),
      durationSeconds: c.durationSeconds,
      summary: c.summary,
      transcript: c.transcript,
      timestamp: formatLocalTs(c.endedAt || c.startedAt || c.createdAt),
      approvalId: c.approval?.status === "PENDING" ? c.approval.id : null,
      approvalStatus: c.approval?.status ?? null,
    });

    const calledLogs = shift.callLogs.filter((c) => c.status !== "SCHEDULED");
    const yesSection = calledLogs.filter((c) => c.outcome === "TENTATIVE_ACCEPT").map(formatLogItem);
    const noSection = calledLogs.filter((c) => c.outcome === "DECLINE").map(formatLogItem);
    const didntPickSection = calledLogs
      .filter((c) => c.outcome === "NO_ANSWER" || c.outcome === "VOICEMAIL_LEFT" || c.status === "NO_ANSWER" || c.status === "VOICEMAIL")
      .map(formatLogItem);
    const callingNowSection = calledLogs
      .filter((c) => c.status === "IN_PROGRESS" || c.status === "RINGING" || c.status === "INITIATED")
      .map(formatLogItem);

    const calledPersonIds = new Set(calledLogs.map((c) => c.personId));
    const scheduledIds = new Set(shift.callLogs.filter((c) => c.status === "SCHEDULED").map((c) => c.personId));

    const notYetCalledSection = trainedLinks
      .filter((t) => !calledPersonIds.has(t.person.id))
      .map((t) => ({
        guardId: t.person.id,
        guardExternalId: t.person.externalId,
        guardName: `${t.person.firstName} ${t.person.lastName}`,
        phone: t.person.phone,
        eligibilityCodes: t.person.eligibilities.map((e) => e.eligibility.code),
        queuedState: scheduledIds.has(t.person.id) ? "Queued" : "Ready",
      }));

    return reply.status(200).send({
      shift: {
        id: shift.id,
        externalId: shift.externalId,
        siteCode: shift.siteCode,
        siteName: shift.site.name,
        shiftBand: shift.shiftBand,
        slotIndex: shift.slotIndex,
        timeWindow: shift.timeWindow,
        durationHours: shift.durationHours,
        payRateHourly: Number(shift.payRateHourly),
        status: shift.status,
        isPast: isShiftInPast(shift),
        alertId: shift.alert?.id ?? null,
        alertNumber: shift.alert?.alertNumber ?? null,
        aiStarted: Boolean(shift.alert?.aiWorkflowStartedAt || shift.callLogs.length > 0),
        assignedGuard: shift.assignedPerson
          ? {
              id: shift.assignedPerson.id,
              externalId: shift.assignedPerson.externalId,
              name: `${shift.assignedPerson.firstName} ${shift.assignedPerson.lastName}`,
              phone: shift.assignedPerson.phone,
            }
          : null,
      },
      counts: {
        totalCalled: calledLogs.length,
        yes: yesSection.length,
        no: noSection.length,
        didntPick: didntPickSection.length,
        callingNow: callingNowSection.length,
        notYetCalled: notYetCalledSection.length,
      },
      yesSection,
      noSection,
      didntPickSection,
      callingNowSection,
      notYetCalledSection,
    });
  });

  app.post("/api/v1/shifts/:shiftId/start-ai", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { shiftId } = req.params as { shiftId: string };
    const shift = await prisma.shift.findFirst({
      where: { OR: [{ id: shiftId }, { externalId: shiftId }] },
      include: { alert: true },
    });
    if (!shift) return reply.status(404).send({ error: "Shift not found." });
    if (!canAccessSite(user, shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    let alertId = shift.alert?.id;
    if (!alertId) {
      const maxRow = await prisma.siteAlert.aggregate({ _max: { alertNumber: true } });
      const createdAlert = await prisma.siteAlert.create({
        data: {
          alertNumber: (maxRow._max.alertNumber ?? 0) + 1,
          shiftId: shift.id,
          siteCode: shift.siteCode,
          reason: "UNCOVERED_SLOT",
          status: "OPEN",
        },
      });
      alertId = createdAlert.id;
    }

    try {
      const result = await startAiOutreachForAlert(alertId);
      return reply.status(200).send(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to start AI outreach";
      return reply.status(400).send({ error: msg });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. ALERTS VIEW & COLLAPSIBLE OUTREACH TREE (/alerts)
  // ---------------------------------------------------------------------------

  app.get("/api/v1/sites/:siteCode/alerts", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { siteCode } = req.params as { siteCode: string };
    const code = siteCode.toUpperCase();
    if (!canAccessSite(user, code)) {
      return reply.status(403).send({ error: `Access denied for site ${code}.` });
    }

    const site = await prisma.site.findUnique({ where: { code } });
    if (!site) return reply.status(404).send({ error: `Site ${code} not found.` });

    const [alerts, trainedLinks] = await Promise.all([
      prisma.siteAlert.findMany({
        where: { siteCode: code },
        include: {
          shift: {
            include: {
              assignedPerson: true,
              callLogs: {
                include: {
                  person: { include: { eligibilities: { include: { eligibility: true } } } },
                  approval: true,
                },
                orderBy: [{ createdAt: "asc" }],
              },
            },
          },
        },
        orderBy: [{ status: "asc" }, { alertNumber: "asc" }],
      }),
      prisma.personSiteTraining.findMany({
        where: { siteId: site.id },
        include: {
          person: { include: { eligibilities: { include: { eligibility: true } } } },
        },
        orderBy: { person: { externalId: "asc" } },
      }),
    ]);

    const activeGuards = trainedLinks
      .map((t) => ({
        id: t.person.id,
        externalId: t.person.externalId,
        name: `${t.person.firstName} ${t.person.lastName}`,
        phone: t.person.phone,
        dncFlag: t.person.dncFlag,
        status: t.person.status,
        eligibilityCodes: t.person.eligibilities.map((e) => e.eligibility.code),
      }))
      .filter((g) => !g.dncFlag && g.status === "ACTIVE");

    const formattedAlerts = alerts.map((a) => {
      const shift = a.shift;
      const aiStarted = Boolean(a.aiWorkflowStartedAt);
      const hasAnyLogs = shift.callLogs.length > 0;
      const treeVisible = aiStarted || hasAnyLogs;

      const contacted = treeVisible
        ? shift.callLogs
            .filter((c) => c.status !== "SCHEDULED")
            .map((c) => ({
              callLogId: c.id,
              source: c.source,
              guardId: c.person.id,
              guardExternalId: c.person.externalId,
              guardName: `${c.person.firstName} ${c.person.lastName}`,
              phone: c.person.phone,
              eligibilityCodes: c.person.eligibilities.map((e) => e.eligibility.code),
              status: c.status,
              outcomeCode: c.outcome,
              outcomeLabel: formatOutcomeLabel(c.outcome, c.status),
              durationSeconds: c.durationSeconds,
              transcript: c.transcript,
              summary: c.summary,
              timestamp: formatLocalTs(c.endedAt || c.startedAt || c.createdAt),
              approvalId: c.approval?.status === "PENDING" ? c.approval.id : null,
              approvalStatus: c.approval?.status ?? null,
            }))
        : [];

      const contactedIds = new Set(contacted.map((c) => c.guardId));

      const scheduledQueued = treeVisible
        ? shift.callLogs
            .filter((c) => c.status === "SCHEDULED" && !contactedIds.has(c.personId))
            .map((c) => ({
              guardId: c.person.id,
              guardExternalId: c.person.externalId,
              guardName: `${c.person.firstName} ${c.person.lastName}`,
              phone: c.person.phone,
              eligibilityCodes: c.person.eligibilities.map((e) => e.eligibility.code),
              queuedState: "Queued",
            }))
        : [];

      const scheduledIds = new Set(scheduledQueued.map((q) => q.guardId));
      const remainingUnqueued = treeVisible
        ? activeGuards
            .filter((g) => !contactedIds.has(g.id) && !scheduledIds.has(g.id))
            .map((g) => ({
              guardId: g.id,
              guardExternalId: g.externalId,
              guardName: g.name,
              phone: g.phone,
              eligibilityCodes: g.eligibilityCodes,
              queuedState: "Not Queued",
            }))
        : [];

      const notYetContacted = [...scheduledQueued, ...remainingUnqueued];

      return {
        id: a.id,
        alertNumber: a.alertNumber,
        siteCode: a.siteCode,
        reason: a.reason,
        status: a.status,
        aiStarted,
        aiWorkflowStartedAt: a.aiWorkflowStartedAt ? formatLocalTs(a.aiWorkflowStartedAt) : null,
        resolvedBy: a.resolvedBy,
        resolvedAt: a.resolvedAt ? formatLocalTs(a.resolvedAt) : null,
        shift: {
          id: shift.id,
          externalId: shift.externalId,
          shiftBand: shift.shiftBand,
          slotIndex: shift.slotIndex,
          timeWindow: shift.timeWindow,
          payRateHourly: Number(shift.payRateHourly),
          durationHours: shift.durationHours,
          equipmentType: shift.equipmentType,
          status: shift.status,
          isPast: isShiftInPast(shift),
          assignedGuard: shift.assignedPerson
            ? {
                id: shift.assignedPerson.id,
                externalId: shift.assignedPerson.externalId,
                name: `${shift.assignedPerson.firstName} ${shift.assignedPerson.lastName}`,
                phone: shift.assignedPerson.phone,
              }
            : null,
        },
        tree: {
          populated: treeVisible,
          contactedCount: contacted.length,
          notYetContactedCount: notYetContacted.length,
          acceptedCount: contacted.filter((c) => c.outcomeCode === "TENTATIVE_ACCEPT").length,
          declinedCount: contacted.filter((c) => c.outcomeCode === "DECLINE").length,
          noAnswerCount: contacted.filter((c) => c.outcomeCode === "NO_ANSWER" || c.outcomeCode === "VOICEMAIL_LEFT").length,
          callingNowCount: contacted.filter((c) => c.status === "IN_PROGRESS" || c.status === "RINGING").length,
          contacted,
          notYetContacted,
        },
      };
    });

    return reply.status(200).send({
      site,
      callingMode: config.CALLING_MODE,
      notifyMode: config.NOTIFY_MODE,
      counts: {
        total: formattedAlerts.length,
        active: formattedAlerts.filter((a) => a.status !== "RESOLVED").length,
        aiCalling: formattedAlerts.filter((a) => a.status === "AI_CALLING").length,
        awaitingConfirmation: formattedAlerts.filter((a) => a.status === "AWAITING_CONFIRMATION").length,
        resolved: formattedAlerts.filter((a) => a.status === "RESOLVED").length,
      },
      alerts: formattedAlerts,
      availableGuards: activeGuards,
    });
  });

  app.post("/api/v1/alerts/:alertId/start-ai", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { alertId } = req.params as { alertId: string };
    const alert = await prisma.siteAlert.findUnique({ where: { id: alertId }, include: { shift: true } });
    if (!alert) return reply.status(404).send({ error: "Alert not found." });
    if (!canAccessSite(user, alert.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, alert.shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    try {
      const result = await startAiOutreachForAlert(alert.id);
      return reply.status(200).send(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to start AI outreach";
      return reply.status(400).send({ error: msg });
    }
  });

  app.post("/api/v1/alerts/:alertId/stop-ai", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { alertId } = req.params as { alertId: string };
    const alert = await prisma.siteAlert.findUnique({ where: { id: alertId }, include: { shift: true } });
    if (!alert) return reply.status(404).send({ error: "Alert not found." });
    if (!canAccessSite(user, alert.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    await cancelAiOutreachForShift(alert.shiftId);
    if (alert.status === "AI_CALLING") {
      await prisma.siteAlert.update({ where: { id: alert.id }, data: { status: "OPEN" } });
    }
    return reply.status(200).send({ status: "AI_STOPPED", alertId: alert.id });
  });

  app.post("/api/v1/alerts/:alertId/manual-call", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { alertId } = req.params as { alertId: string };
    const parse = ManualCallSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Invalid manual call payload.", details: parse.error.errors });
    }

    const alert = await prisma.siteAlert.findUnique({ where: { id: alertId }, include: { shift: true } });
    if (!alert) return reply.status(404).send({ error: "Alert not found." });
    if (!canAccessSite(user, alert.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, alert.shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    const person = await prisma.person.findUnique({ where: { id: parse.data.personId } });
    if (!person) return reply.status(404).send({ error: "Guard not found." });

    const now = new Date();
    const dbOutcome = toDbCallOutcome(parse.data.outcome);
    const callStatus =
      dbOutcome === "NO_ANSWER" ? "NO_ANSWER" : dbOutcome === "VOICEMAIL_LEFT" ? "VOICEMAIL" : "COMPLETED";

    const manualLog = await prisma.callLog.create({
      data: {
        shiftId: alert.shiftId,
        personId: person.id,
        retellCallId: `manual_call_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        source: "MANUAL",
        direction: "OUTBOUND",
        status: callStatus,
        outcome: dbOutcome,
        startedAt: now,
        endedAt: now,
        durationSeconds: 45,
        summary:
          parse.data.notes ||
          `Manual call by ${user.name} (${user.role}) to ${person.firstName} ${person.lastName}: ${formatOutcomeLabel(dbOutcome, callStatus)}.`,
        transcript: `[Manual Dispatcher Call by ${user.name}] Contacted ${person.firstName} ${person.lastName} (${person.phone}) for ${alert.shift.externalId}. Logged outcome: ${formatOutcomeLabel(dbOutcome, callStatus)}. ${parse.data.notes || ""}`,
      },
    });

    if (parse.data.outcome === "TENTATIVE_ACCEPT") {
      if (parse.data.autoConfirm) {
        const assigned = await confirmAndAssignShift({
          shiftId: alert.shiftId,
          personId: person.id,
          user,
          confirmedVia: "MANUAL_OVERRIDE",
          notes: parse.data.notes,
        });
        return reply.status(200).send({ status: "CONFIRMED", callLogId: manualLog.id, ...assigned });
      }

      const appr = await prisma.approvalQueue.create({
        data: {
          callLogId: manualLog.id,
          shiftId: alert.shiftId,
          personId: person.id,
          status: "PENDING",
          expiresAt: new Date(Date.now() + 20 * 60 * 1000),
        },
      });
      await prisma.siteAlert.update({
        where: { id: alert.id },
        data: { status: "AWAITING_CONFIRMATION" },
      });
      await prisma.shift.update({
        where: { id: alert.shiftId },
        data: { status: "PENDING_DISPATCHER_APPROVAL" },
      });
      return reply.status(200).send({ status: "LOGGED_PENDING_APPROVAL", callLogId: manualLog.id, approvalId: appr.id });
    }

    return reply.status(200).send({ status: "MANUAL_CALL_LOGGED", callLogId: manualLog.id });
  });

  app.post("/api/v1/alerts/:alertId/manual-assign", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { alertId } = req.params as { alertId: string };
    const parse = AssignGuardSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Valid personId is required." });
    }

    const alert = await prisma.siteAlert.findUnique({ where: { id: alertId }, include: { shift: true } });
    if (!alert) return reply.status(404).send({ error: "Alert not found." });
    if (!canAccessSite(user, alert.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, alert.shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    const result = await confirmAndAssignShift({
      shiftId: alert.shiftId,
      personId: parse.data.personId,
      user,
      confirmedVia: "MANUAL_OVERRIDE",
      notes: parse.data.notes,
    });

    return reply.status(200).send({ status: "ASSIGNED", alertId: alert.id, ...result });
  });

  // ---------------------------------------------------------------------------
  // 6. APPROVAL QUEUE (/queue) & CONFIRMATION HANDOFF (Teams + Outlook)
  // ---------------------------------------------------------------------------

  app.get("/api/v1/approvals", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const approvals = await prisma.approvalQueue.findMany({
      include: {
        shift: { include: { site: true, alert: true } },
        person: true,
        callLog: true,
      },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    });

    const formatted = approvals
      .filter((a) => canAccessSite(user, a.shift.siteCode))
      .map((a) => ({
        id: a.id,
        status: a.status,
        callLogId: a.callLogId,
        shiftId: a.shiftId,
        personId: a.personId,
        dispatcherName: a.dispatcherName,
        dispatcherId: a.dispatcherId,
        actionTimestamp: a.actionTimestamp ? formatLocalTs(a.actionTimestamp) : null,
        expiresAt: formatLocalTs(a.expiresAt),
        shift: {
          id: a.shift.id,
          externalId: a.shift.externalId,
          siteCode: a.shift.siteCode,
          siteName: a.shift.site.name,
          shiftBand: a.shift.shiftBand,
          timeWindow: a.shift.timeWindow,
          payRateHourly: Number(a.shift.payRateHourly),
          isPast: isShiftInPast(a.shift),
          alertNumber: a.shift.alert?.alertNumber ?? null,
        },
        person: {
          id: a.person.id,
          externalId: a.person.externalId,
          name: `${a.person.firstName} ${a.person.lastName}`,
          phone: a.person.phone,
          email: a.person.email,
        },
        callLog: {
          id: a.callLog.id,
          source: a.callLog.source,
          summary: a.callLog.summary,
          transcript: a.callLog.transcript,
          durationSeconds: a.callLog.durationSeconds,
        },
      }));

    return reply.status(200).send(formatted);
  });

  app.post("/api/v1/approvals/action", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const parse = ApprovalActionSchema.safeParse(req.body);
    if (!parse.success) {
      return reply.status(400).send({ error: "Invalid approval action payload.", details: parse.error.errors });
    }

    const { action, approvalQueueId, notes } = parse.data;
    const approval = await prisma.approvalQueue.findUnique({
      where: { id: approvalQueueId },
      include: { shift: true },
    });
    if (!approval) return reply.status(404).send({ error: "Approval record not found." });
    if (!canAccessSite(user, approval.shift.siteCode)) return reply.status(403).send({ error: "Site access denied." });

    const perm = assertCanModifyShift(user, approval.shift);
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason, code: "PAST_SHIFT_ADMIN_ONLY" });
    }

    if (action === "APPROVE") {
      const result = await confirmAndAssignShift({
        shiftId: approval.shiftId,
        personId: approval.personId,
        user,
        confirmedVia: "AI_APPROVAL",
        approvalQueueId: approval.id,
        notes,
      });
      return reply.status(200).send({ status: "APPROVED", dispatcherName: user.name, ...result });
    }

    const now = new Date();
    await prisma.approvalQueue.update({
      where: { id: approval.id },
      data: {
        status: "DECLINED",
        dispatcherId: user.email,
        dispatcherName: user.name,
        dispatcherNotes: notes ?? null,
        actionTimestamp: now,
      },
    });

    await prisma.shift.update({
      where: { id: approval.shiftId },
      data: { status: "OPEN" },
    });

    await prisma.siteAlert.updateMany({
      where: { shiftId: approval.shiftId, status: { not: "RESOLVED" } },
      data: { status: "OPEN" },
    });

    return reply.status(200).send({ status: "DECLINED", dispatcherName: user.name });
  });

  // ---------------------------------------------------------------------------
  // 7. LIVE 5-LINE STATUS, DRY-RUN NOTIFICATIONS & ADMIN DEMO RESET
  // ---------------------------------------------------------------------------

  app.get("/api/v1/lines", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;
    const status = await linePoolService.getLinesStatus();
    return reply.status(200).send(status);
  });

  app.get("/api/v1/notifications", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;
    const logs = await prisma.notificationLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    return reply.status(200).send(
      logs.map((l) => ({
        ...l,
        createdAt: formatLocalTs(l.createdAt),
      }))
    );
  });

  app.post("/api/v1/guards/:id/toggle-dnc", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;

    const { id } = req.params as { id: string };
    const person = await prisma.person.findFirst({ where: { OR: [{ id }, { externalId: id }] } });
    if (!person) return reply.status(404).send({ error: "Guard not found." });

    const nextDnc = !person.dncFlag;
    const updated = await prisma.person.update({
      where: { id: person.id },
      data: {
        dncFlag: nextDnc,
        status: nextDnc ? "DNC_DO_NOT_CALL" : "ACTIVE",
        dncTimestamp: nextDnc ? new Date() : null,
      },
    });
    return reply.status(200).send(updated);
  });

  app.post("/api/v1/admin/reset-mvp-demo", async (req, reply) => {
    const user = requireAuth(req, reply);
    if (!user) return;
    if (user.role !== "ADMIN") {
      return reply.status(403).send({ error: "Only an ADMIN can reset the MVP sandbox dataset." });
    }
    await ensureDatabaseSchemaAndSeed(true);
    return reply.status(200).send({ status: "RESET_COMPLETE", message: "1-site / 30-guard MVP sandbox reset." });
  });
};
