import { collections } from "../config/db.js"
import { ApiError } from "../middleware/error.js"

const PUBLIC_FIELDS = { email: 1, name: 1, image: 1, role: 1, phone: 1, area: 1, bio: 1, createdAt: 1 }

/**
 * GET /api/profile — the signed-in user's own record (phone/area/bio are not
 * always carried by the session cookie, so the dashboard reads them here).
 */
export async function getProfile(req, res) {
  const { users } = collections()
  const user = await users.findOne({ email: req.user.email }, { projection: PUBLIC_FIELDS })
  if (!user) throw new ApiError(404, "Account not found.")

  res.json({
    success: true,
    user: { ...user, role: user.role || "customer" },
  })
}

/** Fields a user may edit on their own profile. `role` is never accepted here. */
const EDITABLE = ["name", "phone", "area", "bio", "image"]

/**
 * PATCH /api/profile — profile editing for every role.
 * Roles only change through the admin endpoint, never from here.
 */
export async function updateProfile(req, res) {
  const { users } = collections()

  const patch = Object.fromEntries(
    Object.entries(req.body).filter(([key]) => EDITABLE.includes(key)),
  )
  if (Object.keys(patch).length === 0) {
    throw new ApiError(400, "No valid profile fields to update.")
  }

  const existing = await users.findOne({ email: req.user.email })
  if (!existing) throw new ApiError(404, "Account not found.")

  await users.updateOne(
    { email: req.user.email },
    { $set: { ...patch, updatedAt: new Date() } },
  )

  const user = await users.findOne({ email: req.user.email }, { projection: PUBLIC_FIELDS })
  res.json({ success: true, message: "Profile updated.", user })
}
