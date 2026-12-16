/**
 * Multi-branch demo seed (slice 19, 2026-12-15).
 *
 * Seeds a LOCAL demo database with three branches so branch isolation,
 * branch switching, transfers and branch comparison can be exercised:
 *
 *   MAIN  Main Branch (Head Office)   isMain = true
 *   LHR   Lahore Branch
 *   KHI   Karachi Branch
 *
 * Per branch it creates: a branch_admin plus manager / accountant /
 * storekeeper / dispatcher users, two technician employees (mobile login
 * enabled), a full copy of the standard chart of accounts (core cash /
 * bank / receivables / payables / inter-branch accounts flagged
 * isCoreLocked), cash + bank financial accounts with an opening-balance
 * journal, opening stock (StockLedger rows stamped with the branch), and
 * two sample jobs. Plus one super admin (role "admin", branchId = null),
 * one explicit UserBranchAccess grant (Main manager also granted Lahore),
 * and the default `branch_transfer_approval` AppSetting if absent.
 * Customers and products stay shared across branches, per CONTRACT.md;
 * per-branch stock quantity lives in the StockLedger branchId rows.
 *
 * Safety:
 *   - Refuses to run unless DATABASE_URL points at a local host
 *     (localhost / 127.0.0.1 / ::1 / host.docker.internal), the database
 *     name looks like a test/demo database, and NODE_ENV != production.
 *     There is no override for a non-local host.
 *   - Idempotent: every row is found by a natural key before creating, so
 *     re-running does not duplicate branches, users, COA rows, stock,
 *     opening journals or jobs. Re-running DOES reset demo user passwords
 *     to DEMO_SEED_PASSWORD (default "Demo@12345") and re-asserts demo
 *     user roles / home branches. It never deletes anything.
 *   - Legacy account rows with branchId = null are adopted into MAIN
 *     (null = Main Branch per contract), except codes MAIN already has.
 *
 * Run (local demo DB only, see docker-compose.branch-test.yml and
 * .env.branch-test.example):
 *   docker compose -f docker-compose.branch-test.yml up -d
 *   cp .env.branch-test.example .env
 *   npx prisma db push
 *   npx tsx scripts/multi-branch/seed-demo.ts
 *
 * Demo users are seeded with isDemo = true, so the app only lets them log
 * in when ENABLE_DEMO_LOGIN=true (already set in the example env file).
 */

import type { PrismaClient } from "@prisma/client";
import type { CoaDefinition } from "../../src/lib/constants/chartOfAccountsHierarchy";

// ---------------------------------------------------------------------------
// Local-database guard
// ---------------------------------------------------------------------------

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "host.docker.internal",
]);

/**
 * Throws unless `rawUrl` is a Postgres URL on a local host whose database
 * name looks like a throwaway test/demo database. Exported for tests.
 * Set SEED_DEMO_ALLOW_ANY_DB_NAME=1 to waive only the name check (the
 * local-host check can never be waived).
 */
export function assertLocalDatabaseUrl(rawUrl: string | undefined): string {
  if (process.env.NODE_ENV === "production") {
    throw new Error("seed-demo: refusing to run with NODE_ENV=production.");
  }
  if (!rawUrl) {
    throw new Error(
      "seed-demo: DATABASE_URL is not set. Copy .env.branch-test.example to .env " +
        "and start docker-compose.branch-test.yml first."
    );
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("seed-demo: DATABASE_URL is not a valid URL; refusing to run.");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(
      `seed-demo: DATABASE_URL protocol "${url.protocol}" is not Postgres; refusing to run.`
    );
  }
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `seed-demo: DATABASE_URL host "${host}" is not local. This seed only runs ` +
        "against a local demo database (see docker-compose.branch-test.yml)."
    );
  }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (
    process.env.SEED_DEMO_ALLOW_ANY_DB_NAME !== "1" &&
    !/(test|demo|branch|dev|local)/i.test(dbName)
  ) {
    throw new Error(
      `seed-demo: database name "${dbName}" does not look like a test/demo database. ` +
        "Use the wms_branch_test database from docker-compose.branch-test.yml, or set " +
        "SEED_DEMO_ALLOW_ANY_DB_NAME=1 if this local database really is disposable."
    );
  }
  return rawUrl;
}

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

