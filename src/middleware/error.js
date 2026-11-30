/** Error carrying an HTTP status so controllers can `throw new ApiError(404, "…")`.
 *  `expose` marks the message as safe to send to the client. */
export class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
    this.expose = true
  }
}

/** 404 fallback for unknown routes — keeps production from hanging or returning HTML. */
export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  })
}

/** Central error handler — every thrown/passed error ends up here as JSON. */
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err)

  const status = err.status || err.statusCode || 500
  // ApiError messages (expose = true) are safe to show; anything unexpected
  // is logged in full but reported generically so internals never leak.
  const message =
    status < 500 || err.expose ? err.message || "Request failed." : "Something went wrong on the server."

  if (status >= 500) {
    console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`, err)
  }

  res.status(status).json({ success: false, message })
}
