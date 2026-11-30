import jwt from "jsonwebtoken"
import { ApiError } from "./error.js"
import { collections } from "../config/db.js"

/**
 * Verifies the Bearer JWT minted by the client's /api/token route
 * (BetterAuth session -> short lived JWT signed with JWT_SECRET).
 *
 * The role is always re-read from the database so an admin role change
 * takes effect immediately instead of waiting for the token to expire.
 */
export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || ""
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null
    if (!token) throw new ApiError(401, "You must be signed in.")

    let payload
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET)
    } catch (err) {
      throw new ApiError(401, err.name === "TokenExpiredError" ? "Session expired. Please sign in again." : "Invalid session.")
    }

    const { users } = collections()
    const user = await users.findOne({ email: payload.email })

    req.user = {
      email: payload.email,
      name: user?.name || payload.name || "",
      image: user?.image || "",
      role: user?.role || payload.role || "customer",
      phone: user?.phone || "",
      area: user?.area || "",
      bio: user?.bio || "",
    }

    next()
  } catch (err) {
    next(err)
  }
}

/** Guards a route to specific roles, e.g. requireRole("technician", "admin"). */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new ApiError(401, "You must be signed in."));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, "You do not have permission to perform this action."))
    }
    next()
  }
}

/**
 * Attaches req.user when a valid token is present, but never rejects the
 * request. Used by GET /api/services/:id so anonymous visitors see public
 * services while the owning technician still sees their pending ones.
 */
export async function optionalAuth(req, res, next) {
  await requireAuth(req, res, (err) => {
    if (err) req.user = undefined
    next()
  })
}
