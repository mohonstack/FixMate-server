import { Router } from "express"
import {
  listServices,
  listCategories,
  listAllServices,
  listMyServices,
  getService,
  createService,
  updateService,
  setAvailability,
  moderateService,
  deleteService,
} from "../controllers/services.controller.js"
import { requireAuth, requireRole, optionalAuth } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import {
  serviceInputSchema,
  moderationSchema,
  availabilitySchema,
} from "../validators/schemas.js"

const router = Router()

// ---- Public catalog (static paths before /:id) ----------------------------
router.get("/", listServices)
router.get("/categories", listCategories)

// ---- Admin moderation queue (static path before /:id) ---------------------
router.get("/all", requireAuth, requireRole("admin"), listAllServices)

// ---- Technician ------------------------------------------------------------
router.get(
  "/mine",
  requireAuth,
  requireRole("technician", "admin"),
  listMyServices,
)
router.post(
  "/",
  requireAuth,
  requireRole("technician"),
  validate(serviceInputSchema),
  createService,
)
router.put(
  "/:id",
  requireAuth,
  requireRole("technician", "admin"),
  validate(serviceInputSchema),
  updateService,
)
router.patch(
  "/:id/availability",
  requireAuth,
  requireRole("technician"),
  validate(availabilitySchema),
  setAvailability,
)
router.delete("/:id", requireAuth, requireRole("technician", "admin"), deleteService)

// ---- Admin moderation ------------------------------------------------------
router.patch(
  "/:id/moderation",
  requireAuth,
  requireRole("admin"),
  validate(moderationSchema),
  moderateService,
)

// ---- Single service (last: matches /:id) -----------------------------------
router.get("/:id", optionalAuth, getService)

export default router
