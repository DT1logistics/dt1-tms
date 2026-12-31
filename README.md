# DT1 Logistics TMS

Self-contained Transportation Operations Management App.

## Setup

1. `cd dt1-tms`
2. `npm install`
3. `npm start`
4. Open http://localhost:3000

There is no default password in the source. Seeded admin accounts are created with an unknown random password until an admin or the one-time reset below sets one. Existing accounts keep the password they already have.

## Load numbers

New loads receive a yearly number such as `2026-0001` at the moment they are created (driver entry, admin entry, Submit & Approve, or the Logan API). The year is the Eastern calendar year the load is entered, and the sequence resets to `0001` on January 1. Numbers are zero-padded to four digits, then simply gain a fifth digit after `9999`. A number is never reused; deleting a load leaves a gap. Loads already in the system stay unnumbered and show a dash. The number appears on the Loads list (including search), the load and Review Load pages, Settlements, and the driver settlement PDF. It is not shown on customer invoices. Existing website links still use the internal load id.

## Deployment

Deploy to any Node.js host (Render, Railway, DigitalOcean, etc.) and set the PORT environment variable. The SQLite database file will be created automatically.

## Equipment import

Admins can bulk-import trucks and trailers from **Equipment → Import** (`/equipment/import`). Upload a CSV or `.xlsx` file, review the preview, then confirm. Rows are written only after that confirmation, in one database transaction with an `audit_log` entry. A CSV template is available on that page. Sheets named Reference or Notes are skipped.

## Logan load review

Logan (the operations assistant) reviews new loads for missing information. Drivers do not submit review requests and do not see this workflow.

When a load is created in the app or through the API below, and both `LOGAN_WEBHOOK_URL` and `LOGAN_WEBHOOK_KEY` are set, the app POSTs a JSON body to that URL:

```json
{
  "event": "load.created",
  "load_id": 42,
  "load_number": "2026-0001",
  "ticket_number": "T-100",
  "created_by": "Kammy",
  "created_via": "ui",
  "pickup": "Richmond Yard",
  "delivery": "Norfolk Pier",
  "pickup_delivery_summary": "Pickup: Richmond Yard; Delivery: Norfolk Pier",
  "link": "https://dt1-tms.onrender.com/loads/42"
}
```

`created_via` is `ui` or `api`. API-created loads notify Logan too, so the routine can tell its own creates from ones entered in the app. `load_number` is the official yearly number when one has been assigned; unnumbered existing loads still fall back to the ticket number or internal id. `ticket_number` is the driver's ticket when present.

The webhook key is sent as a Bearer token, which is what a Cursor/Grok Bot routine expects (`Authorization: Bearer <LOGAN_WEBHOOK_KEY>`). The POST runs in the background with a short timeout and two retries. A webhook failure is logged (the key is not logged) and does not fail load creation. If either env var is unset, nothing is sent.

Review status on a load is `none`, `needs_review`, `flagged_missing_info`, or `cleared`, with notes, who set it, and when. New loads start as `needs_review`. Admins see a flag on the load list and the load page, and can filter with `/loads?review=flagged`. An admin can edit the notes or clear the flag. Only an admin can reject a load with a reason; that decision is stored with who/when and written to the audit log. Logan's API token can never reject. Accepting a load and Approve for Settlement are admin actions that Logan's API token can also perform only when `LOGAN_API_CAN_APPROVE=1` is set (see Bot API); both are then recorded as `Logan (API)`.

### Bot API

