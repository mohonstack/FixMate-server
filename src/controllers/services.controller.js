import { ObjectId } from "mongodb"
import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"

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
