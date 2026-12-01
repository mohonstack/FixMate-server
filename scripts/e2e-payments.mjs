/**
 * Full payment-pipeline E2E (18 checks) against LOCAL dev servers:
 *   - Next dev on :3000 (auth + /api/token handoff)
 *   - Express on :5000 (API)
 *   - a real Stripe TEST checkout session (sk_test from .env)
 *
 * Run: npm run test:e2e   (with both dev servers up)
 *
 * Proves: JWT handoff, checkout guards, real session creation, raw-body
 * signature verification (bad sig → 400), payment record + booking flip,
 * webhook idempotency, double-payment refusal, paid-job freeze, and that
 * technician earnings / admin revenue both reflect the payment.
 *
 * Note: marks the demo laptop booking as paid — reset afterwards with
 * `npm run seed:demo -- --fresh` from the client repo.
 */
import { readFileSync } from "node:fs"
import crypto from "node:crypto"

const NEXT = "http://localhost:3000"
const API = "http://localhost:5000"
const env = readFileSync("./.env", "utf8")
const get = (k) => env.match(new RegExp(`^${k}=(.*)$`, "m"))[1].trim()
const WH_SECRET = get("STRIPE_WEBHOOK_SECRET")

let failures = 0
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`)
  if (!ok) failures++
}

// 1. customer sign-in → session cookie → JWT
const signIn = await fetch(`${NEXT}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: NEXT },
  body: JSON.stringify({ email: "customer@fixmate.dev", password: "FixMate#Cust2026" }),
})
check("customer sign-in", signIn.status === 200, `status ${signIn.status}`)
const cookie = (signIn.headers.get("set-cookie") || "").match(/better-auth.session_token=[^;]+/)?.[0]
check("session cookie captured", Boolean(cookie))