`LOGAN_API_TOKEN` (at least 32 characters, same rule as `BACKUP_TOKEN`) authenticates `Authorization: Bearer <token>`. The token is compared in constant time. If it is unset, these routes are 404. A missing or wrong token is 401. Requests are rate limited per IP. The actor on audit rows is `Logan (API)`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/logan/loads/:idOrNumber` | One load by id, official load number (for example `2026-0001`), or ticket number |
| GET | `/api/logan/loads?flagged=1&limit=50` | Recent loads; `flagged=1` (or `review=flagged`) keeps flagged loads. `limit` max 100, `offset` pages past that cap. `customer_paid=0` or `unpaid=1` lists customer-unpaid loads; `customer_paid=1` lists paid ones |
| GET | `/api/logan/drivers` | Driver id, name, email, and status, for assignment |
| POST | `/api/logan/loads` | Create a load. Same checks as the admin form: a driver is required, and a project is required unless `action` is `draft` |
| POST or PATCH | `/api/logan/loads/:id/review` | Set `review_status` and notes. Cannot accept or reject, and cannot approve (`action`, `decision`, `review_decision`, or `review_status` of accept, approve, or reject returns 403) |
| POST | `/api/logan/loads/:id/accept` | Same as the admin Accept load button. **Only when `LOGAN_API_CAN_APPROVE=1`**, otherwise 403. Submitted loads only. No body needed |
| POST | `/api/logan/loads/:id/approve-settlement` | Same as the admin Approve for Settlement button. **Only when `LOGAN_API_CAN_APPROVE=1`**, otherwise 403. No body needed |
| POST | `/api/logan/loads/:id/customer-payment` | Record a per-load customer payment. **Only when `LOGAN_API_CAN_MARK_PAID=1`**, otherwise 403. Body: `paid_on` (`YYYY-MM-DD`) and `amount_received`. Refuses loads that are on an issued invoice |
| POST | `/api/logan/invoices/mark-paid` | Mark an already issued invoice paid. **Only when `LOGAN_API_CAN_MARK_PAID=1`**, otherwise 403. Identify it by `invoice_number`, `split_id`, or `customer_id`+`project_id`+`week_start`. Cannot create an invoice or assign a number |
| GET | `/api/logan/fuel-rate` | Current weekly diesel rate (latest effective date) and computed FSC % |
| POST | `/api/logan/fuel-rate` | Save the weekly Central Atlantic diesel rate and effective date |

```bash
curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  https://dt1-tms.onrender.com/api/logan/loads?flagged=1

curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"review_status":"flagged_missing_info","review_notes":["Ticket #","BOL file"]}' \
  https://dt1-tms.onrender.com/api/logan/loads/42/review

curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"submit","driver_id":3,"project_id":5,"ticket_number":"T-100","load_date":"2026-11-03","origin":"Richmond Yard","destination":"Norfolk Pier","weight_quantity":18,"rate":12.5}' \
  https://dt1-tms.onrender.com/api/logan/loads

curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  https://dt1-tms.onrender.com/api/logan/fuel-rate

curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"effective_date":"2026-11-16","central_atlantic_rate":6.309}' \
  https://dt1-tms.onrender.com/api/logan/fuel-rate
