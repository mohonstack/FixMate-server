import { ObjectId } from "mongodb"
import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"

/** Fields a technician may set when creating/editing a service. */
const EDITABLE_FIELDS = [
  "title",
  "category",
  "description",
  "image",
  "basePrice",
  "estimatedDuration",
  "serviceMode",
  "serviceArea",
]

/** Escapes user input before building a RegExp for safe partial search. */
function escapeRegex(value = "") {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * GET /api/services
 * Public catalog: only approved + available services.
 * Query: q, category, mode (serviceMode), sort (newest|price-asc|price-desc|title), page, limit
 */
export async function listServices(req, res) {
  const { q, category, mode, sort, page = "1", limit = "12" } = req.query

  const filter = { approvalStatus: "approved", isAvailable: true }

  if (category && category !== "all") filter.category = category
  if (mode && mode !== "all") filter.serviceMode = mode

  if (q && q.trim()) {
    const rx = new RegExp(escapeRegex(q.trim()), "i")
    filter.$or = [
      { title: rx },
      { description: rx },
      { technicianName: rx },
      { serviceArea: rx },
      { category: rx },
    ]
  }

  const sortMap = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    "price-asc": { basePrice: 1 },
    "price-desc": { basePrice: -1 },
    title: { title: 1 },
  }
  const sortSpec = sortMap[sort] || sortMap.newest

  const pageNum = Math.max(1, parseInt(page, 10) || 1)
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 12))

  const { services } = collections()
  const [items, total] = await Promise.all([
    services
      .find(filter)
      .sort(sortSpec)
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .toArray(),
    services.countDocuments(filter),
  ])

  res.json({
    success: true,
    services: items,
    total,
    page: pageNum,
    pages: Math.ceil(total / limitNum),
  })
}

/** GET /api/services/categories — distinct approved categories for filter chips. */
export async function listCategories(req, res) {
  const { services } = collections()
  const categories = await services
    .distinct("category", { approvalStatus: "approved", isAvailable: true })
  res.json({ success: true, categories: categories.filter(Boolean).sort() })
}

/**
 * GET /api/services/:id
 * Public when approved; the owning technician or an admin can always fetch it
 * (so the edit form still works while pending/rejected).
 */
export async function getService(req, res) {
  const { id } = req.params
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.")

  const { services } = collections()
  const service = await services.findOne({ _id: new ObjectId(id) })
  if (!service) throw new ApiError(404, "Service not found.")

  const isOwner = req.user && service.technicianEmail === req.user.email
  const isAdmin = req.user && req.user.role === "admin"
  const isPublic = service.approvalStatus === "approved" && service.isAvailable

  if (!isPublic && !isOwner && !isAdmin) throw new ApiError(404, "Service not found.")

  res.json({ success: true, service })
}

/**
 * GET /api/services/mine
 * Every service the signed-in technician owns (pending, rejected and approved),
 * so their dashboard can show moderation status.
 */
export async function listMyServices(req, res) {
  const { services } = collections()
  const items = await services
    .find({ technicianEmail: req.user.email })
    .sort({ createdAt: -1 })
    .toArray()
  res.json({ success: true, services: items })
}

/**
 * GET /api/services/all?status=pending|approved|rejected|all (admin only)
 * The moderation queue: every listing regardless of state, plus the counts
 * per status so the admin UI can render tabs without extra round trips.
 */
export async function listAllServices(req, res) {
  const { status = "all" } = req.query
  const { services } = collections()

  const filter = {}
  if (["pending", "approved", "rejected"].includes(status)) {
    filter.approvalStatus = status
  }

  const [items, counts] = await Promise.all([
    services.find(filter).sort({ createdAt: -1 }).toArray(),
    services
      .aggregate([{ $group: { _id: "$approvalStatus", count: { $sum: 1 } } }])
      .toArray(),
  ])

  const byStatus = Object.fromEntries(counts.map((c) => [c._id || "pending", c.count]))
  res.json({
    success: true,
    services: items,
    counts: {
      all: Object.values(byStatus).reduce((a, b) => a + b, 0),
      pending: byStatus.pending || 0,
      approved: byStatus.approved || 0,
      rejected: byStatus.rejected || 0,
    },
  })
}

/**
 * POST /api/services (technician only)
 * New services always start as `pending` until an admin approves them.
 */
export async function createService(req, res) {
  const { services } = collections()

  const doc = {
    ...Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, req.body[f]])),
    technicianName: req.user.name,
    technicianEmail: req.user.email,
    approvalStatus: "pending",
    isAvailable: true,
    createdAt: new Date(),
  }

  const result = await services.insertOne(doc)
  res.status(201).json({
    success: true,
    message: "Service submitted. It will be visible once an admin approves it.",
    service: { ...doc, _id: result.insertedId },
  })
}

/**
 * PUT /api/services/:id (owner technician only)
 * Editing a service resets approvalStatus to `pending` (spec step 3).
 */
export async function updateService(req, res) {
  const { id } = req.params
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.")

  const { services } = collections()
  const existing = await services.findOne({ _id: new ObjectId(id) })
  if (!existing) throw new ApiError(404, "Service not found.")
  if (existing.technicianEmail !== req.user.email) {
    throw new ApiError(403, "You can only edit your own services.")
  }

  const patch = Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, req.body[f]]))

  await services.updateOne(
    { _id: existing._id },
    { $set: { ...patch, approvalStatus: "pending" } },
  )

  res.json({
    success: true,
    message: "Service updated. It is pending admin approval again.",
    service: await services.findOne({ _id: existing._id }),
  })
}

/** PATCH /api/services/:id/availability — on/off switch, does NOT reset approval. */
export async function setAvailability(req, res) {
  const { id } = req.params
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.")

  const { services } = collections()
  const existing = await services.findOne({ _id: new ObjectId(id) })
  if (!existing) throw new ApiError(404, "Service not found.")
  if (existing.technicianEmail !== req.user.email) {
    throw new ApiError(403, "You can only manage your own services.")
  }

  await services.updateOne({ _id: existing._id }, { $set: { isAvailable: req.body.isAvailable } })
  res.json({ success: true, isAvailable: req.body.isAvailable })
}

/** DELETE /api/services/:id — owning technician (or an admin) removes it. */
export async function deleteService(req, res) {
  const { id } = req.params
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.")

  const { services, bookings } = collections()
  const existing = await services.findOne({ _id: new ObjectId(id) })
  if (!existing) throw new ApiError(404, "Service not found.")
  if (existing.technicianEmail !== req.user.email && req.user.role !== "admin") {
    throw new ApiError(403, "You can only delete your own services.")
  }

  await services.deleteOne({ _id: existing._id })
  // Bookings keep their own copy of serviceTitle/serviceImage, so they stay intact.
  res.json({ success: true, message: "Service deleted." })
}

/**
 * PATCH /api/services/:id/moderation (admin only)
 * approvalStatus: approved | rejected — only approved services are public.
 */
export async function moderateService(req, res) {
  const { id } = req.params
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.")

  const { services } = collections()
  const existing = await services.findOne({ _id: new ObjectId(id) })
  if (!existing) throw new ApiError(404, "Service not found.")

  await services.updateOne(
    { _id: existing._id },
    { $set: { approvalStatus: req.body.status } },
  )

  res.json({
    success: true,
    message: `Service ${req.body.status}.`,
    approvalStatus: req.body.status,
  })
}
