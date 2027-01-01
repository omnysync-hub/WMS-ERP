"use client";

import React, { useState } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Eye,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { formatCurrency, formatDateTime, cn } from "@/lib/utils";

import { useRole } from "@/contexts/RoleContext";
import { procurementActorHeaders } from "@/lib/procurementClient";
import toast from "@/lib/toast";
import { Dot, Empty, look, Ref, SearchBox, seg, segGroup, Two } from "@/components/ui/Look";

interface ProcurementApprovalsTabProps {
  prs: any[];
  pos: any[];
  invoices: any[];
  onRefresh: () => void;
  onNavigateToPo?: () => void;
  onNavigateToPr?: () => void;
  onNavigateToInvoice?: () => void;
}

export default function ProcurementApprovalsTab({
  prs,
  pos,
  invoices,
  onRefresh,
  onNavigateToPo,
  onNavigateToPr,
  onNavigateToInvoice,
}: ProcurementApprovalsTabProps) {
  const { currentRole, activeRole, hasPermission, currentPersona, activeUser } = useRole();
  const canApprovePr = hasPermission("procurement.pr.approve");
  const canApprovePo = hasPermission("procurement.po.approve");
  const canApproveInvoice = hasPermission("procurement.invoice.approve");
  const [activeCategory, setActiveCategory] = useState<"all" | "prs" | "pos" | "bills">("all");
  const [search, setSearch] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Selected Item Modal
  const [inspectItem, setInspectItem] = useState<{
    type: "pr" | "po" | "bill";
    data: any;
  } | null>(null);

  // Rejection Modal
  const [rejectItem, setRejectItem] = useState<{
    type: "pr" | "po" | "bill";
    id: string;
    refNumber: string;
  } | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  const approverActorName = activeUser?.name || currentPersona?.name || currentRole;

  // Pending filter sets
  const pendingPrs = canApprovePr ? prs.filter((p) => p.status === "submitted") : [];
  const pendingPos = canApprovePo ? pos.filter((p) => p.status === "draft") : [];
  const pendingBills = canApproveInvoice
    ? invoices.filter(
        (i) => i.matchStatus === "matched" || i.matchStatus === "discrepancy" || i.matchStatus === "pending_match"
      )
    : [];

  const totalPendingCount = pendingPrs.length + pendingPos.length + pendingBills.length;

  const handleApprovePr = async (id: string) => {
    if (!canApprovePr) {
      toast.warning("Missing permission: procurement.pr.approve", { title: "Permission Denied" });
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

        body: JSON.stringify({
          action: "approve_pr",
          id,
          actorName: approverActorName,
        }),
      });
      if (!res.ok) throw new Error("Failed to approve PR");
      toast.success("Purchase Requisition approved successfully!", { title: "PR Approved" });
      setInspectItem(null);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Failed to approve PR", { title: "Approval Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleApprovePo = async (id: string) => {
    if (!canApprovePo) {
      toast.warning("Missing permission: procurement.po.approve", { title: "Permission Denied" });
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

        body: JSON.stringify({
          action: "approve_po",
          id,
          actorName: approverActorName,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to approve PO");
      }
      toast.success("Purchase Order approved! Ready to dispatch to vendor.", { title: "PO Approved" });
      setInspectItem(null);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Failed to approve PO", { title: "Approval Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleApproveBill = async (invoiceId: string) => {
    if (!canApproveInvoice) {
      toast.warning("Missing permission: procurement.invoice.approve", { title: "Permission Denied" });
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

        body: JSON.stringify({
          action: "approve_supplier_invoice",
          invoiceId,
          actorName: approverActorName,
        }),
      });
      if (!res.ok) throw new Error("Failed to approve supplier bill");
      toast.success("Supplier Bill approved & posted to Accounts Payable ledger!", { title: "Bill Approved" });
      setInspectItem(null);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Failed to approve bill", { title: "Approval Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRejection = async () => {
    if (!rejectItem) return;
    if (rejectItem.type === "pr" && !canApprovePr) {
      toast.warning("Missing permission: procurement.pr.approve", { title: "Permission Denied" });
      return;
    }
    if (rejectItem.type === "po" && !canApprovePo) {
      toast.warning("Missing permission: procurement.po.approve", { title: "Permission Denied" });
      return;
    }
    setIsSubmitting(true);
    try {
      if (rejectItem.type === "pr") {
        await fetch("/api/procurement", {
          method: "POST",
          headers: procurementActorHeaders(
            activeRole || currentRole,
            currentPersona?.name || activeUser?.name,
            activeUser?.id
          ),
          body: JSON.stringify({
            action: "reject_pr",
            id: rejectItem.id,
            actorName: approverActorName,
            reason: rejectReason,
          }),
        });
        toast.success(`PR ${rejectItem.refNumber} rejected and returned to requester.`, { title: "PR Rejected" });
      } else if (rejectItem.type === "po") {
        await fetch("/api/procurement", {
          method: "POST",
          headers: procurementActorHeaders(
            activeRole || currentRole,
            currentPersona?.name || activeUser?.name,
            activeUser?.id
          ),
          body: JSON.stringify({
            action: "reject_po",
            id: rejectItem.id,
            actorName: approverActorName,
            reason: rejectReason,
          }),
        });
        toast.success(`Purchase Order ${rejectItem.refNumber} rejected.`, { title: "PO Rejected" });
      }
      setRejectItem(null);
      setInspectItem(null);
      setRejectReason("");
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || "Failed to process rejection", { title: "Action Failed" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const q = search.trim().toLowerCase();
  const hit = (...words: any[]) => !q || words.some((w) => String(w ?? "").toLowerCase().includes(q));
  const shownPrs = pendingPrs.filter((p) => hit(p.prNumber, p.site, p.department, p.requestedBy, p.notes, p.priority));
  const shownPos = pendingPos.filter((p) => hit(p.poNumber, p.supplierName, p.paymentTerms, p.poType));
  const shownBills = pendingBills.filter((i) => hit(i.invoiceNumber, i.referenceNumber, i.vendor?.name, i.po?.poNumber, i.matchNotes));

  /** On "All", an empty list only takes a few words. Its own switch still opens it. */
  const show = (id: "prs" | "pos" | "bills", allowed: boolean, rows: any[]) =>
    allowed && (activeCategory === id || (activeCategory === "all" && rows.length > 0));
  const clear = [canApprovePr && pendingPrs.length === 0 && "requisitions", canApprovePo && pendingPos.length === 0 && "purchase orders", canApproveInvoice && pendingBills.length === 0 && "supplier bills"].filter(Boolean) as string[];
  const clearWords = clear.join(" and ").replace(/^./, (c) => c.toUpperCase());
  const nothing = activeCategory === "all" && !shownPrs.length && !shownPos.length && !shownBills.length;
  const day = (d: any) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Karachi" });

  const switches = [
    { id: "all" as const, label: "All", count: totalPendingCount, on: true },
    { id: "prs" as const, label: "Requisitions", count: pendingPrs.length, on: canApprovePr },
    { id: "pos" as const, label: "Orders", count: pendingPos.length, on: canApprovePo },
    { id: "bills" as const, label: "Bills", count: pendingBills.length, on: canApproveInvoice },
  ].filter((s) => s.on);

  const section = (title: string, link: string, open: (() => void) | undefined, head: string[], rows: React.ReactNode[], none: string) => (
    <div className={cn(look.panel, "overflow-hidden")}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
        <h3 className={look.title}>{title}</h3>
        {open && <button type="button" onClick={open} className={cn("inline-flex items-center gap-1 text-[13px]", look.link)}>{link}<ChevronRight className="h-4 w-4" aria-hidden /></button>}
      </div>
      {rows.length === 0 ? (
        <Empty icon={<CheckCircle2 />} title={q ? "Nothing matches your search" : none} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px]">
            <thead>
              <tr>
                {head.map((h) => <th key={h} className={cn(look.th, h === "Amount" && "text-right")}>{h}</th>)}
                <th className={look.th}><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      )}
    </div>
  );
  const buttons = (inspect: () => void, approve: () => void, allowed: boolean, reject?: () => void) => (
    <td className={look.td}>
      <span className="flex justify-end gap-2">
        <button type="button" onClick={inspect} className={look.btn}><Eye className="h-4 w-4" /> Inspect</button>
        {reject && <button type="button" onClick={reject} disabled={isSubmitting || !allowed} title={allowed ? undefined : "Missing permission"} className={cn(look.btn, "text-[#B01E42]")}>Reject</button>}
        <button type="button" onClick={approve} disabled={isSubmitting || !allowed} title={allowed ? undefined : "Missing permission"} className={look.primary}><Check className="h-4 w-4" /> Approve</button>
      </span>
    </td>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={segGroup}>
          {switches.map((s) => (
            <button key={s.id} type="button" aria-pressed={activeCategory === s.id} onClick={() => setActiveCategory(s.id)} className={seg(activeCategory === s.id)}>{s.label} {s.count}</button>
          ))}
        </div>
        <SearchBox value={search} onChange={setSearch} placeholder="Search pending approvals" className="w-full sm:w-64" />
      </div>

      {nothing && (
        <div className={look.panel}>
          <Empty icon={<CheckCircle2 />} title={q ? "Nothing matches your search" : "Nothing is waiting for you"}>
            {q ? "Try a number, supplier or person." : "New requisitions, orders and bills show here for approval."}
          </Empty>
        </div>
      )}

      {show("prs", canApprovePr, shownPrs) && section("Requisitions waiting for approval", "View all requisitions", onNavigateToPr, ["Request", "For", "Items", "Priority"], shownPrs.map((pr) => (
        <tr key={pr.id} className={look.row}>
          <td className={look.td}><Two main={<Ref>{pr.prNumber}</Ref>} sub={formatDateTime(pr.createdAt)} /></td>
          <td className={look.td}><Two main={pr.site || pr.department} sub={pr.requestedBy} /></td>
          <td className={look.td}><Two main={`${pr.items?.length || 0} ${pr.items?.length === 1 ? "item" : "items"}`} sub={pr.notes && <span className="line-clamp-1 max-w-56">{pr.notes}</span>} title={pr.notes || undefined} /></td>
          <td className={look.td}><Dot tone={/urgent|high/i.test(pr.priority || "") ? "red" : "grey"}>{pr.priority}</Dot></td>
          {buttons(() => setInspectItem({ type: "pr", data: pr }), () => handleApprovePr(pr.id), canApprovePr, () => setRejectItem({ type: "pr", id: pr.id, refNumber: pr.prNumber }))}
        </tr>
      )), "No requisitions are waiting")}

      {show("pos", canApprovePo, shownPos) && section("Purchase orders waiting for approval", "View all orders", onNavigateToPo, ["Order", "Supplier", "Items", "Amount"], shownPos.map((po) => (
        <tr key={po.id} className={look.row}>
          <td className={look.td}><Two main={<Ref>{po.poNumber}</Ref>} sub={`${day(po.createdAt)}, ${po.poType || "standard"}`} /></td>
          <td className={look.td}><Two main={po.supplierName} sub={po.paymentTerms} /></td>
          <td className={look.td}>{po.items?.length || 0}</td>
          <td className={cn(look.td, "text-right tabular-nums")}><Two main={formatCurrency(po.totalAmount || 0)} sub={`Net ${formatCurrency(po.netPayable || po.totalAmount || 0)}`} /></td>
          {buttons(() => setInspectItem({ type: "po", data: po }), () => handleApprovePo(po.id), canApprovePo, () => setRejectItem({ type: "po", id: po.id, refNumber: po.poNumber }))}
        </tr>
      )), "No purchase orders are waiting")}

      {show("bills", canApproveInvoice, shownBills) && section("Supplier bills waiting for payment approval", "View 3-way match", onNavigateToInvoice, ["Bill", "Supplier", "Amount", "What is wrong"], shownBills.map((inv) => {
        const fine = inv.matchStatus === "matched";
        const words = fine ? "Order, goods and bill match" : !inv.po ? "No PO to match against" : inv.matchStatus === "pending_match" ? "Not matched yet" : "Bill does not match";
        return (
          <tr key={inv.id} className={look.row}>
            <td className={look.td}><Two main={<Ref>{inv.invoiceNumber}</Ref>} sub={inv.referenceNumber} /></td>
            <td className={look.td}><Two main={inv.vendor?.name} sub={inv.po?.poNumber || "Direct bill, no PO"} /></td>
            <td className={cn(look.td, "whitespace-nowrap text-right font-semibold tabular-nums")}>{formatCurrency(inv.totalAmount)}</td>
            <td className={look.td}>
              <Dot tone={fine ? "green" : inv.po && inv.matchStatus === "pending_match" ? "amber" : "red"} className="whitespace-nowrap">{words}</Dot>
              {inv.matchNotes && inv.po && !fine && <span title={inv.matchNotes} className="line-clamp-1 max-w-64 text-[13px] text-[#63636B]">{inv.matchNotes}</span>}
            </td>
            {buttons(() => setInspectItem({ type: "bill", data: inv }), () => handleApproveBill(inv.id), canApproveInvoice)}
          </tr>
        );
      }), "No supplier bills are waiting")}

      {activeCategory === "all" && !nothing && !q && clear.length > 0 && <p className={cn("flex items-center gap-2", look.sub)}><CheckCircle2 className="h-4 w-4 text-[#0D7A5F]" aria-hidden />{clearWords}: all clear.</p>}

      {/* ========================================================================= */}
      {/* INSPECT DETAIL MODAL                                                      */}
      {/* ========================================================================= */}
      <SideDrawer
        isOpen={!!inspectItem}
        onClose={() => setInspectItem(null)}
        title={
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
            <span className="font-bold text-[#18181B] text-sm">
              Approval Inspection Console ·{" "}
              {inspectItem
                ? inspectItem.type === "pr"
                  ? inspectItem.data.prNumber
                  : inspectItem.type === "po"
                  ? inspectItem.data.poNumber
                  : inspectItem.data.invoiceNumber
                : ""}
            </span>
          </div>
        }
        subtitle="Review specification lines and financial compliance before executive approval"
        width="max-w-2xl"
        footer={
          inspectItem ? (
            <div className="flex items-center justify-end gap-2.5 w-full">
              <button
                type="button"
                onClick={() => setInspectItem(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
              >
                Close
              </button>

              {inspectItem.type === "pr" && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const item = inspectItem;
                      setInspectItem(null);
                      setRejectItem({
                        type: "pr",
                        id: item.data.id,
                        refNumber: item.data.prNumber,
                      });
                    }}
                    disabled={isSubmitting || !canApprovePr}
                    className="px-3.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 text-xs font-bold transition flex items-center gap-1"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Reject PR
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApprovePr(inspectItem.data.id)}
                    disabled={isSubmitting || !canApprovePr}
                    title={!canApprovePr ? "Missing permission" : undefined}
                    className="px-4 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0B6851] text-white text-xs font-bold shadow-2xs"
                  >
                    Confirm PR Approval
                  </button>
                </>
              )}

              {inspectItem.type === "po" && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const item = inspectItem;
                      setInspectItem(null);
                      setRejectItem({
                        type: "po",
                        id: item.data.id,
                        refNumber: item.data.poNumber,
                      });
                    }}
                    disabled={isSubmitting || !canApprovePo}
                    className="px-3.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 text-xs font-bold transition flex items-center gap-1"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Reject PO
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApprovePo(inspectItem.data.id)}
                    disabled={isSubmitting || !canApprovePo}
                    title={!canApprovePo ? "Missing permission" : undefined}
                    className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-2xs"
                  >
                    Confirm PO Approval
                  </button>
                </>
              )}

              {inspectItem.type === "bill" && (
                <button
                  type="button"
                  onClick={() => handleApproveBill(inspectItem.data.id)}
                  disabled={isSubmitting || !canApproveInvoice}
                  title={!canApproveInvoice ? "Missing permission" : undefined}
                  className="px-4 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0B6851] text-white text-xs font-bold shadow-2xs"
                >
                  Confirm Bill Approval
                </button>
              )}
            </div>
          ) : null
        }
      >
        {inspectItem && (
          <div className="space-y-4 text-xs pt-1 text-[#18181B]">
            {/* Items List */}
            <div className="space-y-2">
              <span className="text-xs font-bold text-[#18181B] block">
                Line Items ({inspectItem.data.items?.length || 0})
              </span>
              <div className="border border-[#EDEDED] rounded-xl overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F8FAFC] text-[#71717A] font-mono text-[10px] uppercase border-b border-[#EDEDED]">
                    <tr>
                      <th className="py-2.5 px-3">Description</th>
                      <th className="py-2.5 px-3 text-right">Quantity</th>
                      {inspectItem.type !== "pr" && (
                        <th className="py-2.5 px-3 text-right">Unit Rate</th>
                      )}
                      {inspectItem.type !== "pr" && (
                        <th className="py-2.5 px-3 text-right">Total</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDEDED]">
                    {inspectItem.data.items?.map((it: any) => (
                      <tr key={it.id}>
                        <td className="py-2 px-3 font-semibold">{it.description}</td>
                        <td className="py-2 px-3 text-right font-mono">
                          {it.quantity || it.billedQuantity} {it.unit || "unit"}
                        </td>
                        {inspectItem.type !== "pr" && (
                          <td className="py-2 px-3 text-right font-mono text-[#71717A]">
                            {formatCurrency(it.unitCost || it.billedUnitPrice || 0)}
                          </td>
                        )}
                        {inspectItem.type !== "pr" && (
                          <td className="py-2 px-3 text-right font-mono font-bold text-emerald-700">
                            {formatCurrency(
                              (it.quantity || it.billedQuantity || 0) *
                                (it.unitCost || it.billedUnitPrice || 0)
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </SideDrawer>

      {/* REJECT SIDEDRAWER */}
      <SideDrawer
        isOpen={!!rejectItem}
        onClose={() => setRejectItem(null)}
        title={
          <div className="flex items-center gap-2 text-rose-600">
            <AlertTriangle className="w-4 h-4" />
            <span className="font-bold text-sm">
              Reject {rejectItem?.refNumber}
            </span>
          </div>
        }
        subtitle="Provide formal reason for returning / rejecting this request"
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setRejectItem(null)}
              className="px-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleConfirmRejection}
              disabled={isSubmitting}
              className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white shadow"
            >
              Confirm Rejection
            </button>
          </div>
        }
      >
        {rejectItem && (
          <div className="space-y-3 pt-1 text-[#18181B]">
            <p className="text-[11px] text-[#71717A]">
              State formal reason for returning / rejecting this request:
            </p>
            <textarea
              rows={4}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              className="w-full bg-white border border-[#D4D4D8] rounded-lg p-2.5 text-xs text-[#18181B] focus:ring-1 focus:ring-rose-500 outline-none"
              placeholder="State reason (budget limitation, stock already present, incorrect specifications)..."
            />
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
