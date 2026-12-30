-- Module 15 ERP contract: site asset/tool requests from Field Companion.
-- Additive + idempotent. Approval in ERP (flow asset_request_decide);
-- issue itself stays the existing issue_asset custody path.
BEGIN;
CREATE TABLE IF NOT EXISTS "ProjectAssetRequest" (
  "id"           TEXT PRIMARY KEY,
  "projectId"    TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "assetName"    TEXT NOT NULL,
  "quantity"     DOUBLE PRECISION NOT NULL DEFAULT 1,
  "purpose"      TEXT,
  "neededByDate" TIMESTAMP(3),
  "status"       TEXT NOT NULL DEFAULT 'requested', -- requested | approved | rejected | issued | cancelled
  "requestedById" TEXT,
  "requestedByName" TEXT,
  "decidedBy"    TEXT,
  "decidedAt"    TIMESTAMP(3),
  "decisionNote" TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "ProjectAssetRequest_project_status_idx"
  ON "ProjectAssetRequest"("projectId", "status", "createdAt" DESC);
COMMIT;
