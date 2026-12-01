import { prisma } from "@/lib/prisma";
import { pktParts, pktStartOfDay } from "@/lib/pktTime";
import { AccountsPostingService } from "./AccountsPostingService";
import { AccountMappingService } from "./AccountMappingService";

export interface CreateFixedAssetParams {
  tx?: any;
  name: string;
  category: string;
  hrmAssetId?: string;
  acquisitionDate: Date;
  acquisitionCost: number;
  salvageValue?: number;
  usefulLifeMonths: number;
  depreciationMethod?: "straight_line";
  assetAccountCode?: string;
  accumDeprAccountCode?: string;
  deprExpenseAccountCode?: string;
}

export class FixedAssetService {
  /**
   * Register a new fixed asset.
   */
  static async createFixedAsset(params: CreateFixedAssetParams) {
    const db = params.tx ?? prisma;
    const count = await db.fixedAsset.count();
    const assetNumber = `FA-${pktParts().year}-${String(count + 1).padStart(4, "0")}`;

    const salvage = params.salvageValue || 0;
    const cost = params.acquisitionCost;

    const defaultAssetCode = params.assetAccountCode
      || (await AccountMappingService.resolveAccountCode({ transactionType: "fixed_asset_cost" }));
    const defaultAccumCode = params.accumDeprAccountCode
      || (await AccountMappingService.resolveAccountCode({ transactionType: "accumulated_depreciation" }));
    const defaultDeprExpCode = params.deprExpenseAccountCode
      || (await AccountMappingService.resolveAccountCode({ transactionType: "depreciation_expense" }));

    return await db.fixedAsset.create({
      data: {
        assetNumber,
        name: params.name,
        category: params.category,
        hrmAssetId: params.hrmAssetId || null,
        acquisitionDate: params.acquisitionDate,
        acquisitionCost: cost,
        salvageValue: salvage,
        usefulLifeMonths: params.usefulLifeMonths || 60,
        depreciationMethod: params.depreciationMethod || "straight_line",
        assetAccountCode: defaultAssetCode,
        accumDeprAccountCode: defaultAccumCode,
        deprExpenseAccountCode: defaultDeprExpCode,
        accumulatedDepreciation: 0,
        bookValue: cost,
        status: "active",
      },
    });
  }

