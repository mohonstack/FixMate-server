import { Router } from "express"
import { getProfile, updateProfile } from "../controllers/profile.controller.js"
import { requireAuth } from "../middleware/auth.js"
import { validate } from "../middleware/validate.js"
import { profileSchema } from "../validators/schemas.js"

const router = Router()

router.get("/", requireAuth, getProfile)
router.patch("/", requireAuth, validate(profileSchema), updateProfile)

export default router
