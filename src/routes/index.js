import { Router } from "express"
import services from "./services.routes.js"

const router = Router()

router.get("/", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API",
    docs: ["GET /health", "GET /api/services", "GET /api/bookings", "GET /api/payments"],
  })
})

router.use("/services", services)

export default router
