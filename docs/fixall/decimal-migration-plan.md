# FIX-ALL #5 — Float → Decimal money migration: PREPARED PLAN (not executed)

**Status: STOPPED with plan, deliberately.** Per the batch rule, a half-done
money migration is worse than none. This document is the prepared plan: the
column inventory, the draft SQL, the code-side conversion scope, and the
risks. The schema in this batch was NOT converted — no Float column changed
type, so nothing in the accompanying code depends on this plan.

## Why it was not converted in this pass

1. **Blast radius.** 209 Float fields exist in `prisma/schema.prisma`;
   **121 of them are money** (inventory below) across 41 models — including
   the posting engine's own `JournalLine.debit` / `JournalLine.credit` and
   every sub-ledger (`CustomerLedgerEntry`, `VendorLedgerEntry`,
   `BankStatementLine` running balances).
2. **tsc cannot prove it safe.** Prisma `Decimal` fields come back as
   Decimal.js objects. Arithmetic on them with JS operators silently
   produces wrong results (`Decimal + number` string-concatenates or NaNs),
   and this codebase passes money through `any`-typed payloads extensively
   (route bodies, service params typed as `Ellipsis | any`, JSON blobs). The
   compiler catches only the fully-typed paths; the failure mode of a
   missed site is a corrupted journal in production books, not a build
   error. The posting engine itself validates with
   `Number.isFinite(line.debit)` and `Math.round(line.debit * 100)` —
   both change meaning on Decimal inputs.
