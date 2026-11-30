import { Router } from "express"
import {
  createCheckoutSession,
  verifyPayment,
  listPayments,
} from "../controllers/payments.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { checkoutSchema, verifySchema } from "../validators/schemas.js"

const router = Router()

router.get("/", requireAuth, listPayments)
router.post(
  "/checkout",
  requireAuth,
  requireRole("customer"),
  validate(checkoutSchema),
  createCheckoutSession,
)
router.post(
  "/verify",
  requireAuth,
  requireRole("customer"),
  validate(verifySchema),
  verifyPayment,
)

export default router
