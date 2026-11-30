import { Router } from "express"
import {
  createBooking,
  listBookings,
  getBooking,
  updateBookingStatus,
} from "../controllers/bookings.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { bookingCreateSchema, bookingStatusSchema } from "../validators/schemas.js"

const router = Router()

router.post("/", requireAuth, requireRole("customer"), validate(bookingCreateSchema), createBooking)
router.get("/", requireAuth, listBookings)
router.patch("/:id/status", requireAuth, validate(bookingStatusSchema), updateBookingStatus)
router.get("/:id", requireAuth, getBooking)

export default router
