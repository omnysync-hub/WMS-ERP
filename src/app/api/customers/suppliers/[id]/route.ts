export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { actorHasPermission, requireAnyProcurementPermission } from "@/lib/auth/erpActor";

/**
 * Supplier 360 detail (Customer 360 page, Suppliers tab — 2026-12-24):
 * vendor master + purchase orders + supplier invoices + payments + AP
 * ledger in one view. Read-only; vendor editing stays in Procurement.
 *
 * Gate mirrors the Procurement "Vendors" tab exactly
 * (procurement.vendor.manage | procurement.po.create | procurement.rfq.manage).
 * Money fields additionally need procurement.costs.view (same cost-masking
 * rule as /api/procurement?view=vendors); bank details only go to
 * vendor-master managers.
 */
const SUPPLIER_VIEW_PERMS = [
  "procurement.vendor.manage",
  "procurement.po.create",
  "procurement.rfq.manage",
];

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const gate = requireAnyProcurementPermission(req, SUPPLIER_VIEW_PERMS);
    if (gate.error) return gate.error;
    const canViewCosts = actorHasPermission(gate.actor, "procurement.costs.view");
    const canManageVendors = actorHasPermission(gate.actor, "procurement.vendor.manage");

    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: "Supplier ID is required" }, { status: 400 });
    }

    const vendor = await prisma.vendor.findUnique({
      where: { id },
      include: {
        purchaseOrders: {
          select: {
            id: true,
            poNumber: true,
            poDate: true,
            expectedDeliveryDate: true,
            status: true,
            paymentTerms: true,
            currency: true,
            totalAmount: true,
            whtAmount: true,
            netPayable: true,
          },
          orderBy: { poDate: "desc" },
          take: 50,
        },
        supplierInvoices: {
          select: {
            id: true,
            invoiceNumber: true,
            referenceNumber: true,
            invoiceDate: true,
            dueDate: true,
            subtotal: true,
            taxAmount: true,
            totalAmount: true,
            paidAmount: true,
            paymentStatus: true,
            matchStatus: true,
            po: { select: { poNumber: true } },
          },
          orderBy: { invoiceDate: "desc" },
          take: 50,
        },
        supplierPayments: {
          select: {
            id: true,
            paymentNumber: true,
            paymentDate: true,
            amount: true,
            paymentMethod: true,
            reference: true,
            whtAmount: true,
            supplierInvoice: { select: { invoiceNumber: true, referenceNumber: true } },
          },
          orderBy: { paymentDate: "desc" },
          take: 50,
        },
        vendorLedgerEntries: {
          orderBy: { postingDate: "desc" },
          take: 100,
        },
      },
    });

    if (!vendor) {
      return NextResponse.json({ error: "Supplier not found" }, { status: 404 });
    }

    // Full-history aggregates (the lists above are capped for display).
    const [poAgg, openPoCount, invoiceAgg, paymentAgg, ledgerAgg] = await Promise.all([
      prisma.purchaseOrder.aggregate({
        where: { vendorId: id, status: { not: "cancelled" } },
        _count: true,
        _sum: { totalAmount: true },
      }),
      prisma.purchaseOrder.count({
        where: {
          vendorId: id,
          status: { in: ["approved", "sent_to_vendor", "partially_received"] },
        },
      }),
      prisma.supplierInvoice.aggregate({
        where: { vendorId: id, matchStatus: { not: "cancelled" } },
        _count: true,
        _sum: { totalAmount: true, paidAmount: true },
      }),
      prisma.supplierPayment.aggregate({
        where: { vendorId: id },
        _count: true,
        _sum: { amount: true, whtAmount: true },
      }),
      prisma.vendorLedgerEntry.aggregate({
        where: { vendorId: id },
        _sum: { debit: true, credit: true, whtWithheld: true },
      }),
    ]);

    // AP balance: credit (bills) - debit (payments), SubLedgerService sign.
    const ledgerBalance = round2(
      (ledgerAgg._sum.credit || 0) - (ledgerAgg._sum.debit || 0)
    );
    const totalInvoiced = round2(invoiceAgg._sum.totalAmount || 0);
    const totalPaid = round2(invoiceAgg._sum.paidAmount || 0);

    const {
      purchaseOrders,
      supplierInvoices,
      supplierPayments,
      vendorLedgerEntries,
      bankName,
      bankAccountTitle,
      bankAccountNumber,
      ...master
    } = vendor;

    const money = (n: number | null | undefined) =>
      canViewCosts ? round2(n || 0) : null;

    return NextResponse.json({
      ...master,
      ...(canManageVendors ? { bankName, bankAccountTitle, bankAccountNumber } : {}),
      costsMasked: !canViewCosts,
      stats: {
        totalPurchaseOrders: poAgg._count,
        openPurchaseOrders: openPoCount,
        totalPoValue: money(poAgg._sum.totalAmount),
        totalInvoices: invoiceAgg._count,
        totalInvoiced: money(totalInvoiced),
        totalPaid: money(totalPaid),
        outstandingInvoices: money(Math.max(0, totalInvoiced - totalPaid)),
        totalPayments: paymentAgg._count,
        totalPaymentsValue: money(paymentAgg._sum.amount),
        whtWithheld: money(ledgerAgg._sum.whtWithheld),
        ledgerBalance: money(ledgerBalance),
      },
      purchaseOrders: purchaseOrders.map((po) => ({
        ...po,
        totalAmount: money(po.totalAmount),
        whtAmount: money(po.whtAmount),
        netPayable: money(po.netPayable),
      })),
      supplierInvoices: supplierInvoices.map((inv) => ({
        ...inv,
        subtotal: money(inv.subtotal),
        taxAmount: money(inv.taxAmount),
        totalAmount: money(inv.totalAmount),
        paidAmount: money(inv.paidAmount),
        outstanding: money(Math.max(0, inv.totalAmount - inv.paidAmount)),
      })),
      supplierPayments: supplierPayments.map((pay) => ({
        ...pay,
        amount: money(pay.amount),
        whtAmount: money(pay.whtAmount),
      })),
      vendorLedgerEntries: vendorLedgerEntries.map((e) => ({
        ...e,
        debit: money(e.debit),
        credit: money(e.credit),
        runningBalance: money(e.runningBalance),
        whtWithheld: money(e.whtWithheld),
        clearedAmount: money(e.clearedAmount),
      })),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
