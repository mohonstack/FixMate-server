import "dotenv/config"
import { createApp } from "./app.js"
import { connectDB } from "./config/db.js"

const port = process.env.PORT || 5000

connectDB()
  .then(() => {
    const app = createApp()
    app.listen(port, () => {
      console.log(`FixMate API listening on http://localhost:${port}`)
    })
  })
  .catch((err) => {
    console.error("Failed to start server:", err.message)
    process.exit(1)
  })
