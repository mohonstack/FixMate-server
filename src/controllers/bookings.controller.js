import { ObjectId } from "mongodb"
import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"

function parseId(id) {
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid booking id.")
  return new ObjectId(id)
}

/**
 * POST /api/bookings (customer only)
 *
 * Rules enforced here:
 *  - technicians and admins never send repair requests
 *  - the service must be approved and available
 *  - nobody can request their own service
 *  - one active (requested/accepted/in-progress) request per service per customer
 */
export async function createBooking(req, res) {
  const { services, bookings } = collections()
  const { serviceId, customerPhone, address, preferredDate, problemDescription } = req.body

  const service = await services.findOne({ _id: new ObjectId(serviceId) })
  if (!service) throw new ApiError(404, "Service not found.")
  if (service.approvalStatus !== "approved" || !service.isAvailable) {
    throw new ApiError(409, "This service is currently unavailable.")
  }
  if (service.technicianEmail === req.user.email) {
    throw new ApiError(403, "You cannot send a repair request for your own service.")
  }

  const activeRequest = await bookings.findOne({
    serviceId,
    customerEmail: req.user.email,
    status: { $in: ["requested", "accepted", "in-progress"] },
  })
  if (activeRequest) {
    throw new ApiError(409, "You already have an active request for this service.")
  }

  const doc = {
    serviceId,
    serviceTitle: service.title,
    serviceImage: service.image,
    category: service.category,
    basePrice: service.basePrice,
    technicianName: service.technicianName,
    technicianEmail: service.technicianEmail,
    customerName: req.user.name,
    customerEmail: req.user.email,
    customerPhone,
    address,
    preferredDate: new Date(preferredDate),
    problemDescription,
    status: "requested",
    finalAmount: null,
    paymentStatus: "unpaid",
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  const result = await bookings.insertOne(doc)
  res.status(201).json({
    success: true,
    message: "Repair request sent. The technician will review it shortly.",
    booking: { ...doc, _id: result.insertedId },
  })
}

/**
 * GET /api/bookings?scope=customer|technician|admin
 * Every query is pinned to the caller's own email unless they are an admin.
 */
export async function listBookings(req, res) {
  const { scope = "customer" } = req.query
  const { bookings } = collections()

  let filter = {}
  if (scope === "technician") {
    if (req.user.role !== "technician" && req.user.role !== "admin") {
      throw new ApiError(403, "Only technicians can view incoming jobs.")
    }
    filter = { technicianEmail: req.user.email }
  } else if (scope === "admin") {
    if (req.user.role !== "admin") throw new ApiError(403, "Admins only.")
    filter = {}
  } else {
    filter = { customerEmail: req.user.email }
  }

  const items = await bookings.find(filter).sort({ createdAt: -1 }).toArray()
  res.json({ success: true, bookings: items })
}

/**
 * GET /api/bookings/:id — customer, assigned technician or admin only.
 */
export async function getBooking(req, res) {
  const { bookings } = collections()
  const booking = await bookings.findOne({ _id: parseId(req.params.id) })
  if (!booking) throw new ApiError(404, "Booking not found.")

  const isCustomer = booking.customerEmail === req.user.email
  const isTechnician = booking.technicianEmail === req.user.email
  const isAdmin = req.user.role === "admin"
  if (!isCustomer && !isTechnician && !isAdmin) throw new ApiError(403, "Not your booking.")

  res.json({ success: true, booking })
}

/**
 * Allowed forward transitions. Only a `requested` job can branch
 * (accepted/rejected/cancelled) — everything else moves one stage forward.
 */
const NEXT_STATUS = {
  requested: ["accepted", "rejected", "cancelled"],
  accepted: ["in-progress"],
  "in-progress": ["completed"],
  completed: [],
  rejected: [],
  cancelled: [],
}

const STATUS_MESSAGES = {
  accepted: "Request accepted.",
  rejected: "Request rejected.",
  cancelled: "Request cancelled.",
  "in-progress": "Job marked as in progress.",
  completed: "Job completed.",
}

/**
 * PATCH /api/bookings/:id/status
 *
 * Who can change what (spec table):
 *  requested -> accepted | rejected   technician who owns the job
 *  requested -> cancelled             the customer who created it
 *  accepted  -> in-progress           technician owner
 *  in-progress -> completed           technician owner + finalAmount > 0
 * Any other transition, wrong owner or change after payment -> rejected.
 */
export async function updateBookingStatus(req, res) {
  const { bookings } = collections()
  const booking = await bookings.findOne({ _id: parseId(req.params.id) })
  if (!booking) throw new ApiError(404, "Booking not found.")

  const { status, finalAmount } = req.body
  const allowed = NEXT_STATUS[booking.status] || []

  if (!allowed.includes(status)) {
    throw new ApiError(
      400,
      `A job that is '${booking.status}' cannot move to '${status}'.`,
    )
  }

  if (booking.paymentStatus === "paid") {
    throw new ApiError(409, "This job has already been paid and can no longer be changed.")
  }

  const isCustomerOwner = booking.customerEmail === req.user.email
  const isTechnicianOwner = booking.technicianEmail === req.user.email

  if (status === "cancelled") {
    if (!isCustomerOwner) {
      throw new ApiError(403, "Only the customer who sent this request can cancel it.")
    }
  } else if (!isTechnicianOwner) {
    throw new ApiError(403, "Only the technician assigned to this job can update its status.")
  }

  const update = { status, updatedAt: new Date() }

  if (status === "completed") {
    if (typeof finalAmount !== "number" || finalAmount <= 0) {
      throw new ApiError(400, "Set a final amount greater than 0 when completing the job.")
    }
    update.finalAmount = finalAmount
  }

  await bookings.updateOne({ _id: booking._id }, { $set: update })

  res.json({
    success: true,
    message: STATUS_MESSAGES[status] || "Status updated.",
    booking: await bookings.findOne({ _id: booking._id }),
  })
}
