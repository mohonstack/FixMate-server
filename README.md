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

```bash
npm install
cp .env.example .env   # fill in every value
npm run dev            # http://localhost:5000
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

1. Deploy the server (Render).
2. Stripe Dashboard → Developers → Webhooks → Add endpoint
   `https://<your-render-domain>/api/payments/webhook` (test mode).
3. Copy the signing secret into `STRIPE_WEBHOOK_SECRET` and restart the service.

## Deploy (Render)

`render.yaml` is included — create a Blueprint from the repo, fill the `sync: false`
env vars (or set them in the dashboard), and set `CLIENT_URL` to the Vercel domain.
