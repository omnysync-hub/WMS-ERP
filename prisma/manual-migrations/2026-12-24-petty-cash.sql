-- ============================================================================
-- Module 07 — Petty cash request chain (SQL PROPOSAL, 2026-12-24)
-- DO NOT APPLY blindly: integrator reviews, backs up, then applies once.
-- No prisma/schema.prisma change is required for the code in
-- src/lib/services/PettyCashService.ts (raw SQL); matching Prisma models can
-- be added later with exactly these table/column names.
--
-- Chain: request -> AM/PM approve -> accountant release -> daily entries /
-- slips -> statement submit -> AM/PM statement approve -> accountant clear
-- -> new request only after cleared.
--
-- GL (posted by the service through AccountsPostingService, never here):
--   top-up   Dr 11102 Petty Cash            Cr 11101/11103/11104 (whitelist)
--   release  Dr 11202 Employee Advances     Cr 11102   (party = holder)
--   clear    Dr expense accounts (per entry category)
--            Dr 11102 (cash returned)       Cr 11202 (spent + returned)
--            excess spend: Cr 21103 Technician Payable for the excess part
--   settle   Dr 11102                       Cr 11202   (shortfall repaid)
--   pay      Dr 21103                       Cr 11102   (excess claim paid)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "PettyCashSequence" (
  "kind"    text NOT NULL,               -- 'request'
  "year"    integer NOT NULL,            -- PKT year of the slip series
  "nextSeq" integer NOT NULL DEFAULT 1,
  PRIMARY KEY ("kind", "year")
);

CREATE TABLE IF NOT EXISTS "PettyCashRequest" (
  "id"                  text PRIMARY KEY,
  "slipNumber"          text NOT NULL UNIQUE,          -- PC-YYYY-NNNN, never reused
  "projectId"           text,                          -- NULL = office float
  "requesterKey"        text NOT NULL,                 -- employee id, else ERP user id
  "requesterEmployeeId" text,
  "requesterName"       text NOT NULL,
  "purpose"             text NOT NULL,
  "requestedAmount"     numeric(14,2) NOT NULL CHECK ("requestedAmount" > 0),
  "approvedAmount"      numeric(14,2) CHECK ("approvedAmount" IS NULL OR "approvedAmount" > 0),
  "releasedAmount"      numeric(14,2) NOT NULL DEFAULT 0 CHECK ("releasedAmount" >= 0),
  "spentAmount"         numeric(14,2) NOT NULL DEFAULT 0 CHECK ("spentAmount" >= 0),
  "returnedAmount"      numeric(14,2) NOT NULL DEFAULT 0 CHECK ("returnedAmount" >= 0),
  "shortfallAmount"     numeric(14,2) NOT NULL DEFAULT 0 CHECK ("shortfallAmount" >= 0),
  "excessAmount"        numeric(14,2) NOT NULL DEFAULT 0 CHECK ("excessAmount" >= 0),
  "status"              text NOT NULL DEFAULT 'requested'
    CHECK ("status" IN ('requested','approved','released','statement_submitted',
                        'statement_approved','partially_cleared','claim_payable',
                        'cleared','rejected','cancelled')),
  "businessDate"        text NOT NULL,                 -- PKT YYYY-MM-DD of the request
  "approvedBy"          text,
  "approvedByRole"      text,                          -- 'AM' | 'PM' | role name
  "approvedAt"          timestamptz,
  "rejectedBy"          text,
  "rejectedAt"          timestamptz,
  "rejectReason"        text,
  "releasedBy"          text,
  "releasedAt"          timestamptz,
  "releaseJournalId"    text,
  "statementSubmittedAt" timestamptz,
  "statementApprovedBy" text,
  "statementApprovedAt" timestamptz,
  "clearedBy"           text,
  "clearedAt"           timestamptz,
  "clearJournalId"      text,
  "settleJournalId"     text,
  "payJournalId"        text,
  "notes"               text,
  "idempotencyKey"      text UNIQUE,                   -- create replay guard
  "createdAt"           timestamptz NOT NULL DEFAULT now(),
  "updatedAt"           timestamptz NOT NULL DEFAULT now()
);

-- "New request only after previous cleared" — enforced by the database, not
-- just the service: one OPEN request per person, and one OPEN request per
-- project. partially_cleared / claim_payable still block (money outstanding).
CREATE UNIQUE INDEX IF NOT EXISTS "PettyCashRequest_one_open_per_requester"
  ON "PettyCashRequest" ("requesterKey")
  WHERE "status" IN ('requested','approved','released','statement_submitted',
                     'statement_approved','partially_cleared','claim_payable');

