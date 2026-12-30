"use client";

// Invoice row action menu (client meeting 2026-12-24, ~28:00: the
// LightCloud invoice menu shown as the reference — Convert to return,
// Make Void, Duplicate, Packing Slip, Download, Add Expenses).
//
// What is wired to a real backend today, and what is not:
// - Convert to return -> POST /api/returns { type: "sales_return" }
//   (ReturnsService credit note; permission accounts.post_entries).
// - Add Expenses -> POST /api/accounts { action: "add_expense" }
//   (expense voucher, memo tagged with the invoice number;
//   permission accounts.post_entries; Idempotency-Key per dialog).
// - Duplicate -> opens the direct-invoice drawer prefilled from this
//   invoice for review (onDuplicate). It deliberately does NOT post a
//   copy silently: create_invoice_direct posts GL immediately and
//   recomputes the amount from items, dropping tax/discount.
// - Packing Slip / Download -> print window built from the invoice
//   row (listInvoices already returns items). Packing slip omits
//   prices; Download/Print includes totals.
// - Make Void -> DISABLED with the reason in the menu. There is no
//   void endpoint, and voiding must reverse the GL journal, the
//   customer sub-ledger, applied advances and (for project invoices)
//   Project.invoicedAmount in one transaction — that belongs in the
//   estimates service, not in UI code. See build-24 report for the
//   exact backend spec. Never fake it from here.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import {
  MoreVertical,
  Undo2,
  Copy,
  Package,
  Download,
  ReceiptText,
  Ban,
  X,
} from "lucide-react";

type Row = Record<string, any>;

const INPUT_CLS =
  "w-full h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const LABEL_CLS = "block text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-1";

const pick = (row: Row | null | undefined, keys: string[]): any => {
  if (!row) return undefined;
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== "") return row[k];
  }
  return undefined;
};
const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const itemsOf = (row: Row): Row[] =>
  Array.isArray(row?.items) ? row.items : Array.isArray(row?.lineItems) ? row.lineItems : [];
const invoiceNumberOf = (row: Row): string =>
  String(pick(row, ["invoiceNumber", "number", "code"]) || `INV-${String(row?.id || "").slice(-6).toUpperCase()}`);
const customerNameOf = (row: Row): string =>
  String(pick(row, ["customerName", "clientName"]) || row?.customer?.name || "—");
const statusOf = (row: Row): string =>
  String(pick(row, ["status", "state"]) || "").toUpperCase().replace(/[\s-]+/g, "_");
