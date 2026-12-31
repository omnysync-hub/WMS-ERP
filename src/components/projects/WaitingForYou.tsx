"use client";

/** Everything in Projects that needs this person's decision, with the decision on the row. */
import Link from "next/link";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Search } from "lucide-react";
import RowMenu from "@/components/ui/RowMenu";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { askConfirm, askText } from "@/lib/dialog";
import toast from "@/lib/toast";

export interface WaitingItem {
  type: string;
  projectId: string;
  projectNumber: string;
  projectName: string;
  title: string;
  note?: string;
  submittedBy?: string | null;
  createdAt?: string | null;
  amount?: number | null;
  needsRate?: boolean;
  revisionId?: string;
  documentId?: string;
  requestId?: string;
  progressId?: string;
}

/** Tells the sidebar number to refresh after a decision. */
export const WAITING_CHANGED = "projects-waiting-changed";

type Call = { url: string; body: Record<string, unknown> };
const flow = (action: string, body: Record<string, unknown>): Call => ({ url: "/api/projects/flow", body: { action, ...body } });
const projects = (action: string, body: Record<string, unknown>): Call => ({ url: "/api/projects", body: { action, ...body } });

const KINDS: Record<string, {
  label: string;
  slug: string;
  approve?: (i: WaitingItem) => Call;
  reject?: (i: WaitingItem, reason: string) => Call;
}> = {
  budget: {
    label: "Budget", slug: "flow",
    approve: () => flow("approve_budget", {}),
    reject: (_, reason) => flow("reject_budget", { reason }),
  },
  boq_revision: {
    label: "BOQ", slug: "boq-revisions",
    approve: (i) => flow("manager_approve_revision", { revisionId: i.revisionId }),
    reject: (i, reason) => flow("reject_revision", { revisionId: i.revisionId, reason, notes: reason }),
  },
  team_allocation: {
    label: "Team", slug: "team",
    approve: () => projects("approve_team_allocation", {}),
    reject: (_, reason) => projects("reject_team_allocation", { reason }),
  },
  drawing: {
    label: "Drawing", slug: "documents",
    approve: (i) => projects("approve_document", { documentId: i.documentId }),
    reject: (i, reason) => projects("reject_document", { documentId: i.documentId, reason }),
  },
  document: {
    label: "Document", slug: "documents",
    approve: (i) => projects("approve_document", { documentId: i.documentId }),
    reject: (i, reason) => projects("reject_document", { documentId: i.documentId, reason }),
  },
  drawing_client_approval: { label: "Client answer", slug: "documents" },
  material: {
    label: "Material", slug: "material-requests",
    approve: (i) => flow("material_am_decide", { requestId: i.requestId, decision: "approve", approve: true }),
    reject: (i, reason) => flow("material_am_decide", { requestId: i.requestId, decision: "reject", approve: false, note: reason }),
  },
  inspection: {
    label: "Inspection", slug: "daily-progress",
    approve: (i) => flow("wir_decide", { progressId: i.progressId, decision: "approve", approve: true }),
    reject: (i, reason) => flow("wir_decide", { progressId: i.progressId, decision: "reject", approve: false, wirNotes: reason }),
  },
  tool: {
    label: "Tool", slug: "tools",
    approve: (i) => flow("asset_request_decide", { requestId: i.requestId, decision: "approve" }),
    reject: (i, reason) => flow("asset_request_decide", { requestId: i.requestId, decision: "reject", note: reason }),
  },
};
const kindOf = (i: WaitingItem) => KINDS[i.type] || { label: "Other", slug: "flow" };

/** Drawings are checked by eye, so opening the file comes before approving it. */
const LOOK_FIRST = ["drawing", "document", "drawing_client_approval"];

const keyOf = (i: WaitingItem) => [i.type, i.projectId, i.revisionId || i.documentId || i.requestId || i.progressId || ""].join(":");

