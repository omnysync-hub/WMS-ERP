import { NextRequest } from "next/server";

/**
 * ZKBio Time integration helpers.
 *
 * Device punches live in their own table (DevicePunch), separate from
 * AttendanceLog — decided 2026-11-16. A poller on the client-office PC
 * pushes punches to the ERP; it authenticates with a shared sync token
 * sent in the `x-zkbio-sync-token` header. The token value lives only
 * in the server environment (ZKBIO_SYNC_TOKEN) and in the poller's
 * local config on the client PC — never in the database or the repo.
 */

export type SyncTokenCheck = "ok" | "not_configured" | "invalid";

export function checkSyncToken(req: NextRequest): SyncTokenCheck {
  const expected = process.env.ZKBIO_SYNC_TOKEN;
  if (!expected) return "not_configured";
  const provided = req.headers.get("x-zkbio-sync-token");
  if (!provided) return "invalid";
  // Length-guard then plain compare; the token is a high-entropy secret
  // and this endpoint is additionally rate-limited by batch size.
  if (provided.length !== expected.length) return "invalid";
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0 ? "ok" : "invalid";
}

/**
 * Map a ZKBio punch to the ERP punch type. The display string is the
 * most reliable signal ("Check In" / "Check Out" / break & overtime
 * variants); the numeric punch_state code is the fallback
 * (ZKTeco convention: 0 = check in, 1 = check out). Everything else
 * is OTHER, with the raw values preserved on the DevicePunch row.
 */
export function mapPunchType(
  rawState: string | null | undefined,
  displayText: string | null | undefined
): "CHECK_IN" | "CHECK_OUT" | "OTHER" {
  const text = (displayText || "").trim().toLowerCase().replace(/[-_]/g, " ");
  if (text === "check in") return "CHECK_IN";
  if (text === "check out") return "CHECK_OUT";
  if (text && !text.startsWith("check")) return "OTHER";
  const code = (rawState ?? "").toString().trim();
  if (code === "0") return "CHECK_IN";
  if (code === "1") return "CHECK_OUT";
  return "OTHER";
}

/**
 * Machine-per-branch (multi-branch 2026-12-15): each biometric terminal
 * belongs to one branch. A branch registers its terminals in
 * `Branch.settings.zkbioTerminals` — an array of terminal serials /
 * aliases, or objects like `{ "serial": "NYU...", "alias": "Gate 1" }`
 * (`deviceSerials` / `terminals` spellings also accepted). Punch branch
 * resolution order at ingest:
 *   1. explicit branchId / branchCode sent by the poller for that machine
 *   2. the mapped employee's branch
 *   3. the terminal's registered branch (covers unmapped codes)
 *   4. Main Branch (legacy default)
 */
export interface TerminalBranchRow {
  id: string;
  code: string;
  isMain: boolean;
  settings: unknown;
}

function terminalKeys(settings: unknown): string[] {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return [];
  }
  const root = settings as Record<string, unknown>;
  const keys: string[] = [];
  for (const field of ["zkbioTerminals", "deviceSerials", "terminals"]) {
    const list = root[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) {
        keys.push(entry.trim().toLowerCase());
      } else if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        for (const k of ["serial", "terminalSn", "sn", "alias", "terminalAlias"]) {
          if (typeof e[k] === "string" && (e[k] as string).trim()) {
            keys.push((e[k] as string).trim().toLowerCase());
          }
        }
      }
    }
  }
  return keys;
}

/** Branch id registered for a terminal serial/alias, or null. */
export function branchIdForTerminal(
  branches: TerminalBranchRow[],
  terminalSn: string | null | undefined,
  terminalAlias: string | null | undefined
): string | null {
  const wanted = [terminalSn, terminalAlias]
    .filter((v): v is string => !!v && !!v.trim())
    .map((v) => v.trim().toLowerCase());
  if (wanted.length === 0) return null;
  for (const branch of branches) {
    const keys = terminalKeys(branch.settings);
    if (wanted.some((w) => keys.includes(w))) return branch.id;
  }
  return null;
}