interface BranchSeed {
  code: string;
  slug: string; // used in usernames / emails
  name: string;
  city: string;
  address: string;
  phone: string;
  managerName: string;
  isMain: boolean;
  openingCash: number; // PKR, Dr 11101
  openingBank: number; // PKR, Dr 11103
}

const BRANCHES: BranchSeed[] = [
  {
    code: "MAIN",
    slug: "main",
    name: "Main Branch (Head Office)",
    city: "Head Office",
    address: "Demo address, Head Office",
    phone: "+92-42-0000001",
    managerName: "Demo Main Branch Admin",
    isMain: true,
    openingCash: 250000,
    openingBank: 1500000,
  },
  {
    code: "LHR",
    slug: "lahore",
    name: "Lahore Branch",
    city: "Lahore",
    address: "Demo address, Lahore",
    phone: "+92-42-0000002",
    managerName: "Demo Lahore Branch Admin",
    isMain: false,
    openingCash: 120000,
    openingBank: 600000,
  },
  {
    code: "KHI",
    slug: "karachi",
    name: "Karachi Branch",
    city: "Karachi",
    address: "Demo address, Karachi",
    phone: "+92-21-0000003",
    managerName: "Demo Karachi Branch Admin",
    isMain: false,
    openingCash: 90000,
    openingBank: 450000,
  },
];

/** Branch staff roles seeded in every branch (username: <role>.<slug>). */
const BRANCH_STAFF: Array<{
  role: string;
  label: string;
  department: string;
  badgeColor: string;
}> = [
  { role: "branch_admin", label: "Branch Admin", department: "Management", badgeColor: "bg-indigo-600 text-white" },
  { role: "manager", label: "Manager", department: "Operations", badgeColor: "bg-violet-600 text-white" },
  { role: "accountant", label: "Accountant", department: "Finance & Accounts", badgeColor: "bg-emerald-600 text-white" },
  { role: "storekeeper", label: "Storekeeper", department: "Warehouse & Logistics", badgeColor: "bg-amber-600 text-white" },
  { role: "dispatcher", label: "Dispatcher", department: "Field Operations & Fleet", badgeColor: "bg-blue-600 text-white" },
];

/**
 * Core accounts: identical code in every branch, locked against
 * rename/delete (CONTRACT.md). Cash/bank 11101-11105, trade receivables
 * 11201, trade payables 21101, plus the two inter-branch ledgers below,
 * which are not part of the standard COA yet and are added per branch.
 */
const CORE_LOCKED_CODES = new Set([
  "11101", "11102", "11103", "11104", "11105", // cash & bank
  "11201", // accounts receivable
  "11206", // inter-branch receivable (added below)
  "21101", // accounts payable
  "21108", // inter-branch payable (added below)
]);

const INTER_BRANCH_ACCOUNTS: CoaDefinition[] = [
  {
    code: "11206",
    name: "Inter-Branch Receivable",
    type: "asset",
    level: 4,
    parentCode: "1120",
    isGroup: false,
    description: "Amounts due from other branches (cash/stock transfers sent, not yet settled)",
  },
  {
    code: "21108",
    name: "Inter-Branch Payable",
    type: "liability",
    level: 4,
    parentCode: "2110",
    isGroup: false,
    description: "Amounts owed to other branches (cash/stock transfers received, not yet settled)",
  },
];