3. **Serialization contract.** `NextResponse.json` serializes Decimal via
   Decimal.js `toJSON()` → a **string**. Every numeric consumer (ERP UI
   totals, the mobile app's billing math, `computeJobTotals` comparisons)
   would need an explicit boundary conversion, or sums silently become
   string concatenations.
4. **Deploy mechanics.** `deploy.sh` runs no migrations; the conversion SQL
   must be applied by hand to the live database. Converting
   `JournalLine` on live books is the single highest-risk schema change in
   this system and deserves its own maintenance window, its own backup /
   restore rehearsal, and a code freeze — not a ride-along in a 9-item
   batch.

## Column inventory — money (121)

```
BOQChangeOrder.amountImpact
BOQItem.actualCost
BOQItem.pendingActualCost
BankStatementLine.credit
BankStatementLine.debit
BankStatementLine.runningBalance
CompanySettings.approvalThreshold
CustomerLedgerEntry.clearedAmount
CustomerLedgerEntry.credit
CustomerLedgerEntry.debit
CustomerLedgerEntry.runningBalance
Employee.eobiEmployeeShare
Employee.eobiEmployerShare
Employee.salary
EmployeeAdvance.amount
FinalSettlement.advanceDeduction
FinalSettlement.expenseAdjustment
FinalSettlement.grossAmount
FinalSettlement.leaveEncashment
FinalSettlement.netAmount
FixedAsset.acquisitionCost
FixedAsset.bookValue
FixedAsset.salvageValue
HisaabSettlement.amountCollected
HisaabSettlement.amountExpected
HisaabSettlement.amountReceivedByAccountant
HisaabSettlement.balanceDue
HisaabSettlement.discountAmount
Invoice.amount
Invoice.discountAmount
Invoice.subtotal
Invoice.taxAmount
Job.discountAmount
Job.focAmountReceived
JobDiscountRequest.approvedAmount
JobDiscountRequest.discountValue
JobDiscountRequest.requestedAmount
JobExpenseClaim.amount
JournalLine.credit
JournalLine.debit
LeaveBalance.balance
Offer.salary
PartyOpeningBalance.credit
PartyOpeningBalance.debit
PayrollRun.totalDeductions
PayrollRun.totalGross
PayrollRun.totalNet
Payslip.advanceDeduction
Payslip.employerEobi
Payslip.eobiDeduction
Payslip.expenseAdjustment
Payslip.grossSalary
Payslip.netSalary
Payslip.taxDeduction
PosRegisterSession.cardSalesAmount
PosRegisterSession.cashInTotal
PosRegisterSession.cashOutTotal
PosRegisterSession.cashSalesAmount
PosRegisterSession.closingCash
PosRegisterSession.discrepancy
PosRegisterSession.expectedCash
PosRegisterSession.openingFloat
PosRegisterSession.totalSalesAmount
PosSale.amountTendered
PosSale.cardAmount
PosSale.cashAmount
PosSale.changeGiven
PosSale.discountAmount
PosSale.subtotal
PosSale.taxAmount
PosSale.totalAmount
PosSaleItem.discountAmount
PosSaleItem.unitPrice
Product.costPrice
Product.unitPrice
Project.contractValue
Project.invoicedAmount
Project.paidAmount
Project.totalBudget
ProjectExpense.amount
ProjectMilestone.amount
PurchaseOrder.netPayable
PurchaseOrder.totalAmount
PurchaseOrder.whtAmount
PurchaseOrderItem.lineTotal
PurchaseOrderItem.unitCost
PurchaseRequisitionItem.estimatedPrice
Quotation.totalAmount
RfqItem.targetPrice
RfqVendor.totalQuoted
SupplierInvoice.discountAmount
SupplierInvoice.discountValue
SupplierInvoice.grossAmount
SupplierInvoice.lineDiscountTotal
SupplierInvoice.paidAmount
SupplierInvoice.priceVariance
SupplierInvoice.subtotal
SupplierInvoice.taxAmount
SupplierInvoice.totalAmount
SupplierInvoiceItem.billedUnitPrice
SupplierInvoiceItem.discountAmount
SupplierInvoiceItem.lineTotal
SupplierInvoiceItem.poUnitPrice
SupplierInvoiceItem.variance
SupplierPayment.amount
SupplierPayment.whtAmount
TechnicianLedgerEntry.amount
VendorLedgerEntry.clearedAmount
VendorLedgerEntry.credit
VendorLedgerEntry.debit
VendorLedgerEntry.runningBalance
VendorLedgerEntry.whtWithheld
VendorQuotationItem.lineTotal
VendorQuotationItem.unitPrice
WorkshopJobCard.estimatedCost
WorkshopJobCard.totalJobCost
WorkshopJobCard.totalLabourCost
WorkshopJobCard.totalMaterialCost
WorkshopMaterialRequisition.totalCost
WorkshopMaterialRequisition.unitCost
WorkshopScrapItem.disposalValue
```

Excluded by design (88 fields): quantities (`quantity*`, `qty*`,
`stockQuantity`, ledger `qty`), coordinates (`lat`/`lng`), percents and
rates (`taxRate`, `discountPercent`, `whtRate` — rates are not money;
converting them is a separate, optional decision), scores
(`confidenceScore`, `qualityScore`), and physical measures
(`radiusMeters`, `testingPressurePsi`, `faceEmbedding`, leave-day counts).
`unitRate` / `unitPrice` / `costPrice` ARE money and are included above.

## Draft SQL

`decimal-migration-draft.sql` (same folder) contains one
`ALTER TABLE ... ALTER COLUMN ... TYPE numeric(19,2) USING round(...::numeric, 2)`
per money column. Notes:

- `numeric(19,2)` matches the system's cent-based rounding discipline.
  Columns that legitimately carry 4-dp values today (moving-average
  `Product.costPrice` is rounded to 4 dp in `InventoryService`) would lose
  precision at 2 dp — decide per column: `costPrice`-class columns should
  be `numeric(19,4)`. The draft uses (19,2) uniformly as a starting point
  for review, NOT as a final decision.
- Columns with Float defaults keep working (`@default(0)` maps cleanly),
  but every `@default` should be re-checked after conversion.
- Run inside one transaction with a verified pg_dump first; the `USING
  round(...)` makes the conversion lossy-by-design (sub-cent Float noise
  is discarded — that is the point), so reconcile trial-balance totals
  before/after and keep the dump until the books close.

## Code-side conversion scope (the real work)

1. **Boundary helper**: a single `toMoney(value): number` /
   `dec(value): Prisma.Decimal` pair in `src/lib/money.ts`; every service
   converts at its edges. No raw Decimal arithmetic outside the helper.
2. **Posting engine first**: `AccountsPostingService.post` accepts numbers
   today (validates + cent-rounds). Convert it to accept
   `number | Decimal`, normalize internally, and store Decimal. Every
   caller (30+ post sites) then converts in a second pass.
3. **Hot paths in order**: JobsService billing (`computeJobTotals`,
   finalize, hisaab), POS checkout, expense clearance, payroll
   (`PayrollService`, `Payslip`), procurement (PO/GRN/bill/payment),
   returns, final settlement, bank reconciliation running balances.
4. **API serialization**: decide ONE contract — serialize Decimal as
   number (custom replacer / per-route `.toNumber()` maps) — and apply it
   to every route returning money rows, plus the mobile app's parsers.
5. **Tests**: replay the audit's verification battery (settle → re-settle,
   POS zero-value + discount sales, invoice reprint stability, payroll
   run) against a restored production dump before any live cutover.

## Recommended sequencing when the owner schedules it

1. Freeze + full backup; restore the dump to a staging DB.
2. Apply the draft SQL (with per-column precision decisions) to staging.
3. Convert the posting engine + boundary helper; tsc gate.
4. Convert services in the order above, one commit each, tsc + battery
   per step, all against staging.
5. Serialization pass + app compatibility build.
6. Live window: backup → SQL → deploy → battery → reconcile trial
   balance against the pre-migration snapshot.