```

`POST /api/logan/fuel-rate` does the same save as the admin Fuel Rate form (`POST /fuel-rate`): it writes `fuel_rates.central_atlantic_rate` and stores Surcharge % as `(rate − 4.00) / 10` shown as a percent (so $6.309 → 23.09%). Body fields are `effective_date` (required, `YYYY-MM-DD`) and the diesel price as `central_atlantic_rate` (aliases: `diesel_price`, `diesel_rate`, or `rate`). The price must be greater than 0 and at most 20. Unlike the admin form, which always inserts a new history row, the API is idempotent for the same effective date: a second POST updates the existing row for that date (the latest row, if the form already created more than one) and returns 200. A first POST for that date returns 201.

Fuel surcharge on a load is computed at display and invoice time from the weekly rate whose effective date is on or before the Load Date. It is not stored as a frozen amount on the load. Posting a rate therefore changes the computed FSC for matching loads the same way the admin form does; the `loads` table is not updated.

Reject stays on the admin load page (`POST /loads/:id/review-decision`). The API returns 403 for reject, delete, user, password, and equipment changes.

**Accept and Approve for Settlement over the API (`LOGAN_API_CAN_APPROVE`).** These two routes are off by default. They work only when the environment variable `LOGAN_API_CAN_APPROVE` is exactly `1` (it is read on every request; unset, `0`, `true`, or anything else leaves them off and they return 403 `Forbidden`). Nothing else about the token changes.

- `POST /api/logan/loads/:id/accept` runs the same code as the admin Accept load button (`decideLoadReview` with decision `accepted`): the load's review decision becomes accepted, the review flag is set to `cleared` and its notes and missing-info reasons are removed (the 12/14 clear-on-accept rule), and an `Accepted load` audit row is written. The status stays Submitted (the UI label is "Approved"). The API is narrower than the admin page, which shows Accept on every load: only a Submitted load that is not already accepted, not rejected, and not Approved for Settlement or Settled can be accepted. Anything else returns 409 with the reason; an unknown id returns 404.
- `POST /api/logan/loads/:id/approve-settlement` runs the same function as the admin `POST /loads/:id/approve` route (`approveLoadForSettlement` in `server.js`), so it has the same preconditions (`canApproveForSettlement`: Submitted or accepted, not already approved, not settled, not rejected), the same UPDATE, the same review-flag clear, and the same `Approved` audit row. A load that is not eligible returns 409 with the reason; an unknown id returns 404.
- Both record the actor `Logan (API)` (audit `actor_name`, `review_decision_by_name`, and `approved_by_name`).
- Unchanged: `/api/logan/loads/:id/approve` (the old path) still returns 403 and is **not** an alias for approve-settlement. `/reject`, `/delete`, `DELETE /loads/:id`, users, passwords, equipment, and the `forbiddenReviewChange` check on `/review` and `POST /loads` are all still denied. Any method other than POST on `/accept` and `/approve-settlement` is 403.

```bash
curl -s -X POST -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  https://dt1-tms.onrender.com/api/logan/loads/234/accept
curl -s -X POST -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  https://dt1-tms.onrender.com/api/logan/loads/234/approve-settlement
```

On Render, set `LOGAN_WEBHOOK_URL`, `LOGAN_WEBHOOK_KEY`, and `LOGAN_API_TOKEN` in the service dashboard. To let Logan accept and approve loads through the API, also set `LOGAN_API_CAN_APPROVE` to `1` there (a plain value, not a secret; it is not in `render.yaml`, so it is off until set, and removing it turns the two routes back off). They are listed in `render.yaml` with `sync: false`, so a Blueprint sync does not fill them in and preview environments do not receive them.

## Customer payment (12/30/2026)

Customer payment is separate from contractor settlement. A load can be customer-paid in two ways, never both:

- **Per-load payment** (`load_customer_payments`): used when the load is not on an issued TMS invoice. Uber Freight loads that never get a DT1 invoice are the usual case. Admins record, correct, and undo this on the load page. The Loads list shows Customer paid / Customer unpaid and can filter on it. Drivers never see this, in pages or in JSON.
- **Invoice payment**: if the load is on an issued project-week invoice, split invoice, externally recorded invoice, or leftover customer-week mark, payment is recorded by marking that invoice paid. The existing Mark Paid buttons are unchanged.

Recording a per-load payment does not change load status, contractor pay, or settlements, and it works on Approved for Settlement and Settled loads even when load editing is locked. Rejected loads and unsubmitted drafts cannot be marked paid. Submitted, accepted, approved, and settled loads can.

If a load already has a per-load payment, Generate Invoice, Mark Invoiced, Mark Paid on a not-yet-invoiced week, and split/external invoice create are refused until an admin undoes the per-load payment. That keeps the same money from being counted twice. Nothing in this feature creates an invoice, marks a week invoiced, or assigns or consumes an invoice number. The new table is included in the SQLite backup. Deleting a draft or submitted load also deletes its per-load payment row. There is no backfill: deploying this marks nothing paid.

Load JSON from the Logan API includes `customer_payment`: `paid`, `source` (`load` or `invoice`), `invoice_number`, `paid_on`, `amount_received`. `GET /api/logan/loads?customer_paid=0&limit=100&offset=0` pages unpaid loads past the old 100-row cap.

**Customer-payment writes over the API (`LOGAN_API_CAN_MARK_PAID`).** Off unless the variable is exactly `1`, same pattern as `LOGAN_API_CAN_APPROVE`. Identical repeats are idempotent. A different existing payment returns 409. Undo is admin-UI only. The actor is `Logan (API)`.

```bash
curl -s -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  "https://dt1-tms.onrender.com/api/logan/loads?customer_paid=0&limit=100&offset=0"

curl -s -X POST -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"paid_on":"2026-11-27","amount_received":230.00}' \
  https://dt1-tms.onrender.com/api/logan/loads/101/customer-payment

