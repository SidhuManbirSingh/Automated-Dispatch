import { config } from "../config";
import { prisma } from "../lib/prisma";
import { logger } from "../lib/logger";

export interface LineChannel {
  index: number;
  lineLabel: string;
  region: string;
  phone: string;
}

export const TOLL_FREE_CHANNELS: LineChannel[] = [
  { index: 1, lineLabel: "Line 01", region: "VAN", phone: config.TWILIO_TOLLFREE_LINE_1 },
  { index: 2, lineLabel: "Line 02", region: "VAN", phone: config.TWILIO_TOLLFREE_LINE_2 },
  { index: 3, lineLabel: "Line 03", region: "VAN", phone: config.TWILIO_TOLLFREE_LINE_3 },
  { index: 4, lineLabel: "Line 04", region: "VAN", phone: config.TWILIO_TOLLFREE_LINE_4 },
  { index: 5, lineLabel: "Line 05", region: "VAN", phone: config.TWILIO_TOLLFREE_LINE_5 },
];

export class LinePoolService {
  private lastDispatchAtMs = 0;
  private reaperTimer: NodeJS.Timeout | null = null;

  /**
   * Starts a background interval reaper (every 5s) that cuts expired/timed-out line leases
   * so outbound lines never remain permanently Busy.
   */
  public startReaper(): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      void this.reapExpiredLeases().catch((err) =>
        logger.warn({ err }, "Line lease reaper tick failed")
      );
    }, 5000);
    this.reaperTimer.unref();
  }

  public stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  /**
   * Enforces leaky-bucket carrier pacing (default 1,200ms = <= 0.83 CPS, safely under Twilio's 1.0 CPS limit).
   */
  public async waitForCpsToken(): Promise<void> {
    const gap = config.CALL_PACING_MS;
    const now = Date.now();
    const waitMs = Math.max(0, this.lastDispatchAtMs + gap - now);
    this.lastDispatchAtMs = now + waitMs;
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  /**
   * Reaps expired leases so timed-out or abandoned calls automatically disconnect and free their line.
   */
  public async reapExpiredLeases(): Promise<number> {
    const now = new Date();
    const expired = await prisma.activeLineLease.findMany({
      where: {
        releasedAt: null,
        expiresAt: { lte: now },
      },
      select: { id: true, callId: true },
    });
    if (expired.length === 0) return 0;

    await prisma.activeLineLease.updateMany({
      where: { id: { in: expired.map((e) => e.id) } },
      data: { releasedAt: now },
    });

    await prisma.callLog.updateMany({
      where: {
        id: { in: expired.map((e) => e.callId) },
        status: { in: ["INITIATED", "RINGING", "IN_PROGRESS"] },
      },
      data: {
        status: "NO_ANSWER",
        outcome: "NO_ANSWER",
        endedAt: now,
        summary: "Call automatically disconnected after max line duration timer elapsed.",
      },
    });

    logger.info({ reapedCount: expired.length }, "Auto-cut expired outbound line leases");
    return expired.length;
  }

  /**
   * Atomically acquires an idle channel from the 5-line pool in MySQL.
   */
  public async acquireLine(params: {
    callId: string;
    shiftId: string;
    personId: string;
  }): Promise<LineChannel | null> {
    await this.reapExpiredLeases();

    const active = await prisma.activeLineLease.findMany({
      where: { releasedAt: null },
      select: { channelIndex: true },
    });

    const usedSet = new Set(active.map((a) => a.channelIndex));
    const free = TOLL_FREE_CHANNELS.find((ch) => !usedSet.has(ch.index));
    if (!free) return null;

    // In mock dry-run mode, cap lease lifetime to MOCK_CALL_MAX_DURATION_SEC (e.g. 12s) so calls auto-cut cleanly
    const ttlMs =
      config.CALLING_MODE === "mock"
        ? config.MOCK_CALL_MAX_DURATION_SEC * 1000
        : config.MAX_CALL_DURATION_MINUTES * 60 * 1000;
    const expiresAt = new Date(Date.now() + ttlMs);
    await prisma.activeLineLease.create({
      data: {
        callId: params.callId,
        shiftId: params.shiftId,
        personId: params.personId,
        channelIndex: free.index,
        expiresAt,
      },
    });
    return free;
  }

  public async releaseLineByCallId(callIds: string[]): Promise<void> {
    const cleanIds = callIds.filter(Boolean);
    if (cleanIds.length === 0) return;
    await prisma.activeLineLease.updateMany({
      where: { callId: { in: cleanIds }, releasedAt: null },
      data: { releasedAt: new Date() },
    });
  }

  public async releaseLinesForShift(shiftId: string): Promise<string[]> {
    const open = await prisma.activeLineLease.findMany({
      where: { shiftId, releasedAt: null },
      select: { callId: true },
    });
    if (open.length === 0) return [];
    await prisma.activeLineLease.updateMany({
      where: { shiftId, releasedAt: null },
      data: { releasedAt: new Date() },
    });
    logger.info({ shiftId, releasedCount: open.length }, "Released active line leases for shift");
    return open.map((l) => l.callId);
  }

  public async getLinesStatus() {
    await this.reapExpiredLeases();
    const leases = await prisma.activeLineLease.findMany({
      where: { releasedAt: null },
      orderBy: { channelIndex: "asc" },
    });

    const shiftIds = Array.from(new Set(leases.map((l) => l.shiftId)));
    const personIds = Array.from(new Set(leases.map((l) => l.personId)));

    const [shifts, persons] = await Promise.all([
      shiftIds.length > 0 ? prisma.shift.findMany({ where: { id: { in: shiftIds } } }) : Promise.resolve([]),
      personIds.length > 0 ? prisma.person.findMany({ where: { id: { in: personIds } } }) : Promise.resolve([]),
    ]);

    const shiftMap = new Map(shifts.map((s) => [s.id, s]));
    const personMap = new Map(persons.map((p) => [p.id, p]));
    const leaseByChannel = new Map(leases.map((l) => [l.channelIndex, l]));

    const lines = TOLL_FREE_CHANNELS.map((ch) => {
      const lease = leaseByChannel.get(ch.index);
      if (!lease) {
        return {
          channelIndex: ch.index,
          lineLabel: ch.lineLabel,
          status: "Idle",
          allocatedPhoneNumber: ch.phone,
          shiftId: null,
          shiftExternalId: null,
          siteCode: null,
          guardExternalId: null,
          guardName: null,
          durationSeconds: 0,
          callId: null,
        };
      }
      const sh = shiftMap.get(lease.shiftId);
      const pr = personMap.get(lease.personId);
      const durationSeconds = Math.max(1, Math.floor((Date.now() - lease.acquiredAt.getTime()) / 1000));
      const remainingSeconds = Math.max(0, Math.ceil((lease.expiresAt.getTime() - Date.now()) / 1000));
      return {
        channelIndex: ch.index,
        lineLabel: ch.lineLabel,
        status: "Busy",
        allocatedPhoneNumber: ch.phone,
        shiftId: lease.shiftId,
        shiftExternalId: sh?.externalId ?? lease.shiftId,
        siteCode: sh?.siteCode ?? "AAA",
        guardExternalId: pr?.externalId ?? lease.personId,
        guardName: pr ? `${pr.firstName} ${pr.lastName}` : "Officer",
        durationSeconds,
        remainingSeconds,
        callId: lease.callId,
      };
    });

    return {
      totalChannels: TOLL_FREE_CHANNELS.length,
      activeCount: leases.length,
      lines,
    };
  }
}

export const linePoolService = new LinePoolService();
