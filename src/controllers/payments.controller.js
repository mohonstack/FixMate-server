import { ObjectId } from "mongodb"
import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"
import { getStripe, clientUrl } from "../lib/stripe.js"

/**
 * POST /api/payments/checkout (owning customer only)
 * Creates a Stripe Checkout Session for a completed, unpaid job.
 * The payment record itself is written later by the webhook (commit: webhook).
 */
export async function createCheckoutSession(req, res) {
  const { bookings } = collections()
  const { bookingId } = req.body

  if (!ObjectId.isValid(bookingId)) throw new ApiError(400, "Invalid booking id.")
  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) })
  if (!booking) throw new ApiError(404, "Booking not found.")
  if (booking.customerEmail !== req.user.email) {
    throw new ApiError(403, "You can only pay for your own booking.")
  }
  if (booking.status !== "completed") {
    throw new ApiError(409, "Payment is only available after the job is completed.")
  }
  if (booking.paymentStatus === "paid") {
    throw new ApiError(409, "This job has already been paid.")
  }

  const amount = booking.finalAmount ?? booking.basePrice
  if (!(amount > 0)) throw new ApiError(400, "This job has no payable amount yet.")

  const stripe = getStripe()
  const origin = clientUrl()

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: Math.round(amount * 100),
          product_data: {
            name: booking.serviceTitle,
            description: `FixMate repair job — ${booking.technicianName}`,
          },
        },
        quantity: 1,
      },
    ],
    metadata: { bookingId: String(booking._id) },
    client_reference_id: String(booking._id),
    customer_email: booking.customerEmail,
    success_url: `${origin}/dashboard/bookings/${booking._id}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/dashboard/bookings/${booking._id}?payment=cancelled`,
  })

  res.json({ success: true, url: session.url, sessionId: session.id, amount })
}

/**
 * Writes the payment record and flips the booking to paid.
 * Idempotent: the unique index on stripeSessionId + the paid check mean the
 * webhook and the client-side verify call can both run without duplicates.
 */
export async function recordPayment(session) {
  const bookingId = session.metadata?.bookingId || session.client_reference_id
  if (!bookingId || !ObjectId.isValid(bookingId)) return { skipped: "no bookingId on session" }
  if (session.payment_status !== "paid") return { skipped: `session is ${session.payment_status}` }

  const { payments, bookings } = collections()

  const already = await payments.findOne({ stripeSessionId: session.id })
  if (already) return { skipped: "session already recorded", paymentId: already._id }

  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) })
  if (!booking) return { skipped: "booking not found" }
  if (booking.paymentStatus === "paid") return { skipped: "booking already paid" }

  const payment = {
    bookingId: String(booking._id),
    serviceTitle: booking.serviceTitle,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    technicianName: booking.technicianName,
    technicianEmail: booking.technicianEmail,
    amount: (session.amount_total ?? 0) / 100,
    currency: session.currency || "usd",
    transactionId:
      typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id,
    stripeSessionId: session.id,
    paymentStatus: "paid",
    paidAt: new Date(),
  }

  try {
    await payments.insertOne(payment)
  } catch (err) {
    if (err.code === 11000) return { skipped: "duplicate session id" } // race with webhook
    throw err
  }

  await bookings.updateOne(
    { _id: booking._id },
    { $set: { paymentStatus: "paid", updatedAt: new Date() } },
  )

  return { paymentId: payment._id, bookingId: booking._id }
}

/**
 * POST /api/payments/webhook — Stripe calls this on the deployed server URL.
 * Uses the RAW request body (registered before express.json) for signature check.
 */
export async function stripeWebhookHandler(req, res) {
  const stripe = getStripe()
  const secret = process.env.STRIPE_WEBHOOK_SECRET

  let event
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], secret)
  } catch (err) {
    return res.status(400).json({ success: false, message: `Webhook signature failed: ${err.message}` })
  }

  if (event.type === "checkout.session.completed") {
    try {
      const result = await recordPayment(event.data.object)
      console.log("webhook checkout.session.completed:", JSON.stringify(result))
    } catch (err) {
      console.error("webhook handler error:", err)
      return res.status(500).json({ success: false, message: "Failed to record payment." })
    }
  }

  res.json({ received: true })
}

/**
 * POST /api/payments/verify (customer)
 * Fallback right after the Stripe redirect: retrieves the session from Stripe
 * and records the payment if the webhook has not landed yet.
 */
export async function verifyPayment(req, res) {
  const stripe = getStripe()
  const { sessionId } = req.body

  let session
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId)
  } catch {
    throw new ApiError(404, "Stripe session not found.")
  }

  if (session.payment_status !== "paid") {
    return res.json({ success: true, paid: false, message: "Payment not completed yet." })
  }

  const result = await recordPayment(session)

  const { bookings } = collections()
  const bookingId = session.metadata?.bookingId || session.client_reference_id
  const booking = bookingId && ObjectId.isValid(bookingId)
    ? await bookings.findOne({ _id: new ObjectId(bookingId) })
    : null
  if (!booking || booking.customerEmail !== req.user.email) {
    throw new ApiError(403, "This payment does not belong to you.")
  }

  res.json({
    success: true,
    paid: booking.paymentStatus === "paid",
    message: booking.paymentStatus === "paid" ? "Payment recorded." : (result.skipped || "Pending"),
    bookingId: String(booking._id),
  })
}

/**
 * GET /api/payments?scope=customer|technician|admin
 * Customer sees their receipts, technician their earnings, admin everything.
 */
export async function listPayments(req, res) {
  const { scope = "customer" } = req.query
  const { payments } = collections()

  let filter = {}
  if (scope === "admin") {
    if (req.user.role !== "admin") throw new ApiError(403, "Admins only.")
    filter = {}
  } else if (scope === "technician") {
    if (req.user.role !== "technician" && req.user.role !== "admin") {
      throw new ApiError(403, "Only technicians can view earnings.")
    }
    filter = { technicianEmail: req.user.email }
  } else {
    filter = { customerEmail: req.user.email }
  }

  const items = await payments.find(filter).sort({ paidAt: -1 }).toArray()
  const total = items.reduce((sum, p) => sum + (p.amount || 0), 0)

  res.json({
    success: true,
    payments: items,
    count: items.length,
    revenue: Math.round(total * 100) / 100,
  })
}