export default function WaitingForYou({ projectId, onChanged, compact }: {
  /** Only this project's items. */
  projectId?: string;
  onChanged?: () => void;
  /** Inside a project: no search, and nothing at all when nothing waits. */
  compact?: boolean;
}) {
  const [items, setItems] = useState<WaitingItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/flow?queue=1${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ""}`);
      if (res.status === 403) { setItems([]); setFailed(false); return; }
      if (!res.ok) throw new Error();
      const data = await res.json();
      const list: WaitingItem[] = Array.isArray(data?.queue) ? data.queue : [];
      setItems(list.filter((i) => i.type !== "inquiry" && (!projectId || i.projectId === projectId)));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [projectId]);
  useEffect(() => { load(); }, [load]);

  const send = async (item: WaitingItem, call: Call, done: string) => {
    if (busy) return;
    setBusy(keyOf(item));
    try {
      const post = async (extra: Record<string, unknown> = {}) => {
        const res = await fetch(call.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: item.projectId, ...call.body, ...extra }),
        });
        return { ok: res.ok, data: await res.json().catch(() => ({})) };
      };
      let answer = await post();
      if (!answer.ok && (answer.data?.code === "OVERRUN_WARNING" || answer.data?.requiresAcknowledgement)) {
        if (!(await askConfirm(`This goes over the quoted amount. Go ahead?\n${answer.data?.error || ""}`, { confirmLabel: "Go ahead" }))) return;
        answer = await post({ acknowledgeOverrun: true });
      }
      if (!answer.ok) throw new Error(answer.data?.error || answer.data?.message || "That did not work. Please try again.");
      toast.success(done);
      window.dispatchEvent(new Event(WAITING_CHANGED));
      onChanged?.();
    } catch (e: any) {
      toast.error(e?.message || "That did not work. Please try again.");
    } finally {
      setBusy(null);
      load();
    }
  };

  const approve = async (item: WaitingItem) => {
    const k = kindOf(item);
    if (!k.approve) return;
    const facts = [
      item.projectName,
      Number(item.amount) > 0 ? formatCurrency(Number(item.amount)) : "",
      item.submittedBy ? `Sent by ${item.submittedBy}` : "",
    ].filter(Boolean).join(". ");
    if (!(await askConfirm(`Approve ${item.title}?\n${facts}`, { confirmLabel: "Approve" }))) return;
    send(item, k.approve(item), `${item.title} approved.`);
  };
  const reject = async (item: WaitingItem) => {
    const k = kindOf(item);
    if (!k.reject) return;
    const reason = await askText(`Why are you rejecting ${item.title}?\n${item.submittedBy || "The sender"} will see this.`, { confirmLabel: "Reject", danger: true, required: true });
    if (!reason?.trim()) return;
    send(item, k.reject(item, reason.trim()), `${item.title} rejected.`);
  };

  const kinds = useMemo(() => {
    const count = new Map<string, number>();
    (items || []).forEach((i) => count.set(kindOf(i).label, (count.get(kindOf(i).label) || 0) + 1));
    return [...count.entries()];
  }, [items]);
  const shown = useMemo(() => {
    const q = query.toLowerCase().trim();
    return (items || []).filter((i) =>
      (kind === "all" || kindOf(i).label === kind) &&
      (!q || [i.title, i.projectName, i.projectNumber, i.submittedBy].some((v) => (v || "").toLowerCase().includes(q))));
  }, [items, query, kind]);

  if (failed && compact) return null;
  if (failed) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-10 text-center text-sm text-[#52525B]">
        The list could not be loaded.{" "}
        <button type="button" onClick={load} className="font-semibold text-[#0D7A5F] hover:underline">Try again</button>
      </div>
    );
  }
  if (!items) return compact ? null : <div className="h-40 rounded-xl bg-[#F4F4F5] animate-pulse" aria-busy="true" aria-label="Loading" />;
  if (items.length === 0) {
    return compact ? null : (
      <div className="bg-white rounded-xl border border-[#E4E4E7] px-6 py-16 text-center">
        <CheckCircle2 className="w-9 h-9 text-[#0D7A5F] mx-auto mb-3" aria-hidden />
        <h2 className="text-base font-bold text-[#18181B]">All good. Nothing is waiting for you.</h2>
        <p className="text-sm text-[#71717A] mt-1">New budgets, BOQs, drawings, material and tools show up here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {!compact && items.length > 5 && (
        <div className="flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="relative w-full lg:w-80">
            <Search className="w-4 h-4 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search project, item or person" aria-label="Search what is waiting"
              className="w-full h-10 pl-9 pr-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]" />
          </div>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by type">
            {[["all", items.length] as [string, number], ...kinds].map(([k, n]) => (
              <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
                className={cn("h-9 px-3 rounded-lg text-sm font-medium transition", kind === k ? "bg-[#18181B] text-white" : "text-[#52525B] hover:bg-[#F4F4F5]")}>
                {k === "all" ? "All" : k} <span className={cn("tabular-nums", kind === k ? "text-zinc-300" : "text-[#71717A]")}>{n}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <section className="bg-white rounded-xl border border-[#E4E4E7]">
        {compact && <h3 className="px-5 pt-4 text-sm font-bold text-[#18181B]">Waiting for you</h3>}
        <ul className="divide-y divide-[#F4F4F5]">
          {shown.map((item) => {
            const k = kindOf(item);
            const href = `/projects/${k.slug}?project=${encodeURIComponent(item.projectId)}${item.type === "budget" ? "&step=6" : ""}`;
            const look = LOOK_FIRST.includes(item.type) || item.needsRate;
            const working = busy === keyOf(item);
            return (
              <li key={keyOf(item)} className="pl-5 pr-3 py-3.5 flex flex-wrap sm:flex-nowrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0 flex-1 basis-60">
                  <p className="text-sm font-semibold text-[#18181B] break-words">
                    {item.title}
                    {Number(item.amount) > 0 && <span className="tabular-nums">, {formatCurrency(Number(item.amount))}</span>}
                  </p>
                  <p className="text-sm text-[#71717A] break-words">
                    {!compact && <>{item.projectName} ({item.projectNumber}). </>}
                    {item.submittedBy ? `Sent by ${item.submittedBy}` : k.label}
                    {item.createdAt ? `, ${formatDate(item.createdAt)}` : ""}
                    {item.note ? `. ${item.note}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {look || !k.approve ? (
                    <Link href={href} className="h-10 px-4 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#18181B] inline-flex items-center">Open</Link>
                  ) : (
                    <button type="button" disabled={busy !== null} onClick={() => approve(item)}
                      className="h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold disabled:opacity-50">
                      {working ? "Saving" : "Approve"}
                    </button>
                  )}
                  <RowMenu
                    label={`More actions for ${item.title}`}
                    items={[
                      !(look || !k.approve) && { label: "Open and check", onClick: () => { window.location.href = href; } },
                      look && !item.needsRate && !!k.approve && { label: "Approve", disabled: busy !== null, onClick: () => { approve(item); } },
                      !!k.reject && { label: "Reject", danger: true, disabled: busy !== null, onClick: () => { reject(item); } },
                    ]}
                  />
                </div>
              </li>
            );
          })}
          {shown.length === 0 && <li className="px-5 py-10 text-center text-sm text-[#71717A]">Nothing matches your search.</li>}
        </ul>
      </section>
    </div>
  );
}