/** Shared product catalogue; quantities are per branch (StockLedger). */
const PRODUCTS: Array<{
  sku: string;
  name: string;
  unit: string;
  costPrice: number;
  unitPrice: number;
  reorderLevel: number;
  qtyByBranchCode: Record<string, number>;
}> = [
  { sku: "DEMO-R410A", name: "R410A Refrigerant Gas Cylinder (11.3kg) [Demo]", unit: "cylinder", costPrice: 18500, unitPrice: 24500, reorderLevel: 5, qtyByBranchCode: { MAIN: 20, LHR: 10, KHI: 8 } },
  { sku: "DEMO-CAP-50UF", name: "Dual Run Capacitor 50+5 uF 450V [Demo]", unit: "pcs", costPrice: 850, unitPrice: 1450, reorderLevel: 20, qtyByBranchCode: { MAIN: 100, LHR: 60, KHI: 40 } },
  { sku: "DEMO-COP-PIPE", name: "Copper Piping Tube 1/2 Inch (Roll 15m) [Demo]", unit: "roll", costPrice: 7200, unitPrice: 9800, reorderLevel: 10, qtyByBranchCode: { MAIN: 40, LHR: 25, KHI: 15 } },
  { sku: "DEMO-FAN-MTR", name: "Outdoor Fan Motor 45W Universal [Demo]", unit: "pcs", costPrice: 4800, unitPrice: 6800, reorderLevel: 5, qtyByBranchCode: { MAIN: 15, LHR: 8, KHI: 6 } },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const log = (msg: string) => console.log(`[seed-demo] ${msg}`);

/** DD/MM/YYYY in Asia/Karachi, for memos and the summary. */
function pktDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(d);
}

async function upsertBranch(prisma: PrismaClient, seed: BranchSeed) {
  const existing = await prisma.branch.findUnique({ where: { code: seed.code } });
  if (existing) {
    // Re-assert identity fields; leave `settings` alone so local demo
    // configuration edits survive a re-run.
    return prisma.branch.update({
      where: { id: existing.id },
      data: {
        name: seed.name,
        address: seed.address,
        phone: seed.phone,
        managerName: seed.managerName,
        isMain: seed.isMain,
        isActive: true,
      },
    });
  }
  log(`creating branch ${seed.code} (${seed.name})`);
  return prisma.branch.create({
    data: {
      code: seed.code,
      name: seed.name,
      address: seed.address,
      phone: seed.phone,
      managerName: seed.managerName,
      isMain: seed.isMain,
      isActive: true,
      settings: { demo: true, city: seed.city },
    },
  });
}

async function upsertDemoUser(
  prisma: PrismaClient,
  passwordHash: string,
  user: {
    name: string;
    username: string;
    email: string;
    role: string;
    designation: string;
    department: string;
    badgeColor: string;
    branchId: string | null;
  }
) {
  const data = {
    name: user.name,
    username: user.username,
    email: user.email,
    role: user.role,
    designation: user.designation,
    department: user.department,
    badgeColor: user.badgeColor,
    branchId: user.branchId,
    passwordHash,
    status: "active",
    isDemo: true,
    mustChangePassword: false,
    failedLoginAttempts: 0,
    lockedUntil: null,
  };
  const existing = await prisma.erpUser.findFirst({
    where: { OR: [{ email: user.email }, { username: user.username }] },
  });
  if (existing) {
    return prisma.erpUser.update({ where: { id: existing.id }, data });
  }
  log(`creating user ${user.username} (${user.role})`);
  return prisma.erpUser.create({ data });
}

/**
 * Copy the standard COA into one branch (the "COA copy demo"): same codes
 * in every branch, parents resolved inside the branch, core accounts
 * flagged isCoreLocked. Existing rows keep their name unless core-locked.
 * Returns code -> account id for the branch.
 */
