import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"

/**
 * GET /api/admin/stats — dashboard numbers for the admin overview.
 */
export async function adminStats(req, res) {
  const { users, services, bookings, payments } = collections()

  const [roleCounts, serviceStatus, bookingStatus, revenue, paidCount, activeJobs] =
    await Promise.all([
      users.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray(),
      services
        .aggregate([{ $group: { _id: "$approvalStatus", count: { $sum: 1 } } }])
        .toArray(),
      bookings.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      payments
        .aggregate([{ $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }])
        .toArray(),
      bookings.countDocuments({ paymentStatus: "paid" }),
      bookings.countDocuments({ status: { $in: ["requested", "accepted", "in-progress"] } }),
    ])

  const byRole = Object.fromEntries(roleCounts.map((r) => [r._id || "customer", r.count]))
  const byService = Object.fromEntries(serviceStatus.map((s) => [s._id, s.count]))
  const byBooking = Object.fromEntries(bookingStatus.map((b) => [b._id, b.count]))

  res.json({
    success: true,
    stats: {
      users: {
        total: Object.values(byRole).reduce((a, b) => a + b, 0),
        customers: byRole.customer || 0,
        technicians: byRole.technician || 0,
        admins: byRole.admin || 0,
      },
      services: {
        total: Object.values(byService).reduce((a, b) => a + b, 0),
        pending: byService.pending || 0,
        approved: byService.approved || 0,
        rejected: byService.rejected || 0,
      },
      bookings: {
        total: Object.values(byBooking).reduce((a, b) => a + b, 0),
        active: activeJobs,
        byStatus: byBooking,
        paid: paidCount,
      },
      revenue: {
        total: Math.round((revenue[0]?.total || 0) * 100) / 100,
        transactions: revenue[0]?.count || 0,
      },
    },
  })
}

/**
 * GET /api/admin/users — every account with its role.
 */
export async function listUsers(req, res) {
  const { users } = collections()
  const items = await users
    .find({}, { projection: { email: 1, name: 1, image: 1, role: 1, phone: 1, area: 1, createdAt: 1 } })
    .sort({ createdAt: -1 })
    .toArray()
  res.json({ success: true, users: items })
}

/**
 * PATCH /api/admin/users/role — change a user's role.
 * Guards: you cannot change your own role, and the last admin cannot be demoted.
 */
export async function updateUserRole(req, res) {
  const { email, role } = req.body
  const { users } = collections()

  if (email === req.user.email) {
    throw new ApiError(400, "You cannot change your own role.")
  }

  const target = await users.findOne({ email })
  if (!target) throw new ApiError(404, "User not found.")
  if ((target.role || "customer") === role) {
    return res.json({ success: true, message: `Role is already '${role}'.` })
  }

  if ((target.role === "admin" && role !== "admin") || target.role === "admin") {
    const admins = await users.countDocuments({ role: "admin" })
    if (admins <= 1 && target.role === "admin") {
      throw new ApiError(400, "There must always be at least one admin.")
    }
  }

  await users.updateOne({ _id: target._id }, { $set: { role, updatedAt: new Date() } })

  res.json({ success: true, message: `${email} is now '${role}'.` })
}
