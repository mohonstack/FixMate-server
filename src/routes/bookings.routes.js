import { Router } from "express"
import {
  createBooking,
  listBookings,
  getBooking,
} from "../controllers/bookings.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { bookingCreateSchema } from "../validators/schemas.js"

const router = Router()

router.post("/", requireAuth, requireRole("customer"), validate(bookingCreateSchema), createBooking)
router.get("/", requireAuth, listBookings)
router.get("/:id", requireAuth, getBooking)

export default router