const tokRes = await fetch(`${NEXT}/api/token`, { method: "POST", headers: { Cookie: cookie } })
const { token: jwt } = await tokRes.json()
check("/api/token → JWT", tokRes.status === 200 && Boolean(jwt))
const H = { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` }

// 2. find the completed + unpaid demo booking
const bkRes = await fetch(`${API}/api/bookings?scope=customer`, { headers: H })
const { bookings } = await bkRes.json()
const job = bookings.find((b) => b.status === "completed" && b.paymentStatus !== "paid")
check("completed-unpaid booking exists", Boolean(job), job?.serviceTitle)

// 3. guard rails BEFORE payment
const malformed = await fetch(`${API}/api/payments/checkout`, {
  method: "POST", headers: H, body: JSON.stringify({ bookingId: "not-an-objectid" }),
})
check("checkout rejects malformed bookingId", malformed.status === 400, `status ${malformed.status}`)
const missing = await fetch(`${API}/api/payments/checkout`, {
  method: "POST", headers: H, body: JSON.stringify({ bookingId: "000000000000000000000000" }),
})
check("checkout rejects unknown booking", missing.status === 404, `status ${missing.status}`)

// 4. create a REAL Stripe Checkout session (test mode)
const coRes = await fetch(`${API}/api/payments/checkout`, {
  method: "POST", headers: H, body: JSON.stringify({ bookingId: job._id }),
})
const co = await coRes.json()
check("checkout session created", coRes.status === 200 && Boolean(co.sessionId),
  `${co.sessionId} amount=${co.amount}`)
check("checkout url is Stripe", Boolean(co.url?.startsWith("https://checkout.stripe.com")))

// 5. verify endpoint against real Stripe API (session unpaid → paid:false)
const vRes = await fetch(`${API}/api/payments/verify`, {
  method: "POST", headers: H, body: JSON.stringify({ sessionId: co.sessionId }),
})
const v = await vRes.json()
check("verify reports unpaid session", vRes.status === 200 && v.paid === false, v.message)

// 6. webhook with a BAD signature must be rejected
const fakeSession = {
  id: co.sessionId, payment_status: "paid", amount_total: Math.round(co.amount * 100),
  currency: "usd", payment_intent: "pi_e2e_test", metadata: { bookingId: job._id },
}
const event = {
  id: `evt_e2e_${Date.now()}`, object: "event", api_version: "2024-06-20",
  created: Math.floor(Date.now() / 1000), type: "checkout.session.completed",
  data: { object: fakeSession }, livemode: false, pending_webhooks: 1,
  request: { id: null, idempotency_key: null },
}
const payload = JSON.stringify(event)
const badSig = await fetch(`${API}/api/payments/webhook`, {
  method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
  body: payload,
})
check("webhook rejects bad signature", badSig.status === 400, `status ${badSig.status}`)

// 7. correctly signed webhook
const t = Math.floor(Date.now() / 1000)
const sig = crypto.createHmac("sha256", WH_SECRET).update(`${t}.${payload}`).digest("hex")
const whRes = await fetch(`${API}/api/payments/webhook`, {
  method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": `t=${t},v1=${sig}` },
  body: payload,
})
const wh = await whRes.json()
check("signed webhook accepted", whRes.status === 200 && wh.received === true, JSON.stringify(wh))

// 8. booking flipped to paid + payment recorded
const after = await (await fetch(`${API}/api/bookings?scope=customer`, { headers: H })).json()
const paidJob = after.bookings.find((b) => b._id === job._id)
check("booking now paid", paidJob?.paymentStatus === "paid", paidJob?.paymentStatus)
const custPays = await (await fetch(`${API}/api/payments?scope=customer`, { headers: H })).json()
check("customer receipt exists", custPays.count === 1 && custPays.payments[0]?.amount === co.amount,
  `count=${custPays.count} amount=${custPays.payments[0]?.amount}`)

// 9. idempotency: replay the same webhook
const wh2 = await fetch(`${API}/api/payments/webhook`, {
  method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": `t=${t},v1=${sig}` },
  body: payload,
})
const after2 = await (await fetch(`${API}/api/payments?scope=customer`, { headers: H })).json()
check("webhook replay is idempotent", wh2.status === 200 && after2.count === 1, `count=${after2.count}`)

// 10. double payment blocked
const co2 = await fetch(`${API}/api/payments/checkout`, {
  method: "POST", headers: H, body: JSON.stringify({ bookingId: job._id }),
})
check("second checkout refused", co2.status === 409, `status ${co2.status}`)

// 11. paid job is frozen: customer cancel must fail
const freeze = await fetch(`${API}/api/bookings/${job._id}/status`, {
  method: "PATCH", headers: H, body: JSON.stringify({ status: "cancelled" }),
})
check("paid job frozen (cancel refused)", freeze.status >= 400, `status ${freeze.status}`)

// 12. technician earnings + admin revenue reflect the payment
const signInT = await fetch(`${NEXT}/api/auth/sign-in/email`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: NEXT },
  body: JSON.stringify({ email: "technician@fixmate.dev", password: "FixMate#Tech2026" }),
})
const cookieT = (signInT.headers.get("set-cookie") || "").match(/better-auth.session_token=[^;]+/)?.[0]
const jwtT = (await (await fetch(`${NEXT}/api/token`, { method: "POST", headers: { Cookie: cookieT } })).json()).token
const earn = await (await fetch(`${API}/api/payments?scope=technician`, {
  headers: { Authorization: `Bearer ${jwtT}` },
})).json()
check("technician earnings include payment", earn.count === 1 && earn.revenue === co.amount,
  `count=${earn.count} revenue=${earn.revenue}`)

const signInA = await fetch(`${NEXT}/api/auth/sign-in/email`, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: NEXT },
  body: JSON.stringify({ email: "admin@fixmate.dev", password: "FixMate#Admin2026" }),
})
const cookieA = (signInA.headers.get("set-cookie") || "").match(/better-auth.session_token=[^;]+/)?.[0]
const jwtA = (await (await fetch(`${NEXT}/api/token`, { method: "POST", headers: { Cookie: cookieA } })).json()).token
const stats = await (await fetch(`${API}/api/admin/stats`, { headers: { Authorization: `Bearer ${jwtA}` } })).json()
check("admin stats revenue updated", stats.stats?.revenue?.total === co.amount && stats.stats?.revenue?.transactions === 1,
  JSON.stringify(stats.stats?.revenue))

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED"}`)
process.exit(failures === 0 ? 0 : 1)
