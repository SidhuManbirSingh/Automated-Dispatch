import { config } from "../config";
import { logger } from "./logger";
import { prisma } from "./prisma";

export const MVP_SITE = {
  code: "AAA",
  name: "Vancouver Harbour Terminal, Gate B",
  region: "Vancouver",
  colorBg: "#e0f2fe",
  colorText: "#0369a1",
  colorBorder: "#bae6fd",
};

export const ALL_REFERENCE_SITES = [
  MVP_SITE,
  { code: "BBB", name: "Surrey Civic Plaza, Security Desk", region: "Surrey", colorBg: "#d1fae5", colorText: "#065f46", colorBorder: "#a7f3d0" },
  { code: "CCC", name: "Victoria Inner Harbour Dock", region: "Victoria", colorBg: "#ede9fe", colorText: "#5b21b6", colorBorder: "#ddd6fe" },
  { code: "DDD", name: "Kelowna Regional Health Campus", region: "Kelowna", colorBg: "#fef3c7", colorText: "#92400e", colorBorder: "#fde68a" },
  { code: "EEE", name: "Burnaby Corporate Campus, Tower A", region: "Burnaby", colorBg: "#ffe4e6", colorText: "#9f1239", colorBorder: "#fecdd3" },
  { code: "FFF", name: "New Westminster Transit Concierge", region: "New Westminster", colorBg: "#e2e8f0", colorText: "#1e293b", colorBorder: "#cbd5e1" },
];

const FIRST_NAMES = [
  "Manbir", "Elena", "David", "Claire", "Robert", "Priya", "Hannah", "Lucas",
  "Nathan", "Sofia", "Ethan", "Maya", "Owen", "Chloe", "Liam", "Zoe",
  "Caleb", "Nora", "Daniel", "Grace", "Noah", "Amara", "Isaac", "Leah",
  "Aarav", "Tessa", "Jordan", "Kiran", "Devon", "Marcus",
];

const LAST_NAMES = [
  "Singh", "Reyes", "Chen", "Bennett", "Kowalski", "Nair", "Morales", "Patel",
  "Brooks", "Kim", "Gill", "Fraser", "Dhillon", "Mercer", "Nguyen", "Bains",
  "Foster", "Kaur", "Reid", "Campbell", "Sidhu", "Hussain", "Grewal", "Park",
  "Sandhu", "Wallace", "Grant", "Virk", "Alvarez", "Vance",
];

const ELIG_POOLS = [
  ["ST", "OFA1", "OFA2"],
  ["ST", "OFA1"],
  ["ST", "OFA2"],
  ["ST", "OFA1"],
  ["OFA1", "OFA2"],
];

const DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS Person (
    id VARCHAR(36) PRIMARY KEY,
    externalId VARCHAR(64) NOT NULL UNIQUE,
    firstName VARCHAR(128) NOT NULL,
    lastName VARCHAR(128) NOT NULL,
    phone VARCHAR(32) NOT NULL UNIQUE,
    email VARCHAR(255) NOT NULL UNIQUE,
    region VARCHAR(32) NOT NULL,
    equipmentTypes JSON NOT NULL,
    status ENUM('ACTIVE', 'INACTIVE', 'SUSPENDED', 'DNC_DO_NOT_CALL') NOT NULL DEFAULT 'ACTIVE',
    dncFlag BOOLEAN NOT NULL DEFAULT FALSE,
    dncReason VARCHAR(255) NULL,
    dncTimestamp DATETIME NULL,
    preferredContactStart VARCHAR(16) NULL,
    preferredContactEnd VARCHAR(16) NULL,
    timezone VARCHAR(64) NOT NULL DEFAULT 'America/Vancouver',
    reliabilityScore DOUBLE NOT NULL DEFAULT 1.0,
    totalShiftsCompleted INT NOT NULL DEFAULT 0,
    notes TEXT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    INDEX idx_person_region_status (region, status),
    INDEX idx_person_phone (phone)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS Site (
    id VARCHAR(36) PRIMARY KEY,
    code VARCHAR(16) NOT NULL UNIQUE,
    name VARCHAR(128) NOT NULL,
    region VARCHAR(64) NOT NULL,
    colorBg VARCHAR(16) NOT NULL,
    colorText VARCHAR(16) NOT NULL,
    colorBorder VARCHAR(16) NOT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS PersonSiteTraining (
    id VARCHAR(36) PRIMARY KEY,
    personId VARCHAR(36) NOT NULL,
    siteId VARCHAR(36) NOT NULL,
    isPrimary BOOLEAN NOT NULL DEFAULT TRUE,
    trainedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    FOREIGN KEY (personId) REFERENCES Person(id) ON DELETE CASCADE,
    FOREIGN KEY (siteId) REFERENCES Site(id) ON DELETE CASCADE,
    UNIQUE KEY unq_person_site_training (personId, siteId),
    INDEX idx_site_training_site (siteId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS Shift (
    id VARCHAR(36) PRIMARY KEY,
    externalId VARCHAR(64) NOT NULL UNIQUE,
    siteCode VARCHAR(16) NOT NULL,
    shiftBand ENUM('MORNING', 'EVENING', 'NIGHT') NOT NULL DEFAULT 'MORNING',
    slotIndex INT NOT NULL DEFAULT 1,
    assignedPersonId VARCHAR(36) NULL,
    timeWindow VARCHAR(64) NULL,
    shiftDate DATETIME NOT NULL,
    startTime DATETIME NOT NULL,
    endTime DATETIME NOT NULL,
    durationHours DOUBLE NOT NULL,
    pickupLocation VARCHAR(255) NOT NULL,
    dropoffLocation VARCHAR(255) NOT NULL,
    equipmentType VARCHAR(64) NOT NULL,
    payRateHourly DECIMAL(10, 2) NOT NULL,
    currency VARCHAR(8) NOT NULL DEFAULT 'CAD',
    specialInstructions TEXT NULL,
    priority INT NOT NULL DEFAULT 1,
    status ENUM('OPEN', 'DISPATCH_IN_PROGRESS', 'PENDING_DISPATCHER_APPROVAL', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'OPEN',
    requiredCertifications JSON NOT NULL,
    version INT NOT NULL DEFAULT 1,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    FOREIGN KEY (siteCode) REFERENCES Site(code) ON DELETE RESTRICT,
    FOREIGN KEY (assignedPersonId) REFERENCES Person(id) ON DELETE SET NULL,
    INDEX idx_shift_status_date (status, shiftDate),
    INDEX idx_shift_priority_status (priority, status),
    INDEX idx_shift_site_status (siteCode, status),
    INDEX idx_shift_site_date_band (siteCode, shiftDate, shiftBand)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS SiteAlert (
    id VARCHAR(36) PRIMARY KEY,
    alertNumber INT NOT NULL,
    shiftId VARCHAR(36) NOT NULL UNIQUE,
    siteCode VARCHAR(16) NOT NULL,
    reason VARCHAR(64) NOT NULL DEFAULT 'UNCOVERED_SLOT',
    status ENUM('OPEN', 'AI_CALLING', 'AWAITING_CONFIRMATION', 'RESOLVED') NOT NULL DEFAULT 'OPEN',
    aiWorkflowStartedAt DATETIME(3) NULL,
    resolvedBy VARCHAR(128) NULL,
    resolvedAt DATETIME(3) NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    FOREIGN KEY (shiftId) REFERENCES Shift(id) ON DELETE CASCADE,
    FOREIGN KEY (siteCode) REFERENCES Site(code) ON DELETE RESTRICT,
    INDEX idx_site_alert_site_status (siteCode, status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS CallLog (
    id VARCHAR(36) PRIMARY KEY,
    shiftId VARCHAR(36) NOT NULL,
    personId VARCHAR(36) NOT NULL,
    retellCallId VARCHAR(128) NOT NULL UNIQUE,
    twilioCallSid VARCHAR(128) NULL UNIQUE,
    source VARCHAR(16) NOT NULL DEFAULT 'AI',
    direction ENUM('OUTBOUND', 'INBOUND') NOT NULL DEFAULT 'OUTBOUND',
    status ENUM('SCHEDULED', 'INITIATED', 'RINGING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'NO_ANSWER', 'VOICEMAIL', 'BUSY') NOT NULL DEFAULT 'INITIATED',
    outcome ENUM('TENTATIVE_ACCEPT', 'DECLINE', 'CALLBACK_REQUESTED', 'VOICEMAIL_LEFT', 'NO_ANSWER', 'DNC_REQUEST', 'HOSTILE_ABUSIVE', 'INCONCLUSIVE', 'ERROR') NULL,
    attemptNumber INT NOT NULL DEFAULT 1,
    maxAttempts INT NOT NULL DEFAULT 3,
    startedAt DATETIME(3) NULL,
    endedAt DATETIME(3) NULL,
    durationSeconds INT NOT NULL DEFAULT 0,
    recordingUrl VARCHAR(512) NULL,
    transcript MEDIUMTEXT NULL,
    sentimentScore DOUBLE NULL,
    summary TEXT NULL,
    personFeedbackNotes TEXT NULL,
    costUsd DECIMAL(6, 4) NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    FOREIGN KEY (shiftId) REFERENCES Shift(id) ON DELETE CASCADE,
    FOREIGN KEY (personId) REFERENCES Person(id) ON DELETE CASCADE,
    INDEX idx_calllog_shift_status (shiftId, status),
    INDEX idx_calllog_person_created (personId, createdAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS ApprovalQueue (
    id VARCHAR(36) PRIMARY KEY,
    callLogId VARCHAR(36) NOT NULL UNIQUE,
    shiftId VARCHAR(36) NOT NULL,
    personId VARCHAR(36) NOT NULL,
    status ENUM('PENDING', 'APPROVED', 'DECLINED', 'EXPIRED', 'CANCELLED_BY_SYSTEM') NOT NULL DEFAULT 'PENDING',
    teamsMessageId VARCHAR(128) NULL,
    teamsCardPayload JSON NULL,
    dispatcherId VARCHAR(255) NULL,
    dispatcherName VARCHAR(128) NULL,
    dispatcherNotes TEXT NULL,
    actionTimestamp DATETIME(3) NULL,
    expiresAt DATETIME(3) NOT NULL,
    calendarEventId VARCHAR(128) NULL,
    emailMessageId VARCHAR(128) NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    FOREIGN KEY (callLogId) REFERENCES CallLog(id) ON DELETE CASCADE,
    FOREIGN KEY (shiftId) REFERENCES Shift(id) ON DELETE CASCADE,
    FOREIGN KEY (personId) REFERENCES Person(id) ON DELETE CASCADE,
    INDEX idx_approval_status_expiry (status, expiresAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS ShiftAssignment (
    id VARCHAR(36) PRIMARY KEY,
    shiftId VARCHAR(36) NOT NULL,
    personId VARCHAR(36) NOT NULL,
    approvalQueueId VARCHAR(36) NOT NULL UNIQUE,
    status ENUM('TENTATIVE', 'CONFIRMED', 'ACTIVE', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'CONFIRMED',
    confirmedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    outlookCalendarId VARCHAR(128) NULL,
    icsUid VARCHAR(128) NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    FOREIGN KEY (shiftId) REFERENCES Shift(id) ON DELETE RESTRICT,
    FOREIGN KEY (personId) REFERENCES Person(id) ON DELETE RESTRICT,
    UNIQUE KEY unq_shift_person (shiftId, personId),
    INDEX idx_assignment_person_status (personId, status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS ActiveLineLease (
    id VARCHAR(36) PRIMARY KEY,
    callId VARCHAR(128) NOT NULL UNIQUE,
    shiftId VARCHAR(36) NOT NULL,
    personId VARCHAR(36) NOT NULL,
    channelIndex INT NOT NULL,
    acquiredAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    expiresAt DATETIME(3) NOT NULL,
    releasedAt DATETIME(3) NULL,
    INDEX idx_lease_expiry (releasedAt, expiresAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS EligibilityCode (
    id VARCHAR(36) PRIMARY KEY,
    code VARCHAR(32) NOT NULL UNIQUE,
    label VARCHAR(128) NOT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS PersonEligibility (
    id VARCHAR(36) PRIMARY KEY,
    personId VARCHAR(36) NOT NULL,
    eligibilityCodeId VARCHAR(36) NOT NULL,
    verifiedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    expiresAt DATETIME(3) NULL,
    FOREIGN KEY (personId) REFERENCES Person(id) ON DELETE CASCADE,
    FOREIGN KEY (eligibilityCodeId) REFERENCES EligibilityCode(id) ON DELETE CASCADE,
    UNIQUE KEY unq_person_eligibility (personId, eligibilityCodeId),
    INDEX idx_person_eligibility_person (personId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS NotificationLog (
    id VARCHAR(36) PRIMARY KEY,
    shiftId VARCHAR(36) NOT NULL,
    personId VARCHAR(36) NOT NULL,
    channel VARCHAR(32) NOT NULL,
    mode VARCHAR(16) NOT NULL DEFAULT 'MOCK',
    recipient VARCHAR(255) NOT NULL,
    subject VARCHAR(255) NOT NULL,
    payload JSON NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'SENT_MOCK',
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_notification_shift_created (shiftId, createdAt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS DispatcherAccess (
    id VARCHAR(36) PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    displayName VARCHAR(128) NOT NULL,
    role ENUM('ADMIN', 'DISPATCHER') NOT NULL DEFAULT 'DISPATCHER',
    allowedSites JSON NOT NULL,
    allowAllSites BOOLEAN NOT NULL DEFAULT TRUE,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

function formatLocalDate(d: Date): string {
  const yr = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dy = String(d.getDate()).padStart(2, "0");
  return `${yr}-${mo}-${dy}`;
}

async function migratePreMvpVolumeIfNeeded(): Promise<void> {
  const shiftTableCheck = await prisma.$queryRawUnsafe<Array<{ cnt: bigint | number }>>(
    `SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Shift'`
  );
  const hasShiftTable = Number(shiftTableCheck[0]?.cnt ?? 0) > 0;
  if (!hasShiftTable) return;

  const bandColCheck = await prisma.$queryRawUnsafe<Array<{ cnt: bigint | number }>>(
    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Shift' AND COLUMN_NAME = 'shiftBand'`
  );
  const hasShiftBand = Number(bandColCheck[0]?.cnt ?? 0) > 0;
  if (hasShiftBand) return;

  logger.warn("Detected pre-MVP MySQL schema without Shift.shiftBand / SiteAlert; migrating to clean 1-site / 30-guard MVP schema...");
  const dropOrder = [
    "NotificationLog",
    "DispatcherAccess",
    "SiteAlert",
    "ApprovalQueue",
    "ShiftAssignment",
    "CallLog",
    "ActiveLineLease",
    "Shift",
    "PersonSiteTraining",
    "PersonEligibility",
    "Person",
    "Site",
  ];
  for (const tbl of dropOrder) {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${tbl}`);
  }
}

export async function ensureDatabaseSchemaAndSeed(forceReset = false): Promise<void> {
  if (forceReset) {
    const dropOrder = [
      "NotificationLog",
      "DispatcherAccess",
      "SiteAlert",
      "ApprovalQueue",
      "ShiftAssignment",
      "CallLog",
      "ActiveLineLease",
      "Shift",
      "PersonSiteTraining",
      "PersonEligibility",
      "Person",
      "Site",
    ];
    for (const tbl of dropOrder) {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${tbl}`);
    }
  } else {
    await migratePreMvpVolumeIfNeeded();
  }

  for (const stmt of DDL_STATEMENTS) {
    await prisma.$executeRawUnsafe(stmt);
  }

  // 1. Seed Eligibility Codes
  const eligibilitySeed = [
    { code: "ST", label: "Steel Toe Footwear" },
    { code: "OFA1", label: "Occupational First Aid Level 1" },
    { code: "OFA2", label: "Occupational First Aid Level 2" },
  ];
  for (const item of eligibilitySeed) {
    await prisma.eligibilityCode.upsert({
      where: { code: item.code },
      create: item,
      update: { label: item.label },
    });
  }

  // 2. Seed all 6 Reference Sites for dropdown filtering (MVP guards & shifts focus strictly on AAA)
  let siteRow = null as Awaited<ReturnType<typeof prisma.site.upsert>> | null;
  for (const s of ALL_REFERENCE_SITES) {
    const upserted = await prisma.site.upsert({
      where: { code: s.code },
      create: s,
      update: {
        name: s.name,
        region: s.region,
        colorBg: s.colorBg,
        colorText: s.colorText,
        colorBorder: s.colorBorder,
      },
    });
    if (s.code === MVP_SITE.code) siteRow = upserted;
  }
  if (!siteRow) throw new Error("Failed to seed MVP primary site AAA");

  // 3. Seed DispatcherAccess Policies (Admin & Dispatcher test identities)
  await prisma.dispatcherAccess.upsert({
    where: { email: "admin@guardteck.local" },
    create: {
      email: "admin@guardteck.local",
      displayName: "Admin (Test)",
      role: "ADMIN",
      allowedSites: ["AAA"],
      allowAllSites: true,
    },
    update: {},
  });
  await prisma.dispatcherAccess.upsert({
    where: { email: "dispatcher@guardteck.local" },
    create: {
      email: "dispatcher@guardteck.local",
      displayName: "Dispatcher (Test)",
      role: "DISPATCHER",
      allowedSites: ["AAA"],
      allowAllSites: true,
    },
    update: {},
  });

  // 4. Seed 30 Guards (29 Active + 1 DNC) if not yet populated
  const existingPersons = await prisma.person.count();
  const dbEligs = await prisma.eligibilityCode.findMany();
  const eligIdByCode = new Map(dbEligs.map((e) => [e.code, e.id]));

  if (existingPersons === 0) {
    const personRows = [];
    const trainingRows = [];
    const eligRows = [];

    for (let i = 0; i < 30; i++) {
      const empId = String(200001042 + i);
      const id = `p-${String(i + 1).padStart(2, "0")}`;
      const firstName = FIRST_NAMES[i]!;
      const lastName = LAST_NAMES[i]!;
      const isTestGuard = i === 0;
      const isDncGuard = i === 29;
      const phone = isTestGuard
        ? config.TEST_DISPATCH_PHONE
        : isDncGuard
          ? "+17785559919"
          : `+1604555${String(1000 + i).slice(-4)}`;
      const email = isTestGuard
        ? "m.sidhu412@guardteck.com"
        : `${firstName.toLowerCase()}.${lastName.toLowerCase()}.${empId}@guardteck.com`;

      personRows.push({
        id,
        externalId: empId,
        firstName,
        lastName,
        phone,
        email,
        region: MVP_SITE.region,
        equipmentTypes: ["PATROL_VEHICLE", "SITE_ACCESS"],
        status: (isDncGuard ? "DNC_DO_NOT_CALL" : "ACTIVE") as "ACTIVE" | "DNC_DO_NOT_CALL",
        dncFlag: isDncGuard,
        dncReason: isDncGuard ? "Do Not Call opt-out fixture" : null,
        reliabilityScore: Number((0.88 + (i % 11) * 0.01).toFixed(2)),
        totalShiftsCompleted: 30 + ((i * 7) % 95),
      });

      trainingRows.push({
        personId: id,
        siteId: siteRow.id,
        isPrimary: true,
      });

      const codes = isDncGuard ? ["ST"] : ELIG_POOLS[i % ELIG_POOLS.length]!;
      for (const c of codes) {
        const eligId = eligIdByCode.get(c);
        if (eligId) {
          eligRows.push({ personId: id, eligibilityCodeId: eligId });
        }
      }
    }

    await prisma.person.createMany({ data: personRows, skipDuplicates: true });
    await prisma.personSiteTraining.createMany({ data: trainingRows, skipDuplicates: true });
    await prisma.personEligibility.createMany({ data: eligRows, skipDuplicates: true });
  }

  // 5. Seed 7-Day Weekly Schedule (Yesterday [Day -1], Today [Day 0], Days +1..+5)
  // 3 shift bands/day: MORNING (0700-1500, 3 slots), EVENING (1500-2300, 3 slots), NIGHT (2300-0700, 2 slots) = 8 slots/day = 56 slots total
  const existingShifts = await prisma.shift.count();
  if (existingShifts === 0) {
    const bandConfigs: Array<{
      band: "MORNING" | "EVENING" | "NIGHT";
      startH: number;
      startStr: string;
      endStr: string;
      slots: number;
      role: string;
      pay: number;
    }> = [
      { band: "MORNING", startH: 7, startStr: "0700", endStr: "1500", slots: 3, role: "Gate & Perimeter Patrol", pay: 32.5 },
      { band: "EVENING", startH: 15, startStr: "1500", endStr: "2300", slots: 3, role: "Terminal Access & CCTV", pay: 33.5 },
      { band: "NIGHT", startH: 23, startStr: "2300", endStr: "0700", slots: 2, role: "Overnight Dock Watch", pay: 35.0 },
    ];

    // 4 Uncovered Red Slots -> automatically become Alerts #1..#4 in the Alerts tab
    const uncoveredKeys = new Map<string, { alertNumber: number; reason: string }>([
      ["0:NIGHT:2", { alertNumber: 1, reason: "CALL_OFF" }],
      ["1:MORNING:3", { alertNumber: 2, reason: "UNCOVERED_SLOT" }],
      ["1:EVENING:2", { alertNumber: 3, reason: "UNCOVERED_SLOT" }],
      ["2:NIGHT:2", { alertNumber: 4, reason: "CALL_OFF" }],
    ]);

    const shiftRows = [];
    const alertRows = [];
    let shiftSeq = 1;

    // Assign guards p-02..p-29 across shifts (keep p-01 Manbir Singh available for Day 0 Night & Day +1 Morning/Evening so dry-run reaches +17789561186!)
    let guardCursor = 1; // 1-based offset into p-02..p-29 (indices 2..29)

    for (let dayOffset = -1; dayOffset <= 5; dayOffset++) {
      const dayBase = new Date();
      dayBase.setHours(0, 0, 0, 0);
      dayBase.setDate(dayBase.getDate() + dayOffset);
      const dateLabel = formatLocalDate(dayBase);

      for (const bc of bandConfigs) {
        for (let slot = 1; slot <= bc.slots; slot++) {
          const shiftId = `s-${String(shiftSeq).padStart(2, "0")}`;
          const externalId = `${MVP_SITE.code}-${10000 + shiftSeq}`;
          const startTime = new Date(dayBase);
          startTime.setHours(bc.startH, 0, 0, 0);
          const endTime = new Date(startTime.getTime() + 8 * 3600 * 1000);
          const timeWindow = `${dateLabel} ${bc.startStr}-${bc.endStr}`;

          const key = `${dayOffset}:${bc.band}:${slot}`;
          const uncovered = uncoveredKeys.get(key);
          const isPast = endTime.getTime() < Date.now();

          let assignedPersonId: string | null = null;
          let status: "OPEN" | "ASSIGNED" | "COMPLETED" = "ASSIGNED";

          if (uncovered) {
            assignedPersonId = null;
            status = "OPEN";
          } else {
            // Put Manbir Singh (p-01) on Yesterday Morning Slot 1 and Day +3 Morning Slot 1 so he appears on the grid AND stays free for Alerts #1-#3
            if ((dayOffset === -1 && bc.band === "MORNING" && slot === 1) || (dayOffset === 3 && bc.band === "MORNING" && slot === 1)) {
              assignedPersonId = "p-01";
            } else {
              const gNum = 2 + (guardCursor % 28); // p-02 .. p-29 (never p-30 DNC)
              guardCursor++;
              assignedPersonId = `p-${String(gNum).padStart(2, "0")}`;
            }
            status = isPast ? "COMPLETED" : "ASSIGNED";
          }

          shiftRows.push({
            id: shiftId,
            externalId,
            siteCode: MVP_SITE.code,
            shiftBand: bc.band,
            slotIndex: slot,
            assignedPersonId,
            timeWindow,
            shiftDate: dayBase,
            startTime,
            endTime,
            durationHours: 8.0,
            pickupLocation: MVP_SITE.name,
            dropoffLocation: MVP_SITE.name,
            equipmentType: bc.role,
            payRateHourly: bc.pay,
            currency: "CAD",
            priority: uncovered ? 3 : 1,
            status,
            requiredCertifications: ["ST", "OFA1"],
            version: 1,
          });

          if (uncovered) {
            alertRows.push({
              id: `alert-${String(uncovered.alertNumber).padStart(2, "0")}`,
              alertNumber: uncovered.alertNumber,
              shiftId,
              siteCode: MVP_SITE.code,
              reason: uncovered.reason,
              status: "OPEN" as const,
            });
          }

          shiftSeq++;
        }
      }
    }

    await prisma.shift.createMany({ data: shiftRows, skipDuplicates: true });
    await prisma.siteAlert.createMany({ data: alertRows, skipDuplicates: true });
  }

  const [siteCount, personCount, shiftCount, alertCount] = await Promise.all([
    prisma.site.count(),
    prisma.person.count(),
    prisma.shift.count(),
    prisma.siteAlert.count(),
  ]);

  logger.info(
    {
      sites: siteCount,
      guards: personCount,
      weeklyShifts: shiftCount,
      alerts: alertCount,
      callingMode: config.CALLING_MODE,
      notifyMode: config.NOTIFY_MODE,
    },
    "MVP MySQL schema verified and 1-site / 30-guard dataset ready"
  );
}
