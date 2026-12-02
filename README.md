# FixMate Server

Express + MongoDB API for **FixMate** — an on-demand device & home appliance repair service booking platform.

The client app lives in a separate repository ([FixMate](https://github.com/mohonstack/FixMate)) and talks to this server with a short-lived JWT.

## Stack

- **Express 5** (ESM) — REST API
- **MongoDB** — same cluster the client's BetterAuth uses (`user`, `session`, `account`, `verification` + our `services`, `bookings`, `payments`)
- **jsonwebtoken** — Bearer tokens minted by the client from a BetterAuth session
- **Stripe** — Checkout sessions, webhook, revenue records
- **zod** — request validation
- **ImgBB** — server-side image uploads for service banners

## Getting started

The entire API lives in a single file — **`index.js`** — laid out top to bottom:
errors → DB → auth → validation → Stripe helpers → zod schemas → controllers →
route wiring (order-sensitive) → boot.

```bash
npm install
cp .env.example .env   # fill in every value
npm run dev            # http://localhost:5000 (auto-reload)
```

| Script | Purpose |
| --- | --- |
| `npm run dev` | start with auto-reload |
| `npm start` | production start |

## Environment (`.env`)

| Key | Description |
| --- | --- |
| `MONGODB_URI` | Same cluster as the client BetterAuth |
| `MONGODB_DB_NAME` | `fixmate` |
| `JWT_SECRET` | Must match the secret the client uses in `app/api/token` |
| `CLIENT_URL` | Comma separated allowed origins (CORS + Stripe redirect) |
| `STRIPE_SECRET_KEY` | Stripe test/secret key |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the webhook endpoint |
| `IMG_BB_API_KEY` | ImgBB API key for `/api/upload` |
| `PORT` | Defaults to 5000 |

## API

| Method | Route | Who | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | public | health probe |
| GET | `/api/services` | public | approved services + search/filter/sort/pagination |
| GET | `/api/services/categories` | public | distinct approved categories |
| GET | `/api/services/mine` | technician | own services incl. pending/rejected |
| GET | `/api/services/:id` | public\* | service detail (\*owner/admin can fetch any) |
| POST | `/api/services` | technician | create (starts `pending`) |
| PUT | `/api/services/:id` | owner | edit → resets to `pending` |
| PATCH | `/api/services/:id/availability` | owner | availability toggle |
| PATCH | `/api/services/:id/moderation` | admin | approve / reject |
| DELETE | `/api/services/:id` | owner/admin | delete |
| POST | `/api/bookings` | customer | send repair request |
| GET | `/api/bookings?scope=` | auth | `customer` \| `technician` \| `admin` views |
| GET | `/api/bookings/:id` | involved | booking detail |
| PATCH | `/api/bookings/:id/status` | owner | status pipeline (validated transitions) |
| POST | `/api/payments/checkout` | customer | Stripe Checkout session for a completed job |
| POST | `/api/payments/webhook` | Stripe | signature-verified payment recording |
| POST | `/api/payments/verify` | customer | post-redirect fallback verification |
| GET | `/api/payments?scope=` | auth | payment history / earnings / all + revenue |
| GET | `/api/admin/stats` | admin | dashboard counters |
| GET | `/api/admin/users` | admin | all accounts |
| PATCH | `/api/admin/users/role` | admin | change a user's role |
| POST | `/api/upload` | technician | ImgBB upload, returns image URL |

## Job status pipeline

```
requested ──▶ accepted ──▶ in-progress ──▶ completed ──▶ paid (paymentStatus)
   │              │
   ├─▶ rejected    └── (only these transitions are accepted)
   └─▶ cancelled
```

Any other transition returns `400`; wrong owner returns `403`; paid jobs are frozen.

## Stripe webhook (test mode)

**Already created for this project** (Stripe Dashboard → Developers → Webhooks, test mode):

| Field | Value |
| --- | --- |
| Endpoint ID | `we_1UhjHoRrZO3IBIlCZTxvqCCp` |
| URL | `https://fixmate-server.onrender.com/api/payments/webhook` |
| Events | `checkout.session.completed`, `checkout.session.expired` |
| Status | enabled |
| Signing secret | copy from the Stripe dashboard (starts `whsec_`) → `STRIPE_WEBHOOK_SECRET` |

To recreate it elsewhere: `POST /v1/webhook_endpoints` with the same URL/events, or
add it in the dashboard, then store the returned `secret` as `STRIPE_WEBHOOK_SECRET`.

## Deploy (Render)

The service `fixmate-server` (https://fixmate-server.onrender.com) must run this repo
(`github.com/mohonstack/FixMate-server`, branch `main`). `render.yaml` lists every
required variable — fill the `sync: false` ones in the dashboard:

| Env var | Value |
| --- | --- |
| `MONGODB_URI` | same cluster/connection string as the client's `.env` |
| `MONGODB_DB_NAME` | `fixmate` |
| `JWT_SECRET` | **must be the exact same secret** the client uses in `app/api/token` (see client `.env` / Vercel `JWT_SECRET`) — do NOT use `generateValue: true` |
| `CLIENT_URL` | `https://fix-mate-two-rho.vercel.app,http://localhost:3000` (CORS allow-list; Stripe redirects echo the requesting frontend) |
| `STRIPE_SECRET_KEY` | `sk_test_…` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` from the webhook table above |
| `IMG_BB_API_KEY` | ImgBB key used by `POST /api/upload` |

After any env change: **Manual Deploy → Deploy latest commit**, then verify:

```bash
curl https://fixmate-server.onrender.com/health          # 200
curl https://fixmate-server.onrender.com/api/profile      # 401 (not 404 = new code)
```

## Payment E2E test

The 18-check payment E2E lives in the **client repo**
(`FixMate/scripts/e2e-payments.mjs`) because it starts with a BetterAuth
sign-in on `:3000`. With both dev servers running (Next `:3000`, Express `:5000`):

```bash
cd ../FixMate && npm run test:e2e
```

Runs 18 checks end-to-end with a real Stripe **test-mode** checkout session:
JWT handoff → checkout guards → signed webhook (bad signature rejected,
replays idempotent) → booking flips to paid → double payment refused →
paid job frozen → earnings and admin revenue updated. Afterwards reset the
demo data: `npm run seed:demo -- --fresh`.