const escapeHtml = (v: unknown): string =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function printInvoiceDocument(invoice: Row, mode: "packing" | "invoice") {
  const number = invoiceNumberOf(invoice);
  const items = itemsOf(invoice);
  const rows = items
    .map((item, i) => {
      const qty = num(pick(item, ["quantity", "qty", "plannedQty"]));
      const rate = num(pick(item, ["unitRate", "rate", "price", "unitPrice"]));
      const amount = pick(item, ["amount", "total", "lineTotal"]) !== undefined
        ? num(pick(item, ["amount", "total", "lineTotal"]))
        : qty * rate;
      return `<tr>
        <td>${i + 1}</td>
        <td>${escapeHtml(pick(item, ["description", "name"]) || "Item")}</td>
        <td class="r">${qty}</td>
        <td>${escapeHtml(pick(item, ["unit"]) || "unit")}</td>
        ${mode === "invoice" ? `<td class="r">${escapeHtml(formatCurrency(rate))}</td><td class="r">${escapeHtml(formatCurrency(amount))}</td>` : ""}
      </tr>`;
    })
    .join("");
  const total = num(pick(invoice, ["amount", "total", "grandTotal", "totalAmount"]));
  const paid = num(pick(invoice, ["amountPaid", "paidAmount", "paid"]));
  const balance = pick(invoice, ["balanceDue", "balance"]) !== undefined
    ? num(pick(invoice, ["balanceDue", "balance"]))
    : Math.max(0, total - paid);
  const html = `<!doctype html><html><head><meta charset="utf-8">
    <title>${mode === "packing" ? "Packing Slip" : "Invoice"} ${escapeHtml(number)}</title>
    <style>
      body{font-family:system-ui,Arial,sans-serif;color:#18181b;margin:40px}
      h1{font-size:20px;margin:0} .sub{color:#52525b;font-size:12px;margin-top:4px}
      table{width:100%;border-collapse:collapse;margin-top:24px;font-size:13px}
      th,td{border-bottom:1px solid #e4e4e7;padding:8px;text-align:left}
      th{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#71717a}
      .r{text-align:right} .totals{margin-top:16px;text-align:right;font-size:13px}
      .totals b{font-size:15px}
    </style></head><body>
    <h1>${mode === "packing" ? "Packing Slip" : "Invoice"} ${escapeHtml(number)}</h1>
    <div class="sub">Workman Services &middot; ${escapeHtml(customerNameOf(invoice))} &middot; ${escapeHtml(formatDate(pick(invoice, ["createdAt", "invoiceDate", "date"])))} &middot; Status: ${escapeHtml(statusOf(invoice) || "—")}</div>
    <table><thead><tr><th>#</th><th>Description</th><th class="r">Qty</th><th>Unit</th>${mode === "invoice" ? '<th class="r">Rate</th><th class="r">Amount</th>' : ""}</tr></thead>
    <tbody>${rows || `<tr><td colspan="6">No line items on this invoice.</td></tr>`}</tbody></table>
    ${mode === "invoice" ? `<div class="totals">Total <b>${escapeHtml(formatCurrency(total))}</b><br>Paid ${escapeHtml(formatCurrency(paid))}<br>Balance ${escapeHtml(formatCurrency(balance))}</div>` : ""}
    <script>window.onload=function(){window.print()}</script>
    </body></html>`;
  const win = window.open("", "_blank", "width=900,height=700");
  if (!win) {
    toastNotify.error("Pop-up blocked. Allow pop-ups for this site to print the packing slip / invoice.");
    return;
  }
  win.document.write(html);
  win.document.close();
}

export interface InvoiceActionsMenuProps {
  invoice: Row;
  /** invoices.create — duplicate opens the prefilled direct-invoice drawer. */
  canDuplicate: boolean;
  /** accounts.post_entries — sales return / credit note. */
  canConvertToReturn: boolean;
  /** accounts.post_entries — expense voucher against this invoice. */
  canAddExpense: boolean;
  onDuplicate: (invoice: Row) => void;
  /** When provided, Convert to Return delegates to the workspace capped sales-return flow instead of posting a credit note directly. */
  onConvertToReturn?: (invoice: Row) => void;
  /** Reload the workspace lists after a return / expense posts. */
  onChanged: () => void | Promise<void>;
}

