// Jobs QA 2026-12-14 fix checks for the pure validators + error classifier.
// Run: node scripts/test-jobs-qa-fixes.mjs   (no DB / server needed)
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  jobLineError,
  jobPaymentError,
  jobQuantityError,
  isExternalPhotoUrl,
  MAX_JOB_REMARKS_LENGTH,
} from "../src/lib/jobInputValidation.ts";

let n = 0;
const ok = (cond, label) => {
  assert.ok(cond, label);
  n++;
};

// Create / add_service lines: negative rate, huge qty x rate (QA scenarios 12-13, 60)
ok(jobLineError(1, -500, "job item 1")?.includes("non-negative"), "negative unitRate rejected");
ok(jobLineError(999999, 99999999, "job item 1"), "huge qty x rate rejected");
ok(jobLineError(0, 100), "qty 0 rejected");
ok(jobLineError(-1, 100), "qty -1 rejected");
ok(jobLineError("x", 100), "qty text rejected");
ok(jobLineError(1, "abc"), "rate text rejected");
ok(jobLineError(2, 15000) === null, "normal line accepted");
ok(jobLineError(301, 20) === null, "copper 301ft line accepted");
ok(jobLineError(4, 0) === null, "zero-rated line accepted");
ok(jobLineError(1, undefined) === null, "omitted rate accepted as zero-rated");
ok(jobLineError(100000, 1000) === null, "boundary qty accepted");
ok(jobLineError(100001, 1), "qty above cap rejected");

// Quantities: usage / stock movements
ok(jobQuantityError(-1, "Used quantity", { allowZero: true }), "negative usage rejected");
ok(jobQuantityError(0, "Used quantity", { allowZero: true }) === null, "zero usage accepted");
ok(jobQuantityError(0, "Quantity"), "zero issue qty rejected");
ok(jobQuantityError(1e9, "Quantity"), "huge issue qty rejected");
ok(jobQuantityError(5, "Quantity") === null, "normal qty accepted");

// Payments
ok(jobPaymentError(-5, "Collected payment amount"), "negative payment rejected");
ok(jobPaymentError(999999999), "huge payment rejected");
ok(jobPaymentError(38250) === null, "normal payment accepted");
ok(jobPaymentError(0) === null, "zero payment accepted");

// Proof photos: external URLs rejected, own refs / data URLs are not external
ok(isExternalPhotoUrl("https://example.com/fake.jpg"), "external https photo flagged");
ok(isExternalPhotoUrl("http://example.com/fake.jpg"), "external http photo flagged");
ok(!isExternalPhotoUrl("/api/mobile/photos/48343f55-8caa-410e-9097-ebee7794d119"), "own upload ref ok");
ok(!isExternalPhotoUrl("data:image/png;base64,AAAA"), "legacy data URL ok");

// Remarks cap is a real cap (QA scenario 20: 100,022 chars)
ok(MAX_JOB_REMARKS_LENGTH < 100022 && MAX_JOB_REMARKS_LENGTH >= 1000, "remarks cap sane");

// apiError classifier: add_service on Cancelled must be 400, not 500.
// The classifier imports next/server, so assert on its verb list directly
// plus the exact service messages it must classify.
const apiError = readFileSync(new URL("../src/lib/apiError.ts", import.meta.url), "utf8");
const verbList = apiError.match(/\^Cannot \(([^)]+)\)\\b/)?.[1] || "";
for (const verb of ["complete", "add", "remove"]) {
  ok(verbList.split("|").includes(verb), `apiError classifies 'Cannot ${verb}...' as 400`);
}
const cannotRe = new RegExp(`^Cannot (${verbList})\\b`);
ok(cannotRe.test("Cannot add services/items to a job in status 'Cancelled'."), "add_service Cancelled -> 400");
ok(cannotRe.test("Cannot complete: collected payment PKR 99,999 exceeds the amount due PKR 1,000"), "overpayment -> 400");
ok(!cannotRe.test("Cannot read properties of undefined"), "runtime TypeError stays 500");
ok(!cannotRe.test("Cannot assign to read only property 'x'"), "runtime assign stays 500");

console.log(`jobs-qa-fixes: ${n} checks passed`);
