/** Pure-rule checks for the 2026-12-14 procurement QA fixes (no DB). */
import assert from "node:assert";
import { validatePrAttachments } from "../src/lib/procurement/prRules";
import { computeSupplierBillTotals } from "../src/lib/procurement/billDiscount";

const png = "data:image/png;base64,iVBORw0KGgo=";
const pdf = "data:application/pdf;base64,JVBERi0=";
// MIME must match declared type (P2-5)
assert.equal(validatePrAttachments([{ name: "a.png", type: "image/png", size: 10, dataUrl: png }]), null);
assert.match(validatePrAttachments([{ name: "a.png", type: "image/png", size: 10, dataUrl: pdf }]) || "", /does not match/);
assert.match(validatePrAttachments(Array.from({ length: 11 }, (_, i) => ({ name: `${i}.png`, type: "image/png", size: 1, dataUrl: png }))) || "", /At most 10/);
// Discount bounds (P1-4)
assert.throws(() => computeSupplierBillTotals({ items: [{ billedQuantity: 1, billedUnitPrice: 100, discountPercent: 150 }] }), /between 0 and 100/);
assert.throws(() => computeSupplierBillTotals({ items: [{ billedQuantity: -1, billedUnitPrice: 100 }] }), /cannot be negative/);
assert.equal(computeSupplierBillTotals({ items: [{ billedQuantity: 3, billedUnitPrice: 100 }] }).totalAmount, 300);
console.log("verify-procurement-fixes: all checks passed");