async function seedBranchCoa(
  prisma: PrismaClient,
  branchId: string,
  branchCode: string,
  definitions: CoaDefinition[]
): Promise<Map<string, string>> {
  const ordered = [...definitions].sort((a, b) => a.level - b.level);
  const idByCode = new Map<string, string>();
  let created = 0;
  for (const def of ordered) {
    const parentId = def.parentCode ? idByCode.get(def.parentCode) ?? null : null;
    const isCoreLocked = CORE_LOCKED_CODES.has(def.code);
    const existing = await prisma.account.findFirst({
      where: { branchId, code: def.code },
    });
    if (existing) {
      const updated = await prisma.account.update({
        where: { id: existing.id },
        data: {
          parentId,
          isCoreLocked,
          isSystem: true,
          isActive: true,
          // Core accounts must stay identical across branches.
          ...(isCoreLocked
            ? { name: def.name, type: def.type, level: def.level }
            : {}),
        },
      });
      idByCode.set(def.code, updated.id);
    } else {
      const account = await prisma.account.create({
        data: {
          code: def.code,
          name: def.name,
          type: def.type,
          description: def.description ?? null,
          level: def.level,
          parentId,
          branchId,
          isCoreLocked,
          isSystem: true,
          isActive: true,
          currency: "PKR",
        },
      });
      idByCode.set(def.code, account.id);
      created += 1;
    }
  }
  log(
    `COA ${branchCode}: ${ordered.length} accounts ensured ` +
      `(${created} created, ${CORE_LOCKED_CODES.size} core-locked)`
  );
  return idByCode;
}

/** Cash + bank financial accounts and the balanced opening journal. */
async function seedBranchCash(
  prisma: PrismaClient,
  branch: BranchSeed & { id: string },
  accountIdByCode: Map<string, string>
) {
  const cashAccountId = accountIdByCode.get("11101");
  const bankAccountId = accountIdByCode.get("11103");
  const openingEquityId = accountIdByCode.get("31104");
  if (!cashAccountId || !bankAccountId || !openingEquityId) {
    throw new Error(`seed-demo: COA for ${branch.code} is missing 11101/11103/31104`);
  }

  const financialAccounts = [
    {
      name: `Cash - ${branch.name}`,
      kind: "cash",
      ledgerAccountId: cashAccountId,
      isDefault: branch.isMain,
      bankName: null as string | null,
    },
    {
      name: `Bank - ${branch.name}`,
      kind: "bank",
      ledgerAccountId: bankAccountId,
      isDefault: false,
      bankName: "Demo Bank",
    },
  ];
  for (const fa of financialAccounts) {
    const existing = await prisma.financialAccount.findUnique({
      where: { ledgerAccountId: fa.ledgerAccountId },
    });
    if (!existing) {
      await prisma.financialAccount.create({
        data: {
          name: fa.name,
          kind: fa.kind,
          ledgerAccountId: fa.ledgerAccountId,
          branchId: branch.id,
          isDefault: fa.isDefault,
          isActive: true,
          bankName: fa.bankName,
          accountTitle: fa.bankName ? "Workman Services (Demo)" : null,
        },
      });
      log(`created financial account "${fa.name}"`);
    } else if (!existing.branchId) {
      await prisma.financialAccount.update({
        where: { id: existing.id },
        data: { branchId: branch.id },
      });
    }
  }

  const idempotencyKey = `branch-demo-opening-cash:${branch.code}`;
  const existingEntry = await prisma.journalEntry.findUnique({
    where: { idempotencyKey },
  });
  if (existingEntry) {
    log(`opening cash journal for ${branch.code} already present, skipping`);
    return;
  }
  const total = branch.openingCash + branch.openingBank;
  await prisma.journalEntry.create({
    data: {
      date: new Date(),
      memo:
        `Demo opening balances - ${branch.name} (${pktDate()}): ` +
        `cash PKR ${branch.openingCash.toLocaleString("en-PK")}, ` +
        `bank PKR ${branch.openingBank.toLocaleString("en-PK")}`,
      refType: "opening_balance",
      refId: `DEMO-OPENING-${branch.code}`,
      postedBy: "seed-demo",
      status: "posted",
      branchId: branch.id,
      idempotencyKey,
      lines: {
        create: [
          { accountId: cashAccountId, debit: branch.openingCash, credit: 0 },
          { accountId: bankAccountId, debit: branch.openingBank, credit: 0 },
          { accountId: openingEquityId, debit: 0, credit: total },
        ],
      },
    },
  });
  log(
    `posted opening journal for ${branch.code}: Dr cash/bank PKR ` +
      `${total.toLocaleString("en-PK")} / Cr opening balance equity`
  );
}

