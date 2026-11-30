import { MongoClient } from "mongodb"

/**
 * Single shared MongoDB connection.
 *
 * The database is the SAME one BetterAuth uses on the client app:
 *  - `user`, `session`, `account`, `verification` -> created/managed by BetterAuth
 *  - `services`, `bookings`, `payments`            -> created/managed by this server
 *
 * `users` below points at BetterAuth's `user` collection (our "users" collection).
 */
let client = null
let db = null

export async function connectDB() {
  if (db) return db

  const uri = process.env.MONGODB_URI
  if (!uri) {
    throw new Error("MONGODB_URI is not set. Add it to the server .env file.")
  }

  client = new MongoClient(uri)
  await client.connect()
  db = client.db(process.env.MONGODB_DB_NAME || "fixmate")

  // Unique stripe session id => a checkout session can only ever create one payment.
  await db.collection("payments").createIndex({ stripeSessionId: 1 }, { unique: true })
  await db.collection("bookings").createIndex({ customerEmail: 1, createdAt: -1 })
  await db.collection("bookings").createIndex({ technicianEmail: 1, createdAt: -1 })
  await db.collection("services").createIndex({ approvalStatus: 1, isAvailable: 1, createdAt: -1 })

  console.log("MongoDB connected:", db.databaseName)
  return db
}

export function getDB() {
  if (!db) throw new Error("MongoDB is not connected yet. Call connectDB() first.")
  return db
}

export function collections() {
  const database = getDB()
  return {
    // BetterAuth owns this collection; we only read role/profile fields from it.
    users: database.collection("user"),
    services: database.collection("services"),
    bookings: database.collection("bookings"),
    payments: database.collection("payments"),
  }
}
