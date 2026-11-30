import { Router } from "express"
import { createCheckoutSession } from "../controllers/payments.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { checkoutSchema } from "../validators/schemas.js"

const router = Router()

router.post("/checkout", requireAuth, requireRole("customer"), validate(checkoutSchema), createCheckoutSession)

export default router
