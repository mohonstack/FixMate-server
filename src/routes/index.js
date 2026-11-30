import { Router } from "express"
import services from "./services.routes.js"
import bookings from "./bookings.routes.js"
import payments from "./payments.routes.js"
import admin from "./admin.routes.js"
import upload from "./upload.routes.js"
import profile from "./profile.routes.js"

const router = Router()

router.get("/", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API",
    docs: ["GET /health", "GET /api/services", "GET /api/bookings", "GET /api/payments"],
  })
})

router.use("/services", services)
router.use("/bookings", bookings)
router.use("/payments", payments)
router.use("/admin", admin)
router.use("/upload", upload)
router.use("/profile", profile)

export default router
