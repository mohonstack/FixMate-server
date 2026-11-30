import { ApiError } from "../middleware/error.js"

/**
 * POST /api/upload (technician)
 * Uploads a base64 image to ImgBB from the server so the API key never has
 * to live in the browser bundle. Returns the public URL to store on a service.
 */
export async function uploadImage(req, res) {
  const key = process.env.IMG_BB_API_KEY
  if (!key) throw new ApiError(500, "ImgBB is not configured on the server.")

  const { image, name } = req.body
  if (!image || typeof image !== "string") {
    throw new ApiError(400, "image must be a base64 string.")
  }

  const form = new FormData()
  form.append("image", image.replace(/^data:image\/\w+;base64,/, ""))
  if (name) form.append("name", name)

  let json
  try {
    const response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`, {
      method: "POST",
      body: form,
    })
    json = await response.json()
  } catch {
    throw new ApiError(502, "Could not reach ImgBB. Try again.")
  }

  if (!json?.success) {
    throw new ApiError(502, json?.error?.message || "ImgBB upload failed.")
  }

  res.json({
    success: true,
    url: json.data.url,
    displayUrl: json.data.display_url || json.data.url,
    thumbUrl: json.data.thumb?.url || json.data.url,
    deleteUrl: json.data.delete_url,
  })
}
