import { ApiError } from "./error.js"

/**
 * Validates req[source] (body by default) against a zod schema.
 * Invalid input -> 400 with a readable message, never reaches the controller.
 */
export function validate(schema, source = "body") {
  return (req, res, next) => {
    const result = schema.safeParse(req[source])
    if (!result.success) {
      const issue = result.error.issues[0]
      const field = issue.path.join(".") || source
      return next(new ApiError(400, `${field}: ${issue.message}`))
    }
    req[source] = result.data
    next()
  }
}

/** Parses & validates an ObjectId-looking param, returns 400 otherwise. */
export function validObjectId(value) {
  return typeof value === "string" && /^[a-f\d]{24}$/i.test(value)
}