CREATE UNIQUE INDEX IF NOT EXISTS "PettyCashRequest_one_open_per_project"
  ON "PettyCashRequest" ("projectId")
  WHERE "projectId" IS NOT NULL
    AND "status" IN ('requested','approved','released','statement_submitted',
                     'statement_approved','partially_cleared','claim_payable');

CREATE INDEX IF NOT EXISTS "PettyCashRequest_status_idx"  ON "PettyCashRequest" ("status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "PettyCashRequest_project_idx" ON "PettyCashRequest" ("projectId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "PettyCashRequest_date_idx"    ON "PettyCashRequest" ("businessDate");

CREATE TABLE IF NOT EXISTS "PettyCashEntry" (
  "id"            text PRIMARY KEY,
  "requestId"     text NOT NULL REFERENCES "PettyCashRequest"("id") ON DELETE CASCADE,
  "projectId"     text,
  "title"         text NOT NULL,
  "head"          text NOT NULL DEFAULT 'petty_cash'
    CHECK ("head" IN ('material','labour','petty_cash','transport','other')),
  "category"      text,                                -- expense category code, e.g. FOOD
  "amount"        numeric(14,2) NOT NULL CHECK ("amount" > 0),
  "expenseDate"   text NOT NULL,                       -- PKT YYYY-MM-DD the spend belongs to
  "receiptUrl"    text NOT NULL,                       -- receipt photo is mandatory
  "receiptHash"   text NOT NULL,                       -- sha256(receiptUrl)
  "fingerprint"   text NOT NULL,                       -- sha256(requester|date|amount|title)
  "status"        text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active','void')),
  "voidReason"    text,
  "createdBy"     text NOT NULL,
  "createdAt"     timestamptz NOT NULL DEFAULT now()
);

-- Double-count guards at the database level:
-- same holder + same day + same amount + same normalised title can only be
-- entered once across ALL petty requests; the same receipt photo + amount
-- likewise. Voiding an entry frees its fingerprint (status filter).
CREATE UNIQUE INDEX IF NOT EXISTS "PettyCashEntry_fingerprint_unique"
  ON "PettyCashEntry" ("fingerprint") WHERE "status" = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS "PettyCashEntry_receipt_unique"
  ON "PettyCashEntry" ("receiptHash", "amount") WHERE "status" = 'active';
CREATE INDEX IF NOT EXISTS "PettyCashEntry_request_idx" ON "PettyCashEntry" ("requestId", "createdAt");

-- Append-only audit trail of every transition (who / when / amount / journal).
CREATE TABLE IF NOT EXISTS "PettyCashEvent" (
  "id"             text PRIMARY KEY,
  "requestId"      text REFERENCES "PettyCashRequest"("id") ON DELETE CASCADE,
  "action"         text NOT NULL,   -- create/approve/reject/cancel/release/add_entry/
                                    -- void_entry/submit_statement/reopen_statement/
                                    -- approve_statement/clear/settle_shortfall/pay_excess/
                                    -- topup/daily_close
  "actorId"        text NOT NULL,
  "actorName"      text NOT NULL,
  "actorRole"      text NOT NULL,
  "amount"         numeric(14,2),
  "journalId"      text,
  "notes"          text,
  "idempotencyKey" text UNIQUE,     -- money-action replay guard
  "createdAt"      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "PettyCashEvent_request_idx" ON "PettyCashEvent" ("requestId", "createdAt");

-- Daily petty sheet close: counted cash vs book (GL 11102), variance, lock.
-- Once a PKT date is closed, no petty money action may post into that date
-- (service enforces; actions always carry today's PKT date).
CREATE TABLE IF NOT EXISTS "PettyCashDailyClose" (
  "date"         text PRIMARY KEY,                    -- PKT YYYY-MM-DD
  "opening"      numeric(14,2) NOT NULL,
  "topups"       numeric(14,2) NOT NULL DEFAULT 0,
  "releases"     numeric(14,2) NOT NULL DEFAULT 0,
  "returns"      numeric(14,2) NOT NULL DEFAULT 0,
  "excessPaid"   numeric(14,2) NOT NULL DEFAULT 0,
  "otherNet"     numeric(14,2) NOT NULL DEFAULT 0,    -- legacy 11102 movements
  "closingBook"  numeric(14,2) NOT NULL,
  "countedCash"  numeric(14,2) NOT NULL CHECK ("countedCash" >= 0),
  "variance"     numeric(14,2) NOT NULL,              -- counted - book
  "closedBy"     text NOT NULL,
  "closedAt"     timestamptz NOT NULL DEFAULT now(),
  "notes"        text
);

COMMIT;

-- Verification (run after apply):
--   SELECT tablename FROM pg_tables WHERE tablename LIKE 'PettyCash%';
--   SELECT indexname FROM pg_indexes WHERE tablename = 'PettyCashRequest';