  /**
   * Run Monthly Fixed Asset Depreciation Routine (SAP-FICO / GAAP Standard).
   * Straight-Line Formula: Monthly = (Acquisition Cost - Salvage Value) / Useful Life Months.
   * Idempotent: Will not double-post if run twice for the same period.
   */
  static async runMonthlyDepreciation(
    periodOrParams: string | { period: string; postedBy?: string },
    postedByParam: string = "System"
  ) {
    const period = typeof periodOrParams === "string" ? periodOrParams : periodOrParams.period;
    const postedBy = typeof periodOrParams === "string" ? (postedByParam || "System") : (periodOrParams.postedBy || "System");
    // 1. Fetch all active assets that haven't been depreciated for this period yet
    const activeAssets = await prisma.fixedAsset.findMany({
      where: {
        status: "active",
        bookValue: { gt: 0 },
      },
    });

    const eligibleAssets = activeAssets.filter((a) => {
      if (a.lastDepreciationPeriod === period) return false;
      if (a.bookValue <= a.salvageValue) return false;
      return true;
    });

    if (eligibleAssets.length === 0) {
      return {
        success: true,
        period,
        processedCount: 0,
        totalDepreciation: 0,
        message: `All assets are already depreciated for period '${period}' or have reached salvage value.`,
      };
    }

    // 2. Calculate depreciation per asset
    let totalDepreciationAmount = 0;
    const assetUpdates: Array<{
      assetId: string;
      actualDepr: number;
      newAccum: number;
      newBook: number;
      isFullyDepreciated: boolean;
      assetName: string;
      assetNumber: string;
    }> = [];

    for (const asset of eligibleAssets) {
      const depreciableBase = Math.max(0, asset.acquisitionCost - asset.salvageValue);
      const standardMonthly = depreciableBase / asset.usefulLifeMonths;

      // Ensure we don't depreciate past salvage value
      const remainingDepreciable = asset.bookValue - asset.salvageValue;
      const actualDepr = Math.round(Math.min(standardMonthly, remainingDepreciable) * 100) / 100;

      if (actualDepr > 0) {
        totalDepreciationAmount += actualDepr;
        const newAccum = Math.round((asset.accumulatedDepreciation + actualDepr) * 100) / 100;
        const newBook = Math.round((asset.acquisitionCost - newAccum) * 100) / 100;
        const isFullyDepreciated = newBook <= asset.salvageValue;

        assetUpdates.push({
          assetId: asset.id,
          actualDepr,
          newAccum,
          newBook,
          isFullyDepreciated,
          assetName: asset.name,
          assetNumber: asset.assetNumber,
        });
      }
    }

    if (totalDepreciationAmount <= 0) {
      return {
        success: true,
        period,
        processedCount: 0,
        totalDepreciation: 0,
        message: "Calculated depreciation is zero.",
      };
    }

    // 3. Post depreciation PER ASSET, each in its own transaction:
    // journal (keyed per asset+period) + that asset's register update
    // commit or roll back together.
    //
    // The old shape — ONE journal keyed per PERIOD with every asset's
    // register update in the same transaction — had a silent hole: add an
    // asset after the period's first run and re-run, and post() returned
    // the existing period journal (idempotent no-op) while the NEW asset's
    // register was still updated — book value dropped with no GL at all.
    // Per-asset keys close it: a key that already exists means that
    // asset's register was already updated with its journal, so the asset
    // is skipped entirely.
    //
    // Accounts come from the ASSET's own codes (resolved via the mappings
    // at creation), not one global pair for every asset, and the journal
    // is dated at the period's PKT month-end, not "today".
    const [periodYear, periodMonth] = period.split("-").map((n) => Number(n));
    const lastDay = new Date(Date.UTC(periodYear, (periodMonth || 1), 0)).getUTCDate();
    const periodEndDate =
      Number.isFinite(periodYear) && Number.isFinite(periodMonth) && periodMonth >= 1 && periodMonth <= 12
        ? pktStartOfDay(periodYear, periodMonth - 1, lastDay) // pktStartOfDay's month is 0-based
        : new Date();

    const assetById = new Map(activeAssets.map((a) => [a.id, a]));
    const postedJournalIds: string[] = [];
    const processedUpdates: typeof assetUpdates = [];
    let processedTotal = 0;

    for (const u of assetUpdates) {
      const key = `asset_depreciation:${period}:${u.assetId}`;
      const alreadyPosted = await prisma.journalEntry.findUnique({
        where: { idempotencyKey: key },
        select: { id: true },
      });
      if (alreadyPosted) continue; // register was updated with that journal

      const asset = assetById.get(u.assetId);
      const je = await prisma.$transaction(async (tx) => {
        const deprExpenseAcc = asset?.deprExpenseAccountCode
          ? await AccountsPostingService.getAccountByCode(asset.deprExpenseAccountCode, tx)
          : await AccountMappingService.resolveAccount({ transactionType: "depreciation_expense", prismaClient: tx });
        const accumDeprAcc = asset?.accumDeprAccountCode
          ? await AccountsPostingService.getAccountByCode(asset.accumDeprAccountCode, tx)
          : await AccountMappingService.resolveAccount({ transactionType: "accumulated_depreciation", prismaClient: tx });
        const entry = await AccountsPostingService.post({
          date: periodEndDate,
          memo: `Monthly depreciation — ${u.assetName} (${u.assetNumber}) — Period ${period}`,
          refType: "asset_depreciation",
          refId: u.assetId,
          postedBy,
          lines: [
            { accountId: deprExpenseAcc.id, debit: u.actualDepr, credit: 0 },
            { accountId: accumDeprAcc.id, debit: 0, credit: u.actualDepr },
          ],
          idempotencyKey: key,
          tx,
        });
        await tx.fixedAsset.update({
          where: { id: u.assetId },
          data: {
            accumulatedDepreciation: u.newAccum,
            bookValue: u.newBook,
            lastDepreciationPeriod: period,
            status: u.isFullyDepreciated ? "fully_depreciated" : "active",
          },
        });
        return entry;
      });
      postedJournalIds.push(je.id);
      processedUpdates.push(u);
      processedTotal = Math.round((processedTotal + u.actualDepr) * 100) / 100;
    }

    const journal = { id: postedJournalIds[0] || null };

    // 5. Log Financial Audit
    await prisma.financialAuditLog.create({
      data: {
        entity: "FixedAsset",
        entityId: period,
        action: "DEPRECIATE",
        afterValue: JSON.stringify({
          period,
          totalDepreciationAmount: processedTotal,
          assetsCount: processedUpdates.length,
          journalEntryIds: postedJournalIds,
        }),
        userName: postedBy,
        userRole: "accountant",
      },
    });

    return {
      success: true,
      period,
      processedCount: processedUpdates.length,
      totalDepreciation: processedTotal,
      journalEntryId: journal.id,
      journalEntryIds: postedJournalIds,
      updates: processedUpdates,
    };
  }

  static async listAssets() {
    return await prisma.fixedAsset.findMany({
      orderBy: { acquisitionDate: "desc" },
    });
  }

  static async createAsset(params: any) {
    return await this.createFixedAsset({
      name: params.name,
      category: params.category,
      acquisitionDate: params.inServiceDate || params.acquisitionDate || new Date(),
      acquisitionCost: Number(params.cost) || Number(params.acquisitionCost) || 0,
      salvageValue: Number(params.salvageValue) || 0,
      usefulLifeMonths: Number(params.usefulLifeMonths) || 60,
      assetAccountCode: params.assetAccountCode,
      accumDeprAccountCode: params.accumDepAccountCode || params.accumDeprAccountCode,
      deprExpenseAccountCode: params.depExpenseAccountCode || params.deprExpenseAccountCode,
      tx: params.tx,
    });
  }

  static postMonthlyDepreciation = this.runMonthlyDepreciation;
}
