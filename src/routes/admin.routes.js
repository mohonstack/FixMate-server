import { Router } from "express"
import { adminStats, listUsers, updateUserRole } from "../controllers/admin.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { roleUpdateSchema } from "../validators/schemas.js"

const router = Router()

router.use(requireAuth, requireRole("admin"))

router.get("/stats", adminStats)
router.get("/users", listUsers)
router.patch("/users/role", validate(roleUpdateSchema), updateUserRole)

export default router
