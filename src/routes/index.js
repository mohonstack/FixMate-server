import { Router } from "express"

const router = Router()

router.get("/", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API",
    docs: ["GET /health", "GET /api/services", "GET /api/bookings", "GET /api/payments"],
  })
})

export default router