/** Opening stock per branch; product counter moves only with a new row. */
async function seedBranchStock(
  prisma: PrismaClient,
  branches: Array<BranchSeed & { id: string }>
) {
  for (const productSeed of PRODUCTS) {
    let product = await prisma.product.findUnique({
      where: { sku: productSeed.sku },
    });
    if (!product) {
      product = await prisma.product.create({
        data: {
          sku: productSeed.sku,
          name: productSeed.name,
          unit: productSeed.unit,
          costPrice: productSeed.costPrice,
          unitPrice: productSeed.unitPrice,
          reorderLevel: productSeed.reorderLevel,
          stockQuantity: 0,
        },
      });
      log(`created product ${productSeed.sku}`);
    }
    for (const branch of branches) {
      const qty = productSeed.qtyByBranchCode[branch.code] ?? 0;
      if (qty <= 0) continue;
      const refId = `DEMO-STOCK-${branch.code}-${productSeed.sku}`;
      const existing = await prisma.stockLedger.findFirst({
        where: { refType: "branch_demo_opening", refId },
      });
      if (existing) continue;
      await prisma.$transaction([
        prisma.stockLedger.create({
          data: {
            productId: product.id,
            qty,
            direction: "in",
            refType: "branch_demo_opening",
            refId,
            branchId: branch.id,
            notes: `Demo opening stock - ${branch.name}`,
          },
        }),
        prisma.product.update({
          where: { id: product.id },
          data: { stockQuantity: { increment: qty } },
        }),
      ]);
      log(`stock ${branch.code}: +${qty} ${productSeed.unit} ${productSeed.sku}`);
    }
  }
}

async function upsertTechnician(
  prisma: PrismaClient,
  passwordHash: string,
  branch: BranchSeed & { id: string },
  index: number
) {
  const email = `tech${index}.${branch.slug}@demo.local`;
  const data = {
    name: `Demo Technician ${branch.city} ${index}`,
    phone: `+92-300-2000${branch.code === "MAIN" ? "1" : branch.code === "LHR" ? "2" : "3"}${index}`,
    email,
    role: "technician",
    department: "Operations",
    designation: "HVAC Technician (Demo)",
    salary: 65000,
    status: "Active",
    active: true,
    branchId: branch.id,
    mobileUsername: `tech${index}.${branch.slug}`,
    mobilePasswordHash: passwordHash,
    mobileLoginActive: true,
    appAccessMain: true,
  };
  const existing = await prisma.employee.findFirst({ where: { email } });
  if (existing) {
    return prisma.employee.update({ where: { id: existing.id }, data });
  }
  log(`creating technician ${data.mobileUsername} (${branch.code})`);
  return prisma.employee.create({ data });
}

