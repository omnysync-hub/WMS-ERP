"use client";

import React, { useEffect, useState } from "react";
import { CheckCircle2, Printer } from "lucide-react";
import { Count, Dot, Empty, look, Meter, Ref, Status, Two } from "@/components/ui/Look";
import { formatCurrency, cn } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";

interface ProcurementReportsTabProps {
  reportsData: {
    pendingRequisitions: any[];
    openPurchaseOrders: any[];
    overdueDeliveries: any[];
    grnPendingInvoice: any[];
    vendorWiseSpend: any[];
    priceVarianceAnalysis?: any[];
    purchaseCycleTime?: any[];
  };
  onRefresh: () => void;
}

type ReportId = "pending_prs" | "open_pos" | "overdue_deliveries" | "grn_pending_invoice" | "vendor_spend" | "price_changes";
interface Report { id: ReportId; label: string; note: string; none: string; alert?: boolean; head: string[]; rows: Array<{ key: string; cells: React.ReactNode[] }> }
const MONEY = ["Value", "Billed", "Paid", "Owed", "Order price", "Billed price"];

export default function ProcurementReportsTab({
  reportsData,
  onRefresh,
}: ProcurementReportsTabProps) {
  const { activeRole, hasPermission } = useRole();
  // Pass5 fix-C: PR-blind roles (purchasing/auditor) must not see the
  // Pending Requisitions report chip at all — rows were stripped server
  // side, leaving a count chip over an empty table.
  const canViewPrs = ["procurement.view_pr", "procurement.pr.create", "procurement.pr.submit", "procurement.pr.approve"].some((k) => hasPermission(k));
  const canViewCosts = hasPermission("procurement.costs.view");
  const [activeReport, setActiveReport] = useState<ReportId>(canViewPrs ? "pending_prs" : "open_pos");

  // GR/IR clearing account code, resolved live from the account mappings
  // (grn_receipt_clearing). Falls back to a generic label when the mappings
  // endpoint is not available to this role.
  const [grIrAccountCode, setGrIrAccountCode] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Pass5 fix-C: mappings view needs financial_reports and is closed to
    // the accountant role — fetching it as purchasing/accountant only
    // produced a 403 console error; keep the generic label instead.
    if (!hasPermission("accounts.financial_reports") || activeRole === "accountant") return;
    (async () => {
      try {
        const res = await fetch("/api/accounts?view=account_mappings");
        const data = await res.json();
        if (cancelled || !data?.success || !Array.isArray(data.mappings)) return;
        const clearing = data.mappings.find(
          (m: any) => m.transactionType === "grn_receipt_clearing"
        );
        if (clearing?.accountCode) setGrIrAccountCode(clearing.accountCode);
      } catch {
        // Keep the generic label.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const day = (d: any) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Karachi" });
  const units = (po: any, key: string) => (po.items || []).reduce((s: number, i: any) => s + (i[key] || 0), 0);

  const reports: Report[] = [
    ...(canViewPrs ? [{
      id: "pending_prs" as const,
      label: "Pending requisitions",
      note: "Waiting for approval, or to become an order",
      none: "No requisitions are waiting",
      head: ["Request", "Raised", "For", "Requester", "Value", "Status"],
      rows: reportsData.pendingRequisitions.map((pr) => ({
        key: pr.id,
        cells: [
          <Two key="a" main={<Ref>{pr.prNumber}</Ref>} sub={<><span className={pr.priority === "Urgent" ? "font-medium text-[#B01E42]" : ""}>{pr.priority}</span>, {pr.dateRequired ? `needed ${day(pr.dateRequired)}` : "flexible date"}</>} />,
          day(pr.createdAt),
          <Two key="c" main={pr.department} sub={pr.site || "Central"} />,
          pr.requestedBy,
          formatCurrency((pr.items || []).reduce((s: number, i: any) => s + (i.quantity || 0) * (i.estimatedPrice || 0), 0)),
          <Status key="f" status={pr.status} />,
        ],
      })),
    }] : []),
    {
      id: "open_pos",
      label: "Open purchase orders",
      note: "With the supplier, goods not fully received",
      none: "No orders are open",
      head: ["Order", "Supplier", "Expected", "Received", "Value", "Status"],
      rows: reportsData.openPurchaseOrders.map((po) => {
        const all = units(po, "quantity");
        const got = units(po, "quantityReceived");
        return {
          key: po.id,
          cells: [
            <Two key="a" main={<Ref>{po.poNumber}</Ref>} sub={`Issued ${day(po.createdAt)}`} />,
            po.supplierName,
            po.expectedDeliveryDate ? day(po.expectedDeliveryDate) : "Flexible",
            <span key="d" className="flex items-center gap-2.5"><Meter className="!w-16" label="Received" value={all > 0 ? (got / all) * 100 : 0} /><span className="whitespace-nowrap text-[13px] text-[#52525B]">{got} of {all}</span></span>,
            formatCurrency(po.totalAmount),
            <Status key="f" status={po.status} />,
          ],
        };
      }),
    },
    {
      id: "overdue_deliveries",
      label: "Overdue deliveries",
      note: "The promised date has passed and goods are still missing",
      none: "Every order is on time",
      alert: true,
      head: ["Order", "Supplier", "Promised", "Late by", "Value"],
      rows: reportsData.overdueDeliveries.map((po) => {
        const late = Math.max(1, Math.round((Date.now() - new Date(po.expectedDeliveryDate).getTime()) / 86400000));
        return {
          key: po.id,
          cells: [
            <Ref key="a">{po.poNumber}</Ref>,
            <Two key="b" main={po.supplierName} sub={po.vendor?.phone || po.supplierEmail} />,
            day(po.expectedDeliveryDate),
            <Dot key="d" tone="red">{late} {late === 1 ? "day" : "days"}</Dot>,
            formatCurrency(po.totalAmount),
          ],
        };
      }),
    },
    {
      id: "grn_pending_invoice",
      label: "Received, not invoiced",
      note: grIrAccountCode ? `Goods are in the warehouse, the bill is not here. Held in account ${grIrAccountCode} (GR/IR)` : "Goods are in the warehouse, the bill is not here. Held in the GR/IR clearing account",
      none: "Every receipt has its bill",
      head: ["Receipt", "Order", "Supplier", "Warehouse", "Quality"],
      rows: reportsData.grnPendingInvoice.map((grn) => ({
        key: grn.id,
        cells: [
          <Two key="a" main={<Ref>{grn.grnNumber}</Ref>} sub={day(grn.receivedDate || grn.createdAt)} />,
          <Ref key="b">{grn.po?.poNumber || "Direct"}</Ref>,
          grn.po?.supplierName || "\u2014",
          grn.warehouseLocation || "\u2014",
          <Dot key="e" tone={/accept|pass|ok/i.test(grn.qualityStatus || "") ? "green" : /reject|fail/i.test(grn.qualityStatus || "") ? "red" : "amber"}>{grn.qualityStatus}</Dot>,
        ],
      })),
    },
    {
      id: "vendor_spend",
      label: "Supplier balances",
      note: "What was ordered, billed, paid and is still owed",
      none: "No supplier figures yet",
      head: ["Supplier", "Orders", "Billed", "Paid", "Owed", "Share"],
      rows: reportsData.vendorWiseSpend.map((v) => ({
        key: v.vendorId,
        cells: [
          <Two key="a" main={v.vendorName} sub={[v.vendorCode, v.category].filter(Boolean).join(", ")} />,
          v.orderCount,
          formatCurrency(v.totalInvoiced),
          formatCurrency(v.totalPaid),
          <span key="e" className={v.outstanding > 0 ? "font-semibold text-[#8A5200]" : ""}>{formatCurrency(v.outstanding)}</span>,
          <span key="f" className="flex items-center gap-2.5"><Meter className="!w-14" label="Share of spend" value={v.spendSharePercent} /><span className="text-[13px] text-[#52525B]">{v.spendSharePercent}%</span></span>,
        ],
      })),
    },
    ...(canViewCosts ? [{
      id: "price_changes" as const,
      label: "Price changes",
      note: "Where the bill price is different from the order price",
      none: "Every bill has the order price",
      head: ["Bill", "Item", "Supplier", "Order price", "Billed price", "Change"],
      rows: (reportsData.priceVarianceAnalysis || []).map((it) => ({
        key: it.id,
        cells: [
          <Two key="a" main={<Ref>{it.invoiceNumber}</Ref>} sub={it.poNumber} />,
          it.itemDescription,
          it.vendorName,
          formatCurrency(it.poUnitPrice),
          formatCurrency(it.billedUnitPrice),
          <Dot key="f" tone={it.billedUnitPrice > it.poUnitPrice ? "red" : "green"}>{it.variancePercent > 0 ? "+" : ""}{it.variancePercent}%</Dot>,
        ],
      })),
    }] : []),
  ];
  const report = reports.find((x) => x.id === activeReport) || reports[0];

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[230px_minmax(0,1fr)]">
      <nav aria-label="Reports" className={cn(look.panel, "flex overflow-x-auto print:hidden lg:block lg:overflow-hidden")}>
        {reports.map((x) => {
          const on = x.id === report.id;
          return (
            <button key={x.id} type="button" aria-current={on ? "page" : undefined} onClick={() => setActiveReport(x.id)} className={cn("flex min-h-11 shrink-0 items-center justify-between gap-3 whitespace-nowrap border-[#F0F1F4] px-4 text-left text-[13.5px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F] lg:w-full lg:border-b lg:last:border-b-0", on ? "bg-[#EFF8F5] font-medium text-[#0A624C]" : "text-[#27272A] hover:bg-[#FAFBFB]")}>
              {x.label}
              <Count tone={x.alert && x.rows.length ? "red" : "grey"}>{x.rows.length}</Count>
            </button>
          );
        })}
      </nav>

      <div className={cn(look.panel, "overflow-hidden")}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div className="min-w-0">
            <h3 className={look.title}>{report.label}</h3>
            <p className={look.sub}>{report.note}</p>
          </div>
          <button type="button" onClick={() => window.print()} className={cn(look.btn, "print:hidden")}><Printer className="h-4 w-4" /> Print Report</button>
        </div>
        {report.rows.length === 0 ? (
          <Empty icon={<CheckCircle2 />} title={report.none} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead><tr>{report.head.map((h) => <th key={h} className={cn(look.th, MONEY.includes(h) && "text-right")}>{h}</th>)}</tr></thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.key} className={look.row}>
                    {row.cells.map((c, i) => <td key={i} className={cn(look.td, MONEY.includes(report.head[i]) && "whitespace-nowrap text-right tabular-nums")}>{c}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
