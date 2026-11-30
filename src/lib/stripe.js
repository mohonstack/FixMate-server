import Stripe from "stripe"
import { ApiError } from "../middleware/error.js"

let stripeClient = null

/** Lazily creates the Stripe client so the server boots even without keys. */
export function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key || key.includes("REPLACE_ME")) {
    throw new ApiError(500, "Stripe is not configured on the server.")
  }
  if (!stripeClient) stripeClient = new Stripe(key)
  return stripeClient
}

/** First allowed origin (client app) used for Stripe redirect URLs. */
export function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").split(",")[0].trim()
}