/** Two sample jobs per branch: one Assigned, one Created. */
async function seedBranchJobs(
  prisma: PrismaClient,
  branch: BranchSeed & { id: string },
  technicianId: string,
  customerPhoneSeed: number
) {
  // Customers are shared across branches (no branchId on Customer).
  const customers = [];
  for (let i = 1; i <= 2; i += 1) {
    const phone = `+92-300-1000${customerPhoneSeed}${i}`;
    const existing = await prisma.customer.findFirst({ where: { phone } });
    customers.push(
      existing ??
        (await prisma.customer.create({
          data: {
            name: `Demo Customer ${branch.city} ${i}`,
            phone,
            email: `customer${i}.${branch.slug}@demo.local`,
            addressText: `Demo address ${i}, ${branch.city}`,
          },
        }))
    );
  }

  const jobs = [
    {
      jobNumber: `DEMO-${branch.code}-0001`,
      customerId: customers[0].id,
      jobType: "maintenance",
      status: "Assigned",
      assignedTechnicianId: technicianId as string | null,
      remarks: `Demo assigned job - ${branch.name}`,
      item: { description: "AC general service (demo)", quantityPlanned: 2, unitRate: 4500 },
    },
    {
      jobNumber: `DEMO-${branch.code}-0002`,
      customerId: customers[1].id,
      jobType: "installation",
      status: "Created",
      assignedTechnicianId: null as string | null,
      remarks: `Demo unassigned job - ${branch.name}`,
      item: { description: "Split AC installation 1.5 ton (demo)", quantityPlanned: 1, unitRate: 18000 },
    },
  ];

  for (const jobSeed of jobs) {
    const { item, ...jobData } = jobSeed;
    let job = await prisma.job.findUnique({
      where: { jobNumber: jobSeed.jobNumber },
    });
    if (!job) {
      job = await prisma.job.create({
        data: { ...jobData, branchId: branch.id },
      });
      log(`created job ${jobSeed.jobNumber} (${jobSeed.status}, ${branch.code})`);
    } else if (job.branchId !== branch.id) {
      job = await prisma.job.update({
        where: { id: job.id },
        data: { branchId: branch.id },
      });
    }
    const itemCount = await prisma.jobItem.count({ where: { jobId: job.id } });
    if (itemCount === 0) {
      await prisma.jobItem.create({ data: { jobId: job.id, ...item } });
    }
    if (jobSeed.assignedTechnicianId) {
      const assignment = await prisma.jobAssignment.findFirst({
        where: { jobId: job.id, technicianId: jobSeed.assignedTechnicianId },
      });
      if (!assignment) {
        await prisma.jobAssignment.create({
          data: {
            jobId: job.id,
            technicianId: jobSeed.assignedTechnicianId,
            role: "primary",
            status: "Assigned",
            assignedBy: "seed-demo",
          },
        });
      }
    }
  }
}

