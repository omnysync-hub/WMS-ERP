"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Download,
  Eye,
  X,
  Code2,
  ArrowRight,
  FileText,
} from "lucide-react";
import { realtimeSync, notifySync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";
import { formatPktDate, formatPktDateTime, pktDateString } from "@/lib/pktTime";
import { useRole } from "@/contexts/RoleContext";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import PageHeader from "@/components/layout/PageHeader";
import { cn } from "@/lib/utils";
import { Dot, Empty, Initials, Kpi, look, Ref, Ring, SearchBox, Two } from "@/components/ui/Look";

interface RollbackRecord {
  id: string;
  timestamp: string;
  entityType: string;
  entityId: string;
  entityNumber: string;
  action: string;
  actorName: string;
  actorRole: string;
  stateBefore: string;
  stateAfter: string;
  status: "ACTIVE" | "ROLLED_BACK";
  rolledBackAt?: string | null;
  rolledBackBy?: string | null;
  canRollback: boolean;
  reason?: string | null;
}

// Key mapping dictionary for layman-friendly labels
const FIELD_LABELS: Record<string, string> = {
  status: "Job Status",
  assignedTechnicianId: "Assigned Technician",
  technicianId: "Technician",
  technicianName: "Technician Name",
  discountAmount: "Discount Amount",
  discountReason: "Discount Reason",
  qualityFlag: "Quality Inspection Flag",
  oldRate: "Original Price / Rate",
  newRate: "New Discounted Rate",
  rate: "Unit Rate",
  price: "Price",
  cost: "Cost",
  totalAmount: "Total Amount",
  amount: "Amount",
  paidAmount: "Paid Amount",
  balance: "Balance Due",
  itemId: "Item Reference",
  itemName: "Item Name",
  action: "Action Taken",
  reason: "Reason",
  notes: "Notes / Remarks",
  note: "Note",
  customerName: "Customer Name",
  jobNumber: "Job Reference #",
  invoiceNumber: "Invoice Reference #",
  meta: "Transaction Details",
};

function formatFieldKey(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  return key
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]+/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase())
    .trim();
}

function isCurrencyField(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.includes("amount") ||
    lower.includes("rate") ||
    lower.includes("price") ||
    lower.includes("cost") ||
    lower.includes("total") ||
    lower.includes("balance") ||
    lower.includes("discount") ||
    lower.includes("fee")
  );
}

function safeParseJson(raw: any) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function formatActionText(action: string): string {
  if (!action) return "";
  return action
    .replace(/item_discount_approved/gi, "Item Discount Approved")
    .replace(/job_created/gi, "Job Created")
    .replace(/job_assigned/gi, "Job Assigned")
    .replace(/job_completed/gi, "Job Completed")
    .replace(/->/g, "→")
    .replace(/inprogress/gi, "In Progress");
}

/** "ITEM_DISCOUNT_APPROVED" or "inProgress" as plain words. */
function plain(raw: unknown): string {
  const s = String(raw ?? "").trim().replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\binprogress\b/gi, "in progress").replace(/\s+/g, " ").toLowerCase();
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