curl -s -X POST -H "Authorization: Bearer $LOGAN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"invoice_number":"DT1-2026-4012","paid_on":"2026-11-27","amount_received":1350.00}' \
  https://dt1-tms.onrender.com/api/logan/invoices/mark-paid
```

## Quo inbound texts

Quo (formerly OpenPhone) can notify this app when a text arrives on the DT1 line. The app checks Quo's signature, then forwards a short summary to Logan's Grok Bot routine. The message text is not written to the database.

`POST /webhooks/quo/message-received`

No login is required. Quo signs the raw body, so the app reads those exact bytes before it parses the JSON.

Current Quo webhooks (API `2026-03-30`) send three headers: `webhook-id`, `webhook-timestamp`, and `webhook-signature`. The signature is a space-separated list of `v1,<base64 HMAC-SHA256>` values over `{webhook-id}.{webhook-timestamp}.{raw body}`. The signing secret looks like `whsec_<base64>`; the HMAC key is the base64-decoded part after `whsec_`. Older OpenPhone webhooks send one header, `openphone-signature`, formatted `hmac;1;<timestamp>;<base64 signature>`, over `{timestamp}.{raw body}` with the base64-decoded secret as the key. This endpoint accepts either scheme. A signature that does not match, or a timestamp more than 5 minutes from now, returns `401` and nothing is forwarded.

Only a `message.received` event is forwarded. Any other event type returns `200` and is ignored. When `QUO_DT1_PHONE_NUMBER` is set (for example `+18042592256`), only texts whose `to` number is that line are forwarded; other numbers return `200` and are ignored. Leave it unset to forward every inbound text. The same delivery is forwarded once; a retry with the same `webhook-id` or message id is ignored for about 10 minutes.

The JSON posted to Logan is:

```json
{
  "source": "quo",
  "line": "+18042592256",
  "from": "+15550001111",
  "to": "+18042592256",
  "body": "Need a truck at the yard",
  "receivedAt": "2026-04-13T12:00:00.000Z",
  "conversationId": "CN123",
  "messageId": "AC-message"
}
```

`LOGAN_QUO_WEBHOOK_KEY` is sent as `Authorization: Bearer <key>`, the same way the load webhook sends `LOGAN_WEBHOOK_KEY`. The app answers Quo with `200` without waiting for Logan. That forward uses one short attempt. The log line includes the message id and whether the forward succeeded or failed. It does not include the text, the signing secret, or the routine key.

If `QUO_WEBHOOK_SECRET`, `LOGAN_QUO_WEBHOOK_URL`, or `LOGAN_QUO_WEBHOOK_KEY` is missing, the endpoint returns `503`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `QUO_WEBHOOK_SECRET` | yes | Quo signing secret (`whsec_...`, or the legacy base64 secret) |
| `LOGAN_QUO_WEBHOOK_URL` | yes | Logan routine URL that receives the summary |
| `LOGAN_QUO_WEBHOOK_KEY` | yes | Bearer token for that routine |
| `QUO_DT1_PHONE_NUMBER` | no | Forward only texts to this line, such as `+18042592256` |

On Render, set them in the service dashboard. They are listed in `render.yaml` with `sync: false`, so a Blueprint sync does not fill them in and preview environments do not receive them.

## Data storage and backups

- `DATA_DIR` (Render: `/var/data`, a 1 GB persistent disk) holds `dt1.db` (SQLite) and `uploads/`.
  Unset, the app uses the repo folder as before (ephemeral on Render).
- First boot on an empty `DATA_DIR`: the database is restored from the Redis snapshot (if `REDIS_URL`
  is set) or copied from the old `./dt1.db`; old `./uploads` files are copied over. Nothing on the disk
  is ever overwritten.
- Writing that snapshot back to Redis is off unless `REDIS_SQLITE_SNAPSHOT=1` (`true`, `yes`, and `on`
  also enable it). The off-site backup is the OneDrive zip from `GET /admin/backup`.
- Login sessions are stored in SQLite (`sessions` table), so deploys/restarts don't sign users out.
- `GET /admin/backup` with header `X-Backup-Token: $BACKUP_TOKEN` (or `Authorization: Bearer ...`)
  returns `dt1-tms-backup-YYYY-MM-DD.zip`: a consistent SQLite snapshot (`dt1.db`, sessions removed),
  `uploads/`, and `manifest.json`. 404 if `BACKUP_TOKEN` (min 32 chars) isn't set, 401 on a bad token.
  The zip is streamed: the snapshot is written to a temp file in `DATA_DIR` (deleted afterwards) and
  each entry is deflated in chunks straight to the response, so memory stays flat. Only one backup runs
  at a time; a second request meanwhile gets `429` with `Retry-After: 120`. Callers must not retry on
  5xx or stack requests (see `run_backup.sh`: at most one retry, after 120 s, on connection failure only).
- Restore: stop the service, put `dt1.db` and `uploads/` from the zip into `DATA_DIR`, start it.

## Passwords

Forgot-password emails a one-hour, single-use link. The password does not change until that link is opened and a new password is saved. The page says the same thing whether or not the email matches an account. If the email cannot be sent, the account is left as it was.

`LOGAN_TMS_PASSWORD` is used only when Logan's account (`david.dt1@mail.grokbot.com`) does not already have a password. It is never printed in the logs.

### Get a locked-out admin back in

Use either method. Both force a new password at the next sign-in, before the rest of the app will open.

**Another admin, in the app**

1. Sign in as an admin who still has access.
2. Open **Users**.
3. On the locked-out account (an admin or a driver), leave the box blank and choose **Set temporary password**, or type one that is at least 6 characters.
4. Copy the password shown once on that page and give it to them outside the app. It is stored only as a hash.
5. They sign in with it and the change-password form is the only page they can use until they save a new password.

**One-time environment variables, when nobody can sign in**

1. Set `RESET_USER_EMAIL` to the account email. `logan.dt1@mail.grokbot.com` is accepted as an alias of `david.dt1@mail.grokbot.com`.
2. Set `RESET_USER_TEMP_PASSWORD` to a long random throwaway value.
3. Restart the service once. The log line is `One-time password reset applied`. The password itself is not logged.
4. Sign in with that throwaway. The app requires a new password immediately.
5. Remove `RESET_USER_EMAIL` and `RESET_USER_TEMP_PASSWORD` from the environment. Leaving the same pair in place does not reset the password again. Setting a different pair would apply that new value once. Do not leave the throwaway in the environment.

## Official customer invoices (item 12)

The Invoices screen generates a customer PDF in Logan's invoice layout (the DT1-4011 template): one invoice per project per Monday–Sunday work week, combining every driver's approved loads for that project.

- Official numbers start at `DT1-2026-4012` and continue in 2026. On January 1 (America/New_York) the counter starts over at `DT1-YYYY-0001`. A number is never reused. Regenerating an invoice keeps the same number. The file name is `DT1-2026-4012 - <Project>.pdf`.
- The PDF shows Bill To from the shipper record, `Project: <project name>` (not the "Customer - Project" display name), line columns Date | Ticket # | Description | Qty | Rate | Fuel Charge | Self Load | Travel Time | Price, footer subtotals, and the Phoenix Capital remit-to box (stored in `invoice_settings`, not hard-coded in several places).
- Fuel surcharge is the amount already computed for each load from the weekly EIA diesel rate Logan enters on Tuesday. The invoice does not take a new diesel price.
- Ticket images are attached behind the invoice page, in the same order as the lines, unless the "Attach ticket images" box is unchecked (it is on by default).
- Driver names, driver pay, and load numbers are never printed on the customer invoice.
- Project invoice settings (editable on the project form) control special billing: a minimum billable quantity, or "flat quantity 1 at the project default rate." King George Pad is seeded with a 24-ton minimum and Uber Freight projects with flat quantity 1. After that, the settings are data-driven.
- Generating an invoice marks that project-week Invoiced and records the amount (and number) on the Invoice Tracker. Undo Invoiced is allowed and keeps the number.
- Existing `invoice_weeks` (customer-week) and `invoice_tracker` rows are kept. On first boot, any customer-week Invoiced/Paid marks are copied onto `project_invoices` rows so status is not lost. Load rows are not changed.
