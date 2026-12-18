# AIC – Armoured Induction Cell dashboard

Node.js (Express) + PostgreSQL backend that also serves the dashboard (`public/index.html`).

## Rules

- QR payload: `{"ICV_NUMBER":"46123","DRIVER":"...","ICV_COMMANDER":"...","CG":"456","CT_PLATOON":"489"}`
- `ICV_NUMBER` is the primary key. A tank is at **one** checkpoint at a time.
- IN scan → that checkpoint's count goes up. OUT scan → it goes down.
- Duplicate IN at the same checkpoint → rejected (409).
- IN at checkpoint B while still IN at A → A is auto-OUT'ed (marked `auto` in the audit log), then IN at B.
- OUT at a checkpoint the tank is not at / never scanned → rejected (409).
- Every accepted scan is stored in `scan_events` (audit trail).

## Environment variables

| Name | Required | Purpose |
|------|----------|---------|
| `DATABASE_URL` | yes | Postgres connection string (Railway reference variable) |
| `ACCESS_CODE` | recommended | Shared code the dashboard asks for once per device. If unset the API is open. |
| `APP_TIMEZONE` | no | Time zone for displayed times (default `Asia/Kolkata`) |
| `PORT` | no | Set by Railway |

## API

All `/api/*` routes except `/api/health` need header `x-access-code` when `ACCESS_CODE` is set.

- `GET  /api/health`
- `GET  /api/state[?since=<version>]` – vehicles, per-checkpoint counts, version
- `POST /api/scan` – `{ "payload": {…QR JSON…}, "checkpoint": "avwa", "direction": "IN" | "OUT" }`
- `GET  /api/events[?icv=…&limit=…]` – audit log, newest first
- `POST /api/admin/reset` – `{"confirm":"RESET"}` wipes all vehicles and history (needs `ACCESS_CODE`)

Checkpoint ids: `sp, rv, lat1, avwa, lat2, vsl, bcp, casualty`.

## Run locally

```
npm install
DATABASE_URL=postgres://user:pass@localhost:5432/aic ACCESS_CODE=secret npm start
```
