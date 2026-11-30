import { Router } from "express"
import { uploadImage } from "../controllers/upload.controller.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { uploadSchema } from "../validators/schemas.js"

const router = Router()

router.post("/", requireAuth, requireRole("technician"), validate(uploadSchema), uploadImage)

export default router