/** Short name of what happened. The number and the two statuses have their own places in the row. */
function whatHappened(action: string): string {
  const move = String(action || "").match(/status transition:\s*.+?(?:→|->)\s*[^(]*(?:\((.+)\))?\s*$/i);
  return plain(move ? move[1] || "Status changed" : formatActionText(action));
}

const TYPE_WORDS: Record<string, string> = {
  Job: "Job", InventoryRequest: "Stock request", StockReturn: "Stock return", Discount: "Discount", Expense: "Expense", JournalEntry: "Journal entry",
};

/** The one thing that changed, short enough for the list: the status if it moved, else the first changed field. */
function shortChange(before: unknown, after: unknown): { label: string; from: string; to: string } | null {
  const b = safeParseJson(before), a = safeParseJson(after);
  if (!a || typeof a !== "object") return null;
  const was = b && typeof b === "object" ? (b as Record<string, any>) : {};
  const simple = (v: any) => v === null || v === undefined || typeof v !== "object";
  const keys = Object.keys(a).filter((k) => simple((a as any)[k]) && simple(was[k]) && !/id$/i.test(k) && String(was[k] ?? "") !== String((a as any)[k] ?? ""));
  const key = keys.find((k) => k === "status") || keys[0];
  if (!key) return null;
  const words = (v: any) => {
    if (v === null || v === undefined || v === "") return "Empty";
    if (typeof v === "boolean") return v ? "Yes" : "No";
    if (typeof v === "number") return isCurrencyField(key) ? `PKR ${v.toLocaleString()}` : v.toLocaleString();
    if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return formatPktDate(new Date(v));
    const t = key === "status" ? plain(v) : String(v);
    return t.length > 24 ? `${t.slice(0, 23)}\u2026` : t;
  };
  return { label: key === "status" ? "" : formatFieldKey(key), from: b ? words(was[key]) : "New", to: words((a as any)[key]) };
}

function formatFieldValue(key: string, value: any): React.ReactNode {
  if (value === null || value === undefined || value === "") {
    return <span className="text-[#A1A1AA] italic text-[12px]">None / Not set</span>;
  }

  if (typeof value === "boolean") {
    return value ? (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[12px] font-bold bg-[#F6F7F8] text-[#0A624C]">
        Yes
      </span>
    ) : (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[12px] font-bold bg-zinc-100 text-zinc-700">
        No
      </span>
    );
  }

  if (typeof value === "number") {
    if (isCurrencyField(key)) {
      return (
        <span className="font-semibold font-mono text-[#18181B]">
          PKR {value.toLocaleString()}
        </span>
      );
    }
    return <span className="font-semibold font-mono text-[#18181B]">{value.toLocaleString()}</span>;
  }

  if (typeof value === "string") {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "status") {
      const statusColors: Record<string, string> = {
        inprogress: "bg-[#F6F7F8] text-[#27272A] border-[#E7E9ED]",
        assigned: "bg-[#F6F7F8] text-[#27272A] border-[#E7E9ED]",
        created: "bg-zinc-100 text-zinc-700 border-zinc-200",
        completed: "bg-[#F6F7F8] text-[#0A624C] border-[#E7E9ED]",
        paused: "bg-[#FDF0D5] text-[#8A5200] border-[#F3DDB0]",
        cancelled: "bg-[#F6F7F8] text-[#52525B] border-[#E7E9ED]",
      };
      const colorClass =
        statusColors[value.toLowerCase()] || "bg-zinc-100 text-zinc-800 border-zinc-200";
      const label = value.replace(/([A-Z])/g, " $1").trim();
      return (
        <span
          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold border ${colorClass}`}
        >
          {label}
        </span>
      );
    }

    if (lowerKey === "action") {
      return (
        <span className="font-semibold text-[#27272A] bg-[#F6F7F8] border border-[#E7E9ED] px-2 py-0.5 rounded-md text-[12px]">
          {value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase())}
        </span>
      );
    }

    // Shorten raw UUIDs
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      return (
        <span
          className="font-mono text-[12px] text-[#71717A] bg-[#F4F4F5] px-1.5 py-0.5 rounded border border-[#EDEDED]"
          title={value}
        >
          #{value.slice(0, 8)}...
        </span>
      );
    }

    return <span className="font-medium text-[#18181B]">{value}</span>;
  }

  // Nested object or array
  if (typeof value === "object") {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return <span className="text-[#A1A1AA] italic text-[12px]">Empty list</span>;
      }
      return (
        <div className="space-y-1">
          {value.map((item, idx) => (
            <div key={idx} className="p-1.5 bg-white/60 rounded border border-[#EDEDED] text-[12px]">
              {typeof item === "object" ? JSON.stringify(item) : String(item)}
            </div>
          ))}
        </div>
      );
    }

    // Object
    return (
      <div className="p-2.5 bg-[#F9FAFB] rounded-xl border border-[#EDEDED] space-y-1.5 mt-1">
        {Object.entries(value).map(([subKey, subVal]) => (
          <div
            key={subKey}
            className="flex items-center justify-between gap-2 py-1 border-b border-zinc-100 last:border-none"
          >
            <span className="text-[#71717A] text-[12px] font-medium">{formatFieldKey(subKey)}:</span>
            <span className="text-right">{formatFieldValue(subKey, subVal)}</span>
          </div>
        ))}
      </div>
    );
  }

  return <span>{String(value)}</span>;
}

function LaymanStateCard({
  title,
  subtitle,
  variant,
  data,
}: {
  title: string;
  subtitle: string;
  variant: "prior" | "current";
  data: any;
}) {
  const isPrior = variant === "prior";
  const borderColor = isPrior ? "border-[#E7E9ED]" : "border-[#E7E9ED]";
  const bgHeader = isPrior ? "bg-[#F6F7F8] text-[#0A624C]" : "bg-[#F6F7F8] text-[#52525B]";
  const badgeClass = isPrior
    ? "bg-[#F6F7F8] text-[#0A624C] border-[#E7E9ED]"
    : "bg-[#F6F7F8] text-[#52525B] border-[#E7E9ED]";

  if (!data || typeof data !== "object") {
    return (
      <div className={`border ${borderColor} rounded-2xl p-4 bg-white flex flex-col shadow-2xs`}>
        <div className={`p-2.5 rounded-xl ${bgHeader} font-bold text-xs flex items-center justify-between`}>
          <span>{title}</span>
          <span className={`text-[12px] px-2 py-0.5 rounded-full font-mono border ${badgeClass}`}>{subtitle}</span>
        </div>
        <p className="p-3 text-xs text-[#71717A] italic">No structured data found in snapshot.</p>
      </div>
    );
  }

  const entries = Object.entries(data);
  const primitiveEntries = entries.filter(([_, v]) => typeof v !== "object" || v === null);
  const nestedEntries = entries.filter(([_, v]) => typeof v === "object" && v !== null);

  return (
    <div className={`border ${borderColor} rounded-2xl overflow-hidden bg-white flex flex-col shadow-2xs`}>
      <div className={`p-3.5 border-b ${borderColor} ${bgHeader} flex items-center justify-between`}>
        <div className="flex items-center gap-1.5 font-bold text-xs">
          {isPrior ? <CheckCircle2 className="w-4 h-4 text-[#0A624C]" /> : <AlertTriangle className="w-4 h-4 text-[#52525B]" />}
          <span>{title}</span>
        </div>
        <span className={`text-[12px] px-2 py-0.5 rounded-full font-bold border ${badgeClass}`}>
          {subtitle}
        </span>
      </div>

      <div className="p-4 space-y-3 flex-1 overflow-y-auto max-h-[380px]">
        {primitiveEntries.length === 0 && nestedEntries.length === 0 && (
          <p className="text-[#71717A] text-xs italic">No attributes recorded in snapshot.</p>
        )}

        {/* Regular Field Rows */}
        <div className="space-y-1 divide-y divide-[#F4F4F5]">
          {primitiveEntries.map(([key, val]) => (
            <div key={key} className="flex items-center justify-between py-2 first:pt-0 gap-3">
              <span className="text-xs font-semibold text-[#71717A]">{formatFieldKey(key)}</span>
              <div className="text-right">{formatFieldValue(key, val)}</div>
            </div>
          ))}
        </div>

        {/* Nested Objects (e.g. Transaction Details / Meta) */}
        {nestedEntries.map(([nestedKey, nestedVal]) => (
          <div key={nestedKey} className="mt-3 pt-2.5 border-t border-zinc-200">
            <div className="flex items-center gap-1.5 mb-2">
              <FileText className="w-3.5 h-3.5 text-[#27272A]" />
              <span className="text-[12px] font-semibold text-[#18181B]">
                {formatFieldKey(nestedKey)}
              </span>
            </div>
            {formatFieldValue(nestedKey, nestedVal)}
          </div>
        ))}
      </div>
    </div>
  );
}

function DifferencesBanner({ beforeObj, afterObj }: { beforeObj: any; afterObj: any }) {
  const flatten = (obj: any, prefix = ""): Record<string, any> => {
    if (!obj || typeof obj !== "object") return {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        Object.assign(out, flatten(v, `${prefix}${k}.`));
      } else {
        out[`${prefix}${k}`] = v;
      }
    }
    return out;
  };

  const flatBefore = flatten(beforeObj);
  const flatAfter = flatten(afterObj);
  const keys = Array.from(new Set([...Object.keys(flatBefore), ...Object.keys(flatAfter)]));

  const diffs: { key: string; label: string; before: any; after: any }[] = [];
  for (const k of keys) {
    const b = flatBefore[k];
    const a = flatAfter[k];
    if (JSON.stringify(b) !== JSON.stringify(a)) {
      if (k.endsWith("Id") && b && a) continue;
      const label = k.split(".").map(formatFieldKey).join(" › ");
      diffs.push({ key: k, label, before: b, after: a });
    }
  }

  if (diffs.length === 0) {
    return (
      <div className="p-3 bg-[#F6F7F8] border border-[#E7E9ED] rounded-xl text-[#27272A] text-xs flex items-center gap-2">
        <span>No simple field changed. The full before and after are below.</span>
      </div>
    );
  }

  return (
    <div className="p-3.5 bg-[#FDF0D5] border border-[#F3DDB0] rounded-xl space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-bold text-[#8A5200]">
        <span>What changed</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
        {diffs.map((d, i) => (
          <div key={i} className="bg-white p-2.5 rounded-lg border border-[#F3DDB0] shadow-2xs flex items-center justify-between gap-2">
            <span className="font-bold text-[#18181B] text-xs">{d.label}:</span>
            <div className="flex items-center gap-1.5 text-right font-medium">
              <span className="line-through text-[#52525B] font-mono text-xs">
                {d.before === null || d.before === undefined
                  ? "None"
                  : typeof d.before === "number" && isCurrencyField(d.key)
                  ? `PKR ${d.before.toLocaleString()}`
                  : String(d.before)}
              </span>
              <ArrowRight className="w-3.5 h-3.5 text-[#71717A] shrink-0" />
              <span className="text-[#0A624C] font-bold font-mono text-xs">
                {d.after === null || d.after === undefined
                  ? "None"
                  : typeof d.after === "number" && isCurrencyField(d.key)
                  ? `PKR ${d.after.toLocaleString()}`
                  : String(d.after)}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function AuditHubPage() {
  const { currentPersona, hasPermission } = useRole();
  const canViewAudit = hasPermission("audit.view_logs");
  const canRollbackPerm = hasPermission("audit.rollback");
  const canClearAudit = hasPermission("audit.clear");

  // Rollback state
  const [rollbacks, setRollbacks] = useState<RollbackRecord[]>([]);
  const [rollbackLoading, setRollbackLoading] = useState(true);
  const [rollbackSearch, setRollbackSearch] = useState("");
  const [rollbackEntityFilter, setRollbackEntityFilter] = useState("ALL");
  const [rollbackStatusFilter, setRollbackStatusFilter] = useState("ALL");

  // Actor id → display name resolution. Some audit rows were recorded with
  // the actor's raw user/employee UUID in actorName; resolve those against
  // the users and employees directories (read-only) so the table shows
  // names instead of UUIDs. Unresolvable ids fall back to a shortened form.
  const [actorNameById, setActorNameById] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const map: Record<string, string> = {};
      try {
        const res = await fetch("/api/users");
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data?.users)) {
          for (const u of data.users) {
            if (u?.id && u?.name) map[u.id] = u.name;
          }
        }
      } catch {
        // Directory unavailable for this role — ids stay shortened.
      }
      try {
        const res = await fetch("/api/hrm/employees");
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data?.employees)) {
          for (const e of data.employees) {
            if (e?.id && e?.name && !map[e.id]) map[e.id] = e.name;
          }
        }
      } catch {
        // Directory unavailable for this role — ids stay shortened.
      }
      if (!cancelled) setActorNameById(map);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const displayActorName = useCallback(
    (raw: string | null | undefined): string => {
      const value = (raw || "").trim();
      if (!value) return "System";
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (UUID_RE.test(value)) {
        return actorNameById[value] || `${value.slice(0, 8)}…`;
      }
      return value;
    },
    [actorNameById]
  );

  // Selected item for Diff / Rollback Modal
  const [selectedRollback, setSelectedRollback] = useState<RollbackRecord | null>(null);
  const [isDiffModalOpen, setIsDiffModalOpen] = useState(false);
  const [diffViewMode, setDiffViewMode] = useState<"layman" | "raw">("layman");
  const [rollbackReason, setRollbackReason] = useState("");
  const [isExecutingRollback, setIsExecutingRollback] = useState(false);
  const [rollbackSuccessMsg, setRollbackSuccessMsg] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [serverStats, setServerStats] = useState<any>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Fetch Rollbacks
  const fetchRollbacks = useCallback(async () => {
    try {
      setRollbackLoading(true);
      const params = new URLSearchParams({ tab: "rollbacks" });
      if (rollbackSearch) params.set("search", rollbackSearch);
      if (rollbackEntityFilter !== "ALL") params.set("entityType", rollbackEntityFilter);
      const res = await fetch(`/api/audit?${params.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed to load audit log (${res.status})`);
      setRollbacks(Array.isArray(data.rollbacks) ? data.rollbacks : []);
      setServerStats(data.stats || null);
      setLoadError("");
    } catch (e: any) {
      console.error("Failed to fetch rollbacks:", e);
      setLoadError(e?.message || "Failed to load audit log.");
    } finally {
      setRollbackLoading(false);
    }
  }, [rollbackSearch, rollbackEntityFilter]);

  useEffect(() => {
    fetchRollbacks();
  }, [fetchRollbacks]);

  // Real-time synchronization
  useEffect(() => {
    const unsub = realtimeSync.subscribe((event) => {
      if (
        event.type === "AUDIT_LOG_UPDATE" ||
        event.type === "JOB_UPDATED" ||
        event.type === "TECHNICIAN_SYNC" ||
        event.type === "INVENTORY_SYNC"
      ) {
        fetchRollbacks();
      }
    });

    return () => {
      unsub();
    };
  }, [fetchRollbacks]);

  // Escape closes the rollback dialog (unless a rollback is executing).
  useEffect(() => {
    if (!isDiffModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isExecutingRollback) setIsDiffModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isDiffModalOpen, isExecutingRollback]);

  // Execute safe rollback
  const handleExecuteRollback = async () => {
    if (!selectedRollback) return;
    try {
      setIsExecutingRollback(true);
      const res = await fetch("/api/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "rollback",
          rollbackLogId: selectedRollback.id,
          rollbackId: selectedRollback.id,
          reason: rollbackReason || "User executed manual rollback via Audit Hub",
          actorName: currentPersona.name,
          actorRole: currentPersona.role.toUpperCase(),
        }),
      });
      const data = await res.json();
      if (data.success) {
        setRollbackSuccessMsg(`Successfully reverted ${selectedRollback.entityNumber} to its prior state.`);
        setIsDiffModalOpen(false);
        fetchRollbacks();
        notifySync("AUDIT_LOG_UPDATE", { rolledBackId: selectedRollback.id });
      } else {
        notify.error(data.error || "Failed to execute rollback.");
      }
    } catch (err: any) {
      notify.error("Error executing rollback: " + err.message);
    } finally {
      setIsExecutingRollback(false);
    }
  };

  // Export CSV
  const handleExportCSV = () => {
    // Exports the currently filtered, loaded rows (API returns at most 100).
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = "ID,Timestamp,EntityType,EntityNumber,Action,ActorName,ActorRole,Status\n";
    const rows = filteredRollbacks
      .map((r) =>
        [r.id, r.timestamp, r.entityType, r.entityNumber, r.action, displayActorName(r.actorName), r.actorRole, r.status]
          .map(esc)
          .join(",")
      )
      .join("\n");
    const blob = new Blob([headers + rows], { type: "text/csv" });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `rollbacks_audit_${pktDateString()}.csv`;
    a.click();
    window.URL.revokeObjectURL(url);
  };

  const handleClearActivities = async () => {
    try {
      setClearing(true);
      const res = await fetch("/api/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_activities" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to clear the activity log.");
      setRollbackSuccessMsg("Activity log cleared.");
      fetchRollbacks();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setClearing(false);
      setConfirmClear(false);
    }
  };

  // Filtered rollbacks
  const filteredRollbacks = rollbacks.filter((r) => {
    if (rollbackStatusFilter !== "ALL" && r.status !== rollbackStatusFilter) return false;
    return true;
  });

  const activeRollbacksCount =
    serverStats?.availableForRollback ?? rollbacks.filter((r) => r.status === "ACTIVE" && r.canRollback).length;
  const revertedRollbacksCount =
    serverStats?.executedRollbacks ?? rollbacks.filter((r) => r.status === "ROLLED_BACK").length;

  if (!canViewAudit) {
    return (
      <div className="space-y-6 pb-12">
        <div className="p-4 bg-[#FDF0D5] border border-[#F3DDB0] rounded-xl text-sm text-[#8A5200]">
          You do not have permission to view the audit log (needs audit.view_logs).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 pb-12">
      <ConfirmDialog
        open={confirmClear}
        title="Clear the entire activity log?"
        message="Every activity-log entry is permanently deleted. Rollback records are not touched. This cannot be undone."
        confirmLabel={clearing ? "Clearing…" : "Clear activity log"}
        danger
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => void handleClearActivities()}
      />
      <PageHeader
        clean
        title="Audit Log"
        subtitle="Every change, who made it, and undo"
        menuItems={canClearAudit ? [{ label: "Clear Activity Log", danger: true, disabled: clearing, onClick: () => setConfirmClear(true) }] : undefined}
        actions={
          <>
            <button type="button" onClick={() => fetchRollbacks()} aria-label="Refresh" title="Refresh" data-audit="Button: Refresh Audit Logs" className={look.btn}><RefreshCw className={cn("h-4 w-4", rollbackLoading && "animate-spin")} /></button>
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={Boolean(loadError) || filteredRollbacks.length === 0}
              title={loadError ? "The log did not load" : filteredRollbacks.length === 0 ? "Nothing to export" : "Exports the rows shown (100 at most)"}
              data-audit="Button: Export Audit CSV"
              className={look.btn}
            >
              <Download className="h-4 w-4" /> Export CSV
            </button>
          </>
        }
      />

      {loadError && (
        <div className="p-3.5 rounded-xl bg-[#F6F7F8] border border-[#E7E9ED] text-[#52525B] text-xs flex items-center justify-between" role="alert">
          <span className="font-medium">Audit log could not load: {loadError}</span>
          <button onClick={() => fetchRollbacks()} className="px-3 py-1.5 rounded-lg bg-rose-700 text-white font-bold">
            Retry
          </button>
        </div>
      )}

      {/* Success Alert Banner */}
      {rollbackSuccessMsg && (
        <div className="p-3.5 rounded-xl bg-[#F6F7F8] border border-[#E7E9ED] text-[#0A624C] text-xs flex items-center justify-between animate-in fade-in">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-[#0A624C] shrink-0" />
            <span>{rollbackSuccessMsg}</span>
          </div>
          <button
            onClick={() => setRollbackSuccessMsg(null)}
            className="text-[#0A624C] hover:text-[#0A624C] font-bold p-1"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        <Kpi label="Changes recorded" value={rollbacks.length} note="Saved with a before and after" />
        <Kpi label="Can be undone" value={activeRollbacksCount} note="Safe to reverse" visual={<Ring value={activeRollbacksCount + revertedRollbacksCount > 0 ? (activeRollbacksCount / (activeRollbacksCount + revertedRollbacksCount)) * 100 : 0} size={36} stroke={5} label="Can be undone" />} />
        <Kpi label="Already undone" value={revertedRollbacksCount} note="Kept in history" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <SearchBox value={rollbackSearch} onChange={setRollbackSearch} placeholder="Reference, action or person" className="w-full sm:w-auto sm:flex-1" />
        <select aria-label="Type" value={rollbackEntityFilter} onChange={(e) => setRollbackEntityFilter(e.target.value)} className={cn(look.input, "!h-9 !w-auto flex-1 sm:flex-none")}>
          <option value="ALL">All types</option>
          {Object.entries(TYPE_WORDS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select aria-label="Status" value={rollbackStatusFilter} onChange={(e) => setRollbackStatusFilter(e.target.value)} className={cn(look.input, "!h-9 !w-auto flex-1 sm:flex-none")}>
          <option value="ALL">All statuses</option>
          <option value="ACTIVE">Not undone</option>
          <option value="ROLLED_BACK">Undone</option>
        </select>
      </div>

      <div className={cn(look.panel, "overflow-hidden")}>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className={look.th}>What changed</th><th className={look.th}>Before and after</th><th className={look.th}>By</th><th className={look.th}>When</th><th className={look.th}>Status</th><th className={look.th}><span className="sr-only">Compare or undo</span></th></tr></thead>
            <tbody>
              {filteredRollbacks.map((item) => {
                const undone = item.status === "ROLLED_BACK";
                const change = shortChange(item.stateBefore, item.stateAfter);
                return (
                  <tr key={item.id} className={look.row}>
                    <td className={look.td}><Two main={whatHappened(item.action)} sub={<>{TYPE_WORDS[item.entityType] || plain(item.entityType)} <Ref className="font-normal text-[#63636B]">{item.entityNumber}</Ref></>} /></td>
                    <td className={look.td}>
                      {change ? (
                        <span className="block">
                          {change.label && <span className="block text-[13px] text-[#63636B]">{change.label}</span>}
                          <span className="flex items-center gap-1.5 whitespace-nowrap text-[13px]"><span className="rounded-md bg-[#F1F2F5] px-2 py-0.5 text-[#52525B]">{change.from}</span><ArrowRight aria-label="to" className="h-3.5 w-3.5 shrink-0 text-[#71717A]" /><span className="rounded-md bg-[#F1F2F5] px-2 py-0.5 font-medium text-[#18181B]">{change.to}</span></span>
                        </span>
                      ) : <span className="text-[13px] text-[#63636B]">{safeParseJson(item.stateAfter)?.status ? "Status did not change" : "Open Compare to see it"}</span>}
                    </td>
                    <td className={look.td}><span className="flex items-center gap-2.5"><Initials name={displayActorName(item.actorName)} size={28} /><Two main={displayActorName(item.actorName)} sub={plain(item.actorRole)} /></span></td>
                    <td className={cn(look.td, "whitespace-nowrap")}>{formatPktDateTime(new Date(item.timestamp))}</td>
                    <td className={look.td}>
                      {undone ? <Two main={<Dot tone="amber" className="whitespace-nowrap">Undone</Dot>} sub={item.rolledBackAt ? formatPktDate(new Date(item.rolledBackAt)) : undefined} />
                        : item.canRollback ? <Dot tone="green" className="whitespace-nowrap">Can undo</Dot>
                        : <Dot className="whitespace-nowrap">Cannot undo</Dot>}
                    </td>
                    <td className={cn(look.td, "text-right")}>
                      <span className="inline-flex gap-2">
                        <button type="button" onClick={() => { setSelectedRollback(item); setIsDiffModalOpen(true); }} data-audit={`Button: Inspect Diff for ${item.entityNumber}`} className={look.btn}><Eye className="h-4 w-4" /> Compare</button>
                        {!undone && item.canRollback && (
                          <button
                            type="button"
                            disabled={!canRollbackPerm}
                            title={canRollbackPerm ? undefined : "Your role cannot undo changes"}
                            onClick={() => { setSelectedRollback(item); setRollbackReason(`Reversion initiated by ${currentPersona.name}`); setIsDiffModalOpen(true); }}
                            data-audit={`Button: Revert ${item.entityNumber}`}
                            className={look.btn}
                          >
                            <RotateCcw className="h-4 w-4" /> Undo
                          </button>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {rollbackLoading && rollbacks.length === 0 ? <p className="py-12 text-center text-sm text-[#63636B]">Loading changes…</p> : filteredRollbacks.length === 0 && <Empty title="No changes found">Try another word or choose all types.</Empty>}
      </div>

      {/* STATE DIFF & ROLLBACK CONFIRMATION MODAL */}
      {isDiffModalOpen && selectedRollback && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-2xl max-w-4xl w-full shadow-2xl border border-[#EDEDED] overflow-hidden flex flex-col max-h-[92vh]">
            {/* Modal Header */}
            <div className="p-4 border-b border-[#EDEDED] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-[#F7F7F8]">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#F6F7F8] text-[#27272A] flex items-center justify-center shrink-0">
                  <RotateCcw className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-[#18181B] tracking-tight">
                    Compare before and after
                  </h3>
                  <p className="text-[12px] text-[#71717A]">
                    <strong className="text-[#18181B]">{selectedRollback.entityNumber}</strong> ({selectedRollback.entityType})
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 self-end sm:self-auto">
                {/* View Switcher: Layman vs Raw JSON */}
                <div className="flex items-center gap-1 bg-[#EDEDED] p-0.5 rounded-xl text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => setDiffViewMode("layman")}
                    className={`px-2.5 py-1 rounded-lg flex items-center gap-1.5 transition text-xs ${
                      diffViewMode === "layman"
                        ? "bg-white text-[#18181B] shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-[#18181B]"
                    }`}
                  >
                    <span>Plain words</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDiffViewMode("raw")}
                    className={`px-2.5 py-1 rounded-lg flex items-center gap-1.5 transition text-xs ${
                      diffViewMode === "raw"
                        ? "bg-white text-[#18181B] shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-[#18181B]"
                    }`}
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#71717A]" />
                    <span>Raw data</span>
                  </button>
                </div>

                <button
                  onClick={() => setIsDiffModalOpen(false)}
                  className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-zinc-200 transition"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4 flex-1 text-xs">
              {/* Mutation Context Summary */}
              <div className="p-3.5 bg-[#F4F4F5] rounded-xl border border-[#EDEDED] grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="col-span-2 sm:col-span-1">
                  <span className="text-[13px] text-[#63636B]">Action</span>
                  <p className="font-semibold text-[#18181B] mt-0.5 text-xs leading-snug">
                    {whatHappened(selectedRollback.action)}
                  </p>
                </div>
                <div>
                  <span className="text-[13px] text-[#63636B]">By</span>
                  <p className="font-semibold text-[#18181B] mt-0.5 text-xs">
                    {displayActorName(selectedRollback.actorName)} ({selectedRollback.actorRole})
                  </p>
                </div>
                <div>
                  <span className="text-[13px] text-[#63636B]">When</span>
                  <p className="font-semibold text-[#18181B] mt-0.5 text-xs">
                    {formatPktDateTime(new Date(selectedRollback.timestamp))}
                  </p>
                </div>
                <div>
                  <span className="text-[13px] text-[#63636B]">Status</span>
                  <div className="mt-0.5">
                    {selectedRollback.status === "ACTIVE" ? (
                      <span className="inline-flex items-center gap-1 text-[12px] font-bold px-2 py-0.5 rounded-full bg-[#F6F7F8] text-[#0A624C] border border-[#E7E9ED]">
                        <CheckCircle2 className="w-3 h-3 text-[#0A624C]" />
                        {selectedRollback.canRollback ? "Can undo" : "Cannot undo"}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[12px] font-bold px-2 py-0.5 rounded-full bg-[#FDF0D5] text-[#8A5200] border border-[#F3DDB0]">
                        <AlertTriangle className="w-3 h-3 text-[#8A5200]" />
                        Undone
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* View 1: Layman-Friendly Formatted Cards */}
              {diffViewMode === "layman" ? (
                <div className="space-y-3.5">
                  {/* Highlight What Changed */}
                  <DifferencesBanner
                    beforeObj={safeParseJson(selectedRollback.stateBefore)}
                    afterObj={safeParseJson(selectedRollback.stateAfter)}
                  />

                  {/* Side-by-side formatted cards */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                    <LaymanStateCard
                      title="Before"
                      subtitle="Undo brings this back"
                      variant="prior"
                      data={safeParseJson(selectedRollback.stateBefore)}
                    />

                    <LaymanStateCard
                      title="After"
                      subtitle="Now"
                      variant="current"
                      data={safeParseJson(selectedRollback.stateAfter)}
                    />
                  </div>
                </div>
              ) : (
                /* View 2: Raw JSON View */
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {/* State Before */}
                  <div className="border border-[#E7E9ED] bg-[#F6F7F8] rounded-xl p-3 flex flex-col">
                    <div className="flex items-center justify-between pb-2 border-b border-[#E7E9ED] text-[#0A624C] font-bold text-xs">
                      <span className="flex items-center gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Before
                      </span>
                      <span className="text-[12px] font-mono">Undo brings this back</span>
                    </div>
                    <pre className="mt-2 text-[12px] font-mono text-[#0A624C] whitespace-pre-wrap overflow-x-auto bg-white/70 p-2.5 rounded-lg border border-[#E7E9ED] flex-1">
                      {(() => {
                        try {
                          return JSON.stringify(JSON.parse(selectedRollback.stateBefore), null, 2);
                        } catch {
                          return selectedRollback.stateBefore;
                        }
                      })()}
                    </pre>
                  </div>

                  {/* State After */}
                  <div className="border border-[#E7E9ED] bg-[#F6F7F8] rounded-xl p-3 flex flex-col">
                    <div className="flex items-center justify-between pb-2 border-b border-[#E7E9ED] text-[#52525B] font-bold text-xs">
                      <span className="flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        After
                      </span>
                      <span className="text-[12px] font-mono">Now</span>
                    </div>
                    <pre className="mt-2 text-[12px] font-mono text-[#52525B] whitespace-pre-wrap overflow-x-auto bg-white/70 p-2.5 rounded-lg border border-[#E7E9ED] flex-1">
                      {(() => {
                        try {
                          return JSON.stringify(JSON.parse(selectedRollback.stateAfter), null, 2);
                        } catch {
                          return selectedRollback.stateAfter;
                        }
                      })()}
                    </pre>
                  </div>
                </div>
              )}

              {/* Rollback Reason Input (if active) */}
              {selectedRollback.status === "ACTIVE" && selectedRollback.canRollback && canRollbackPerm && (
                <div className="space-y-1.5 pt-2">
                  <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-[#52525B] flex items-center gap-2">
                    <RotateCcw className="w-4 h-4 text-[#0D7A5F] shrink-0" />
                    <span>
                      Undo puts the record back to <strong>Before</strong>. Anything changed since then goes back too.
                    </span>
                  </div>

                  <label className="text-xs font-semibold text-[#18181B] block pt-1">
                    Why are you undoing this?
                  </label>
                  <input
                    type="text"
                    value={rollbackReason}
                    onChange={(e) => setRollbackReason(e.target.value)}
                    placeholder="e.g., Job marked complete in error; technician still has 2 AC units to mount tomorrow..."
                    className="w-full text-xs p-2.5 rounded-xl border border-[#EDEDED] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                  />
                  <p className="text-[12px] text-[#71717A]">
                    Stock goes back too where it applies, and the undo itself is recorded.
                  </p>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-4 border-t border-[#EDEDED] bg-[#F7F7F8] flex items-center justify-between">
              <button
                onClick={() => setIsDiffModalOpen(false)}
                className="px-3.5 py-1.5 rounded-xl text-xs font-semibold text-[#71717A] hover:text-[#18181B] hover:bg-[#EDEDED] transition"
              >
                Close
              </button>

              {selectedRollback.status === "ACTIVE" && selectedRollback.canRollback && canRollbackPerm ? (
                <button
                  onClick={handleExecuteRollback}
                  disabled={isExecutingRollback}
                  data-audit={`Confirm: Execute Rollback for ${selectedRollback.entityNumber}`}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-[#0D7A5F] hover:bg-[#0B664F] disabled:opacity-50 transition flex items-center gap-1.5 shadow-sm"
                >
                  {isExecutingRollback ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="w-3.5 h-3.5" />
                  )}
                  <span>Undo this change</span>
                </button>
              ) : (
                <span className="text-xs font-medium text-[#71717A]">
                  {selectedRollback.status !== "ACTIVE"
                    ? "This change is already undone."
                    : !selectedRollback.canRollback
                      ? "This change cannot be undone."
                      : "Your role cannot undo changes."}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