export default function InvoiceActionsMenu({
  invoice,
  canDuplicate,
  canConvertToReturn,
  canAddExpense,
  onDuplicate,
  onConvertToReturn,
  onChanged,
}: InvoiceActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [dialog, setDialog] = useState<"return" | "expense" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const number = invoiceNumberOf(invoice);
  const status = statusOf(invoice);
  const cancelled = ["CANCELLED", "CANCELED", "VOID"].includes(status);
  const items = useMemo(() => itemsOf(invoice), [invoice]);

  // Return form state: qty per item index ("" = not returning it).
  const [returnQtys, setReturnQtys] = useState<Record<number, string>>({});
  const [returnReason, setReturnReason] = useState("");
  const [manualDesc, setManualDesc] = useState("");
  const [manualQty, setManualQty] = useState("1");
  const [manualRate, setManualRate] = useState("");

  // Expense form state.
  const [expPayee, setExpPayee] = useState("");
  const [expAmount, setExpAmount] = useState("");
  const [expMemo, setExpMemo] = useState("");
  const [expReceiptRef, setExpReceiptRef] = useState("");
  const [expAccountCode, setExpAccountCode] = useState("");
  const expenseIdemRef = useRef<string>("");

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggleMenu = () => {
    if (open) return setOpen(false);
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      // Fixed positioning: the table wrapper clips absolute children.
      const width = 248;
      setPos({
        top: Math.min(rect.bottom + 4, window.innerHeight - 320),
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      });
    }
    setOpen(true);
  };

  const openReturn = () => {
    setOpen(false);
    setError(null);
    setReturnQtys({});
    setReturnReason("");
    setManualDesc("");
    setManualQty("1");
    setManualRate("");
    setDialog("return");
  };

  const openExpense = () => {
    setOpen(false);
    setError(null);
    setExpPayee("");
    setExpAmount("");
    setExpMemo(`Expense against ${number} (${customerNameOf(invoice)})`);
    setExpReceiptRef("");
    setExpAccountCode("");
    // One key per dialog opening: a retry after a timeout replays the
    // same voucher instead of posting a second one.
    expenseIdemRef.current =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `inv-exp-${invoice.id}-${Date.now()}`;
    setDialog("expense");
  };

  const returnLines = useMemo(() => {
    const lines: { productId: string | null; description: string; quantity: number; unitPrice: number }[] = [];
    items.forEach((item, i) => {
      const qty = num(returnQtys[i]);
      if (qty > 0) {
        lines.push({
          productId: pick(item, ["productId"]) || null,
          description: String(pick(item, ["description", "name"]) || "Returned item"),
          quantity: qty,
          unitPrice: num(pick(item, ["unitRate", "rate", "price", "unitPrice"])),
        });
      }
    });
    if (items.length === 0 && manualDesc.trim() && num(manualQty) > 0) {
      lines.push({
        productId: null,
        description: manualDesc.trim(),
        quantity: num(manualQty),
        unitPrice: num(manualRate),
      });
    }
    return lines;
  }, [items, returnQtys, manualDesc, manualQty, manualRate]);
  const returnTotal = returnLines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);

  async function submitReturn() {
    if (returnLines.length === 0) return setError("Enter a return quantity on at least one line.");
    if (returnReason.trim().length < 3) return setError("A reason is required for the credit note.");
    const over = items.some((item, i) => num(returnQtys[i]) > num(pick(item, ["quantity", "qty", "plannedQty"])));
    if (over) return setError("Return quantity cannot exceed the invoiced quantity.");
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/returns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "sales_return",
          invoiceId: invoice.id,
          lines: returnLines,
          reason: returnReason.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
      toastNotify.success(
        `Credit note ${data?.creditNoteNumber || ""} posted against ${number}`.replace(/\s+/g, " ").trim()
      );
      setDialog(null);
      await onChanged();
    } catch (e: any) {
      setError(e?.message || "Could not post the sales return.");
    } finally {
      setBusy(false);
    }
  }

  async function submitExpense() {
    const amount = num(expAmount);
    if (amount <= 0) return setError("Enter an expense amount above zero.");
    if (!expPayee.trim()) return setError("Enter who was paid (payee).");
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": expenseIdemRef.current },
        body: JSON.stringify({
          action: "add_expense",
          payeeType: "company",
          payeeName: expPayee.trim(),
          amount,
          memo: expMemo.trim() || `Expense against ${number} (${customerNameOf(invoice)})`,
          receiptRef: expReceiptRef.trim() || undefined,
          expenseAccountCode: expAccountCode.trim() || undefined,
          // Tag the source invoice for traceability; the accounts route
          // ignores unknown fields today, the memo carries the number.
          invoiceId: invoice.id,
          invoiceNumber: number,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
      toastNotify.success(
        `Expense of ${formatCurrency(amount)} recorded against ${number}${data?.journal?.voucherNumber ? ` (${data.journal.voucherNumber})` : ""}`
      );
      setDialog(null);
      await onChanged();
    } catch (e: any) {
      setError(e?.message || "Could not record the expense.");
    } finally {
      setBusy(false);
    }
  }

  const itemCls =
    "w-full flex items-start gap-2.5 px-3 py-2 text-left text-xs font-semibold text-[#27272A] hover:bg-emerald-50 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent transition";
  const subCls = "block text-[10px] font-medium text-[#A1A1AA] mt-0.5";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Actions for invoice ${number}`}
        onClick={toggleMenu}
        className="h-8 w-8 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[#52525B] inline-flex items-center justify-center transition"
      >
        <MoreVertical className="w-4 h-4" />
      </button>

      {open && pos && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            role="menu"
            style={{ top: pos.top, left: pos.left }}
            className="fixed z-50 w-[248px] rounded-xl border border-[#E4E4E7] bg-white shadow-xl py-1.5 overflow-hidden"
          >
            <p className="px-3 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-widest text-[#A1A1AA]">
              {number}
            </p>
            <button
              type="button"
              role="menuitem"
              disabled={!canConvertToReturn || cancelled}
              title={cancelled ? "This invoice is cancelled" : !canConvertToReturn ? "Needs the accounts.post_entries permission" : undefined}
              onClick={() => { if (onConvertToReturn) { setOpen(false); onConvertToReturn(invoice); } else openReturn(); }}
              className={itemCls}
            >
              <Undo2 className="w-4 h-4 mt-px text-[#0D7A5F]" />
              <span>
                Convert to Return
                {!canConvertToReturn && <span className={subCls}>Needs accounts posting permission</span>}
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!canDuplicate}
              title={!canDuplicate ? "Needs the invoices.create permission" : undefined}
              onClick={() => {
                setOpen(false);
                onDuplicate(invoice);
              }}
              className={itemCls}
            >
              <Copy className="w-4 h-4 mt-px text-[#0D7A5F]" />
              <span>
                Duplicate
                <span className={subCls}>Opens a prefilled copy for review</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                printInvoiceDocument(invoice, "packing");
              }}
              className={itemCls}
            >
              <Package className="w-4 h-4 mt-px text-[#0D7A5F]" />
              <span>Packing Slip</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                printInvoiceDocument(invoice, "invoice");
              }}
              className={itemCls}
            >
              <Download className="w-4 h-4 mt-px text-[#0D7A5F]" />
              <span>Download / Print Invoice</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!canAddExpense || cancelled}
              title={cancelled ? "This invoice is cancelled" : !canAddExpense ? "Needs the accounts.post_entries permission" : undefined}
              onClick={openExpense}
              className={itemCls}
            >
              <ReceiptText className="w-4 h-4 mt-px text-[#0D7A5F]" />
              <span>
                Add Expenses
                {!canAddExpense && <span className={subCls}>Needs accounts posting permission</span>}
              </span>
            </button>
            <div className="my-1.5 border-t border-[#F4F4F5]" />
            <button
              type="button"
              role="menuitem"
              disabled
              title="Voiding reverses the invoice journal, customer ledger and applied advances. That backend action is not built yet, so this stays disabled rather than pretending."
              className={cn(itemCls, "text-rose-700")}
            >
              <Ban className="w-4 h-4 mt-px" />
              <span>
                Make Void
                <span className={subCls}>Not available yet — needs the void reversal in Accounts</span>
              </span>
            </button>
          </div>
        </>
      )}

      {dialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !busy && setDialog(null)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={dialog === "return" ? `Convert ${number} to return` : `Add expense against ${number}`}
            className="w-full max-w-lg rounded-2xl bg-white shadow-2xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[#F4F4F5]">
              <div>
                <h3 className="text-sm font-extrabold text-[#18181B]">
                  {dialog === "return" ? "Convert to Return (Credit Note)" : "Add Expenses"}
                </h3>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  {number} &middot; {customerNameOf(invoice)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                disabled={busy}
                onClick={() => setDialog(null)}
                className="h-8 w-8 rounded-lg hover:bg-[#F4F4F5] text-[#52525B] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-5 py-4 space-y-3">
              {dialog === "return" ? (
                <>
                  {items.length > 0 ? (
                    <div className="space-y-2">
                      {items.map((item, i) => {
                        const invoicedQty = num(pick(item, ["quantity", "qty", "plannedQty"]));
                        const rate = num(pick(item, ["unitRate", "rate", "price", "unitPrice"]));
                        return (
                          <div key={item.id || i} className="flex items-center gap-3 rounded-xl border border-[#F4F4F5] px-3 py-2">
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-semibold text-[#27272A] truncate">
                                {String(pick(item, ["description", "name"]) || "Item")}
                              </p>
                              <p className="text-[10px] text-[#A1A1AA]">
                                Invoiced {invoicedQty} &times; {formatCurrency(rate)}
                              </p>
                            </div>
                            <label className="text-[10px] font-bold uppercase tracking-wide text-[#71717A]">
                              Return qty
                              <input
                                type="number"
                                min="0"
                                max={invoicedQty}
                                step="any"
                                value={returnQtys[i] || ""}
                                onChange={(e) => setReturnQtys((q) => ({ ...q, [i]: e.target.value }))}
                                className="mt-1 block w-24 h-9 px-2 rounded-lg border border-[#E4E4E7] text-xs font-medium focus:outline-none focus:border-[#0D7A5F]"
                                placeholder="0"
                              />
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-2">
                      <div className="col-span-3">
                        <label className={LABEL_CLS}>Returned item / service</label>
                        <input value={manualDesc} onChange={(e) => setManualDesc(e.target.value)} className={INPUT_CLS} placeholder="Description" />
                      </div>
                      <div>
                        <label className={LABEL_CLS}>Qty</label>
                        <input type="number" min="0" step="any" value={manualQty} onChange={(e) => setManualQty(e.target.value)} className={INPUT_CLS} />
                      </div>
                      <div className="col-span-2">
                        <label className={LABEL_CLS}>Unit price (PKR)</label>
                        <input type="number" min="0" step="any" value={manualRate} onChange={(e) => setManualRate(e.target.value)} className={INPUT_CLS} placeholder="0" />
                      </div>
                    </div>
                  )}
                  <div>
                    <label className={LABEL_CLS}>Reason (required)</label>
                    <input
                      value={returnReason}
                      onChange={(e) => setReturnReason(e.target.value)}
                      className={INPUT_CLS}
                      placeholder="e.g. Customer returned unused material"
                    />
                  </div>
                  <p className="text-[11px] text-[#71717A]">
                    Credit note total: <b className="text-[#18181B]">{formatCurrency(returnTotal)}</b> (tax is
                    split by Accounts from the invoice tax snapshot). Stock comes back only for warehouse
                    product lines; other lines post the credit note only.
                  </p>
                </>
              ) : (
                <>
                  <div>
                    <label className={LABEL_CLS}>Paid to (payee)</label>
                    <input value={expPayee} onChange={(e) => setExpPayee(e.target.value)} className={INPUT_CLS} placeholder="e.g. Transporter / vendor name" />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className={LABEL_CLS}>Amount (PKR)</label>
                      <input type="number" min="0" step="any" value={expAmount} onChange={(e) => setExpAmount(e.target.value)} className={INPUT_CLS} placeholder="0" />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Receipt reference (optional)</label>
                      <input value={expReceiptRef} onChange={(e) => setExpReceiptRef(e.target.value)} className={INPUT_CLS} placeholder="Bill / slip no." />
                    </div>
                  </div>
                  <div>
                    <label className={LABEL_CLS}>Memo</label>
                    <input value={expMemo} onChange={(e) => setExpMemo(e.target.value)} className={INPUT_CLS} />
                  </div>
                  <div>
                    <label className={LABEL_CLS}>Expense account code (optional)</label>
                    <input
                      value={expAccountCode}
                      onChange={(e) => setExpAccountCode(e.target.value)}
                      className={INPUT_CLS}
                      placeholder="Leave blank for the default expense account"
                    />
                    <p className="mt-1 text-[10px] text-[#A1A1AA]">
                      Posts an expense voucher from the default disbursing account, tagged to {number} in the memo.
                    </p>
                  </div>
                </>
              )}

              {error && (
                <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs font-medium text-rose-700">
                  {error}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-[#F4F4F5]">
              <button
                type="button"
                disabled={busy}
                onClick={() => setDialog(null)}
                className="h-9 px-4 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] transition disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={dialog === "return" ? submitReturn : submitExpense}
                className="h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold transition disabled:opacity-50"
              >
                {busy ? "Posting…" : dialog === "return" ? "Post Credit Note" : "Record Expense"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
