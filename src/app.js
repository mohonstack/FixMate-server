import "dotenv/config"
import express from "express"
import cors from "cors"
import routes from "./routes/index.js"
import { stripeWebhookHandler } from "./controllers/payments.controller.js"
import { errorHandler, notFoundHandler, ApiError } from "./middleware/error.js"

export function createApp() {
  const app = express()

  // ---- CORS: only the client origins we trust -------------------------------
  const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)

  app.use(
    cors({
      origin(origin, callback) {
        // No Origin header = server-to-server / curl / Stripe webhook
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true)
        callback(new ApiError(403, `Origin ${origin} is not allowed by CORS`))
      },
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: false,
    }),
  )

  // ---- Stripe webhook: MUST read the raw body for signature verification ----
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "application/json" }),
    stripeWebhookHandler,
  )

  // Large limit: service payloads can carry base64 images before ImgBB upload.
  app.use(express.json({ limit: "10mb" }))

  // ---- Health check (Render uptime probe) ----------------------------------
  app.get("/health", (req, res) => {
    res.json({ success: true, service: "fixmate-server", uptime: process.uptime() })
  })

  // ---- Lightweight access log (skips webhook noise) -------------------------
  app.use((req, res, next) => {
    if (req.path.includes("/webhook")) return next()
    const start = Date.now()
    res.on("finish", () => {
      console.log(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`)
    })
    next()
  })

  app.use("/api", routes)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}
