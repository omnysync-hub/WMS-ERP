# Inter-Branch Transfer Guide (Stock & Cash)

One entry, both sides recorded. Nothing moves on a phone call and a
notebook: if it is not a transfer in the system, it did not happen.
Every transfer carries a shared reference number (`transferNo`) visible
to both branches and in both cashbooks/stock ledgers.

## Statuses — what each one means

| Status | Meaning |
|---|---|
| `draft` | Being prepared by the sending branch; nothing has moved. |
| `pending_approval` | Sent for approval per the configured policy. |
| `approved` | Approved; ready to dispatch (stock) / release (cash). |
| `in_transit` | Dispatched: stock has left the sender's available quantity and not yet landed at the receiver. Cash is committed. |
| `partially_received` | Receiver confirmed part of the quantity; remainder still in transit or to be short-closed. |
| `received` | Fully received and closed. Sent = received + short, always. |
| `rejected` | Approver refused it; nothing moved. |
| `cancelled` | Withdrawn before dispatch; nothing moved. |

A transfer cannot be edited after dispatch — correct mistakes with a
new transfer back, so the trail stays provable.

## Who approves (configured by Super Admin)

Set separately for stock and cash in Settings → Branches:

- **Sending Branch Admin** — sender's admin releases it; receiver
  confirms receipt. Fast, branch autonomy.
- **Receiving Branch Admin** — receiver must accept before it lands in
  their stock/books.
- **Super Admin only** — full head-office control, slower.
- **Mixed with limit (default)** — Branch Admins approve routine
  transfers; anything above the set amount/quantity also needs Super
  Admin approval.

The Super Admin can always approve or reject any transfer, whatever the
setting. The person who created a transfer should not be its approver;
if your branch has only one admin, route approval to the other branch
or Super Admin by policy choice above.

## Stock transfer, step by step

1. **Create (sending branch):** Transfers → New Stock Transfer: receiving
   branch, items and quantities. Save as draft or submit.
2. **Approve:** per policy above. Rejection needs a reason in notes.
3. **Dispatch:** confirm dispatch; status `in_transit`, stock leaves the
   sender's available quantity immediately. Print/attach the transfer
   reference with the goods.
4. **Receive (receiving branch):** on arrival, confirm quantities
   actually received — full or partial. Received stock lands in the
   receiver's quantity; accounting entries post automatically on both
   sides through the locked inter-branch accounts.
5. **Short/damaged:** record the short quantity with a reason when
   closing. The invariant is always **sent = received + short**;
   nothing silently disappears. Repeated shorts on a route/item are a
   management signal — check the audit log and transfer history.
6. **Close:** status `received` once fully accounted (received + short
   = sent).

Do not receive stock that has no transfer, and do not dispatch against
a draft. If goods arrive without a transfer, the sending branch creates
and approves it first, then the receiver confirms — same day.

## Cash / bank transfer, step by step

1. **Create (sending branch):** Transfers → New Cash Transfer: receiving
   branch, amount, from-account (own cash/bank), to-account (receiver's
   cash/bank).
2. **Approve:** per policy above (cash may be stricter than stock).
3. **Release:** on approval the sender's balance decreases and the
   receiver's increases in one entry — the two sides can never
   disagree. Both branches see it in their cashbook under the shared
   transfer reference.
4. **Confirm:** receiving branch confirms receipt against bank/cash in
   hand. A mismatch is raised the same day, never adjusted silently.

Never use a general voucher to move money between branches — vouchers
are for within-branch entries; inter-branch movement goes through
transfers so both books carry the same reference.

## Rules that protect both branches

- A branch can only send from its own stock/accounts and only receive
  into its own. You cannot create a transfer between two other branches
  (Super Admin excepted).
- Quantities and amounts are locked at approval; changes mean cancel
  (before dispatch) and recreate.
- `in_transit` older than the expected travel time gets chased daily
  until received or short-closed — it is stock/cash that exists in
  neither branch's available balance.
- Every create/approve/dispatch/receive/reject/cancel lands in the
  branch audit log with who and when (PKT). Nobody edits the log.
- Core inter-branch accounts are locked and identical in every branch;
  if a transfer fails to post, escalate — do not rename or delete core
  accounts to force it through.

## Troubleshooting

| Symptom | Likely cause / action |
|---|---|
| Transfer stuck `pending_approval` | Approver per policy has not acted; check Settings → Branches approval mode/limit, then chase that admin (or Super Admin). |
| Receiver cannot see the transfer | Wrong receiving branch selected, or still `draft`. Sender checks and resubmits; do not create a duplicate. |
| Received less than sent | Receive the actual quantity, short-close the rest with reason; sender investigates before the next dispatch on that route. |
| Cash received but balance unchanged | Confirm the transfer reached `received`/released status and check the cashbook for the transfer reference; if absent, escalate with the reference number — do not post a manual voucher. |
| Duplicate transfer created | Cancel the undispatched duplicate; if both dispatched, receive one and return the other via a new transfer back. |