/** Company settings + fiscal periods so the app opens on the demo DB. */
async function seedCompanyBasics(prisma: PrismaClient) {
  const settings = await prisma.companySettings.findFirst();
  if (!settings) {
    await prisma.companySettings.create({
      data: {
        legalName: "Workman Services (Demo)",
        tradeName: "Workman Services Demo",
        addressText: "Demo address, Head Office",
        phone: "+92-42-0000001",
        email: "demo@demo.local",
        baseCurrency: "PKR",
        fiscalYearStartMonth: 7,
        approvalThreshold: 50000,
        accountingPoliciesCompleted: true,
        financialAccountsCompleted: true,
        careOfSetupCompleted: true,
        partyBalancesCompleted: true,
        isSetupCompleted: true,
      },
    });
    log("created demo company settings");
  }

  // Same convention as prisma/seed.ts: fiscalYear = current year, periods
  // run July (fiscalYear) to June (fiscalYear + 1).
  const currentYear = new Date().getFullYear();
  const existingPeriods = await prisma.fiscalPeriod.count({
    where: { fiscalYear: currentYear },
  });
  if (existingPeriods === 0) {
    const monthNames = [
      "July", "August", "September", "October", "November", "December",
      "January", "February", "March", "April", "May", "June",
    ];
    for (let i = 0; i < 12; i += 1) {
      const calMonth = (6 + i) % 12;
      const calYear = calMonth >= 6 ? currentYear : currentYear + 1;
      await prisma.fiscalPeriod.create({
        data: {
          periodNumber: i + 1,
          name: `${monthNames[i]} ${calYear}`,
          fiscalYear: currentYear,
          startDate: new Date(Date.UTC(calYear, calMonth, 1)),
          endDate: new Date(Date.UTC(calYear, calMonth + 1, 0, 23, 59, 59, 999)),
          status: "open",
        },
      });
    }
    log(`created 12 fiscal periods for FY ${currentYear}-${currentYear + 1}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  // Guard first, before importing Prisma/bcrypt: a non-local DATABASE_URL
  // is refused even on a machine without node_modules installed.
  const databaseUrl = assertLocalDatabaseUrl(process.env.DATABASE_URL);

  const demoPassword = process.env.DEMO_SEED_PASSWORD || "Demo@12345";
  if (demoPassword.length < 8) {
    throw new Error("seed-demo: DEMO_SEED_PASSWORD must be at least 8 characters.");
  }

  const { PrismaClient } = await import("@prisma/client");
  const bcrypt = (await import("bcryptjs")).default;
  const { STANDARD_COA_DEFINITIONS } = await import(
    "../../src/lib/constants/chartOfAccountsHierarchy"
  );

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  try {
    log(`seeding local demo database (${pktDate()} PKT) ...`);
    const passwordHash = await bcrypt.hash(demoPassword, 12);

    await seedCompanyBasics(prisma);

    // 1. Branches.
    const branches: Array<BranchSeed & { id: string }> = [];
    for (const seed of BRANCHES) {
      const branch = await upsertBranch(prisma, seed);
      branches.push({ ...seed, id: branch.id });
    }
    const mainBranch = branches.find((b) => b.isMain)!;

    // 2. Adopt legacy (branchId = null) accounts into MAIN, per contract
    //    "null = Main Branch", skipping codes MAIN already owns so the
    //    @@unique([branchId, code]) constraint cannot collide.
    const mainCodes = new Set(
      (
        await prisma.account.findMany({
          where: { branchId: mainBranch.id },
          select: { code: true },
        })
      ).map((a: { code: string }) => a.code)
    );
    const legacyAccounts = await prisma.account.findMany({
      where: { branchId: null },
      select: { id: true, code: true },
    });
    let adopted = 0;
    for (const account of legacyAccounts) {
      if (mainCodes.has(account.code)) continue;
      await prisma.account.update({
        where: { id: account.id },
        data: { branchId: mainBranch.id },
      });
      mainCodes.add(account.code);
      adopted += 1;
    }
    if (adopted > 0) log(`adopted ${adopted} legacy account(s) into MAIN`);

    // 3. COA copy per branch (standard COA + inter-branch ledgers).
    const coaDefinitions = [...STANDARD_COA_DEFINITIONS, ...INTER_BRANCH_ACCOUNTS];
    const accountIdsByBranch = new Map<string, Map<string, string>>();
    for (const branch of branches) {
      accountIdsByBranch.set(
        branch.code,
        await seedBranchCoa(prisma, branch.id, branch.code, coaDefinitions)
      );
    }

    // 4. Users: super admin (admin + branchId null) and branch staff.
    const superAdmin = await upsertDemoUser(prisma, passwordHash, {
      name: "Demo Super Admin",
      username: "superadmin",
      email: "superadmin@demo.local",
      role: "admin",
      designation: "Super Administrator (Demo)",
      department: "Executive Management",
      badgeColor: "bg-purple-600 text-white",
      branchId: null,
    });

    const userIdByUsername = new Map<string, string>();
    for (const branch of branches) {
      for (const staff of BRANCH_STAFF) {
        const username =
          staff.role === "branch_admin"
            ? `admin.${branch.slug}`
            : `${staff.role}.${branch.slug}`;
        const user = await upsertDemoUser(prisma, passwordHash, {
          name: `Demo ${branch.city} ${staff.label}`,
          username,
          email: `${username}@demo.local`,
          role: staff.role,
          designation: `${staff.label} - ${branch.name} (Demo)`,
          department: staff.department,
          badgeColor: staff.badgeColor,
          branchId: branch.id,
        });
        userIdByUsername.set(username, user.id);
      }
    }

    // 5. One explicit multi-branch grant to demo UserBranchAccess:
    //    the Main manager may also work in Lahore.
    const mainManagerId = userIdByUsername.get("manager.main");
    const lahore = branches.find((b) => b.code === "LHR")!;
    if (mainManagerId) {
      const grant = await prisma.userBranchAccess.findFirst({
        where: { userId: mainManagerId, branchId: lahore.id },
      });
      if (!grant) {
        await prisma.userBranchAccess.create({
          data: {
            userId: mainManagerId,
            branchId: lahore.id,
            grantedById: superAdmin.id,
          },
        });
        log("granted manager.main access to Lahore Branch (UserBranchAccess demo)");
      }
    }

    // 6. Transfer approval config (contract default: mixed_limit).
    //    Create-only: never overwrite a locally tuned setting.
    const approvalSetting = await prisma.appSetting.findUnique({
      where: { key: "branch_transfer_approval" },
    });
    if (!approvalSetting) {
      await prisma.appSetting.create({
        data: {
          key: "branch_transfer_approval",
          value: {
            stock: { mode: "mixed_limit", limit: 50000 },
            cash: { mode: "mixed_limit", limit: 100000 },
          },
          updatedBy: "seed-demo",
        },
      });
      log("created branch_transfer_approval setting (mixed_limit demo defaults)");
    }

    // 7. Per-branch cash, technicians and jobs; shared opening stock.
    for (const [index, branch] of branches.entries()) {
      await seedBranchCash(prisma, branch, accountIdsByBranch.get(branch.code)!);
      const tech1 = await upsertTechnician(prisma, passwordHash, branch, 1);
      await upsertTechnician(prisma, passwordHash, branch, 2);
      await seedBranchJobs(prisma, branch, tech1.id, index + 1);
    }
    await seedBranchStock(prisma, branches);

    // 8. Summary (counts read back from the database).
    log("done. Demo logins (ENABLE_DEMO_LOGIN=true required):");
    log(
      `  password: ${
        process.env.DEMO_SEED_PASSWORD
          ? "value of DEMO_SEED_PASSWORD"
          : '"Demo@12345" (default; set DEMO_SEED_PASSWORD to change)'
      }`
    );
    log("  superadmin            role=admin        branch=ALL (super admin)");
    for (const branch of branches) {
      const [users, jobs, stockRows] = await Promise.all([
        prisma.erpUser.count({ where: { branchId: branch.id } }),
        prisma.job.count({ where: { branchId: branch.id } }),
        prisma.stockLedger.count({
          where: { branchId: branch.id, refType: "branch_demo_opening" },
        }),
      ]);
      log(
        `  admin.${branch.slug.padEnd(14)} role=branch_admin branch=${branch.code} ` +
          `(+ manager/accountant/storekeeper/dispatcher.${branch.slug}, ` +
          `tech1/tech2.${branch.slug} mobile)`
      );
      log(
        `    ${branch.code}: ${users} branch users, ${jobs} demo jobs, ` +
          `${stockRows} opening stock rows, opening cash PKR ` +
          `${branch.openingCash.toLocaleString("en-PK")} + bank PKR ` +
          `${branch.openingBank.toLocaleString("en-PK")}`
      );
    }
    log("Re-running this seed is safe (idempotent) and resets demo passwords.");
  } finally {
    await prisma.$disconnect();
  }
}

// Only run when executed directly (tsx scripts/multi-branch/seed-demo.ts),
// not when imported by a test that wants assertLocalDatabaseUrl.
const invokedPath = (process.argv[1] || "").replace(/\\/g, "/");
if (/scripts\/multi-branch\/seed-demo\.(ts|js|mts|mjs)$/.test(invokedPath)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
