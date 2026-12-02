/**
 * ===========================================================================
 * FixMate API — the complete backend in a single file.
 * ===========================================================================
 *
 * Express 5 + MongoDB (shares BetterAuth's `user` collection) + Stripe.
 *
 * Section map:
 *   1. Imports              6. Stripe helpers
 *   2. Error handling       7. Zod validation schemas
 *   3. MongoDB connection   8. Controllers (services, bookings, payments,
 *   4. Auth middleware            admin, profile, upload)
 *   5. Validation           9. Express wiring + routes — ORDER MATTERS:
 *                              webhook raw-body before express.json,
 *                              static paths before /:id, admin role guards
 *                           10. Boot (connect → listen)
 *
 * Run:  npm start       → node index.js
 * Dev:  npm run dev     → node --watch index.js
 * E2E:  run `npm run test:e2e` from the client repo (FixMate/)
 */

import "dotenv/config";
import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import Stripe from "stripe";
import { MongoClient, ObjectId } from "mongodb";
import { z } from "zod";

/* ============================================================================
 * 2. Error handling  (merged from src/middleware/error.js)
 * ============================================================================ */

/** Error carrying an HTTP status so controllers can `throw new ApiError(404, "…")`.
 *  `expose` marks the message as safe to send to the client. */
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true;
  }
}

/** 404 fallback for unknown routes — keeps production from hanging or returning HTML. */
function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

/** Central error handler — every thrown/passed error ends up here as JSON. */
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  const status = err.status || err.statusCode || 500;
  // ApiError messages (expose = true) are safe to show; anything unexpected
  // is logged in full but reported generically so internals never leak.
  const message =
    status < 500 || err.expose
      ? err.message || "Request failed."
      : "Something went wrong on the server.";

  if (status >= 500) {
    console.error(
      `[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`,
      err,
    );
  }

  res.status(status).json({ success: false, message });
}

/* ============================================================================
 * 3. MongoDB connection  (merged from src/config/db.js)
 * ============================================================================ */

/**
 * Single shared MongoDB connection.
 *
 * The database is the SAME one BetterAuth uses on the client app:
 *  - `user`, `session`, `account`, `verification` -> created/managed by BetterAuth
 *  - `services`, `bookings`, `payments`            -> created/managed by this server
 *
 * `users` below points at BetterAuth's `user` collection (our "users" collection).
 */
let client = null;
let db = null;

async function connectDB() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is not set. Add it to the server .env file.");
  }

  client = new MongoClient(uri);
  await client.connect();
  db = client.db(process.env.MONGODB_DB_NAME || "fixmate");

  // Unique stripe session id => a checkout session can only ever create one payment.
  await db
    .collection("payments")
    .createIndex({ stripeSessionId: 1 }, { unique: true });
  await db
    .collection("bookings")
    .createIndex({ customerEmail: 1, createdAt: -1 });
  await db
    .collection("bookings")
    .createIndex({ technicianEmail: 1, createdAt: -1 });
  await db
    .collection("services")
    .createIndex({ approvalStatus: 1, isAvailable: 1, createdAt: -1 });

  console.log("MongoDB connected:", db.databaseName);
  return db;
}

function getDB() {
  if (!db)
    throw new Error("MongoDB is not connected yet. Call connectDB() first.");
  return db;
}

function collections() {
  const database = getDB();
  return {
    // BetterAuth owns this collection; we only read role/profile fields from it.
    users: database.collection("user"),
    services: database.collection("services"),
    bookings: database.collection("bookings"),
    payments: database.collection("payments"),
  };
}

/* ============================================================================
 * 4. Auth middleware  (merged from src/middleware/auth.js)
 * ============================================================================ */

/**
 * Verifies the Bearer JWT minted by the client's /api/token route
 * (BetterAuth session -> short lived JWT signed with JWT_SECRET).
 *
 * The role is always re-read from the database so an admin role change
 * takes effect immediately instead of waiting for the token to expire.
 */
async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
    if (!token) throw new ApiError(401, "You must be signed in.");

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      throw new ApiError(
        401,
        err.name === "TokenExpiredError"
          ? "Session expired. Please sign in again."
          : "Invalid session.",
      );
    }

    const { users } = collections();
    const user = await users.findOne({ email: payload.email });

    req.user = {
      email: payload.email,
      name: user?.name || payload.name || "",
      image: user?.image || "",
      role: user?.role || payload.role || "customer",
      phone: user?.phone || "",
      area: user?.area || "",
      bio: user?.bio || "",
    };

    next();
  } catch (err) {
    next(err);
  }
}

/** Guards a route to specific roles, e.g. requireRole("technician", "admin"). */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new ApiError(401, "You must be signed in."));
    if (!roles.includes(req.user.role)) {
      return next(
        new ApiError(403, "You do not have permission to perform this action."),
      );
    }
    next();
  };
}

/**
 * Attaches req.user when a valid token is present, but never rejects the
 * request. Used by GET /api/services/:id so anonymous visitors see public
 * services while the owning technician still sees their pending ones.
 */
async function optionalAuth(req, res, next) {
  await requireAuth(req, res, (err) => {
    if (err) req.user = undefined;
    next();
  });
}

/* ============================================================================
 * 5. Validation middleware  (merged from src/middleware/validate.js)
 * ============================================================================ */

/**
 * Validates req[source] (body by default) against a zod schema.
 * Invalid input -> 400 with a readable message, never reaches the controller.
 */
function validate(schema, source = "body") {
  return (req, res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const issue = result.error.issues[0];
      const field = issue.path.join(".") || source;
      return next(new ApiError(400, `${field}: ${issue.message}`));
    }
    req[source] = result.data;
    next();
  };
}

/** Parses & validates an ObjectId-looking param, returns 400 otherwise. */
function validObjectId(value) {
  return typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
}

/* ============================================================================
 * 6. Stripe helpers  (merged from src/lib/stripe.js)
 * ============================================================================ */

let stripeClient = null;

/** Lazily creates the Stripe client so the server boots even without keys. */
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || key.includes("REPLACE_ME")) {
    throw new ApiError(500, "Stripe is not configured on the server.");
  }
  if (!stripeClient) stripeClient = new Stripe(key);
  return stripeClient;
}

/** First allowed origin (client app) used for Stripe redirect URLs. */
function clientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")[0]
    .trim();
}

/**
 * Origin Stripe sends the payer back to after checkout: the frontend that
 * started the payment (its Origin header is already CORS-validated by the
 * allow-list in section 9), falling back to the first CLIENT_URL entry for
 * server-to-server calls. This keeps BOTH local and production redirects
 * correct when CLIENT_URL lists more than one origin.
 */
function redirectOrigin(req) {
  const origin = req.headers.origin;
  // allowedOrigins is declared in section 9; safe here because route handlers
  // only ever run after the module has fully loaded.
  if (origin && allowedOrigins.includes(origin)) return origin;
  return clientUrl();
}

/* ============================================================================
 * 7. Zod validation schemas  (merged from src/validators/schemas.js)
 * ============================================================================ */

const CATEGORIES = [
  "Smartphone",
  "Laptop & PC",
  "AC",
  "Refrigerator",
  "TV",
  "Washing Machine",
  "Electrical",
];

const SERVICE_MODES = ["Home Visit", "Shop Drop-off"];

// ---------- services ----------
const serviceInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(4, "Title must be at least 4 characters")
    .max(120),
  category: z.enum(CATEGORIES, { message: "Pick a valid category" }),
  description: z
    .string()
    .trim()
    .min(10, "Description must be at least 10 characters")
    .max(2000),
  image: z.string().url("A service image URL is required").max(500),
  basePrice: z.coerce
    .number()
    .positive("Base price must be greater than 0")
    .max(100000),
  estimatedDuration: z
    .string()
    .trim()
    .min(2, "Estimated duration is required")
    .max(60),
  serviceMode: z.enum(SERVICE_MODES, { message: "Pick a valid service mode" }),
  serviceArea: z.string().trim().min(2, "Service area is required").max(120),
});

const moderationSchema = z.object({
  status: z.enum(["approved", "rejected"], {
    message: "Status must be approved or rejected",
  }),
});

const availabilitySchema = z.object({
  isAvailable: z.boolean({ message: "isAvailable must be true or false" }),
});

// ---------- bookings ----------
const bookingCreateSchema = z.object({
  serviceId: z.string().regex(/^[a-f\d]{24}$/i, "Invalid service id"),
  customerPhone: z
    .string()
    .trim()
    .regex(/^[+\d][\d\s-]{5,19}$/, "Enter a valid phone number"),
  address: z
    .string()
    .trim()
    .min(5, "Address must be at least 5 characters")
    .max(300),
  preferredDate: z.coerce.date({
    error: () => "Preferred date is required",
  }),
  problemDescription: z
    .string()
    .trim()
    .min(10, "Describe the problem in at least 10 characters")
    .max(2000),
});

const bookingStatusSchema = z.object({
  status: z.enum(
    ["accepted", "rejected", "cancelled", "in-progress", "completed"],
    {
      message: "Invalid status",
    },
  ),
  finalAmount: z.coerce
    .number()
    .positive("Final amount must be greater than 0")
    .optional(),
});

// ---------- payments ----------
const checkoutSchema = z.object({
  bookingId: z.string().regex(/^[a-f\d]{24}$/i, "Invalid booking id"),
});

const verifySchema = z.object({
  sessionId: z.string().min(4, "Session id is required").max(200),
});

// ---------- upload ----------
const uploadSchema = z.object({
  image: z
    .string()
    .min(10, "Image data is missing")
    .max(7500000, "Image is too large (max ~5MB)"),
  name: z.string().trim().max(120).optional(),
});

// ---------- profile ----------
const profileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Name must be at least 2 characters")
      .max(80)
      .optional(),
    phone: z
      .string()
      .trim()
      .refine(
        (v) => v === "" || /^[+\d][\d\s-]{5,19}$/.test(v),
        "Enter a valid phone number",
      )
      .optional(),
    area: z.string().trim().max(120).optional(),
    bio: z
      .string()
      .trim()
      .max(500, "Bio must be 500 characters or fewer")
      .optional(),
    image: z.string().trim().max(500).optional(),
  })
  .refine(
    (value) => Object.keys(value).some((key) => value[key] !== undefined),
    { message: "No valid profile fields to update." },
  );

// ---------- admin ----------
const roleUpdateSchema = z.object({
  email: z.string().trim().email("A valid user email is required"),
  role: z.enum(["customer", "technician", "admin"], {
    message: "Role must be customer, technician or admin",
  }),
});

/* ============================================================================
 * 8a. Controller — services  (merged from src/controllers/services.controller.js)
 * ============================================================================ */

/** Fields a technician may set when creating/editing a service. */
const EDITABLE_FIELDS = [
  "title",
  "category",
  "description",
  "image",
  "basePrice",
  "estimatedDuration",
  "serviceMode",
  "serviceArea",
];

/** Escapes user input before building a RegExp for safe partial search. */
function escapeRegex(value = "") {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * GET /api/services
 * Public catalog: only approved + available services.
 * Query: q, category, mode (serviceMode), sort (newest|price-asc|price-desc|title), page, limit
 */
async function listServices(req, res) {
  const { q, category, mode, sort, page = "1", limit = "12" } = req.query;

  const filter = { approvalStatus: "approved", isAvailable: true };

  if (category && category !== "all") filter.category = category;
  if (mode && mode !== "all") filter.serviceMode = mode;

  if (q && q.trim()) {
    const rx = new RegExp(escapeRegex(q.trim()), "i");
    filter.$or = [
      { title: rx },
      { description: rx },
      { technicianName: rx },
      { serviceArea: rx },
      { category: rx },
    ];
  }

  const sortMap = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    "price-asc": { basePrice: 1 },
    "price-desc": { basePrice: -1 },
    title: { title: 1 },
  };
  const sortSpec = sortMap[sort] || sortMap.newest;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 12));

  const { services } = collections();
  const [items, total] = await Promise.all([
    services
      .find(filter)
      .sort(sortSpec)
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .toArray(),
    services.countDocuments(filter),
  ]);

  res.json({
    success: true,
    services: items,
    total,
    page: pageNum,
    pages: Math.ceil(total / limitNum),
  });
}

/** GET /api/services/categories — distinct approved categories for filter chips. */
async function listCategories(req, res) {
  const { services } = collections();
  const categories = await services.distinct("category", {
    approvalStatus: "approved",
    isAvailable: true,
  });
  res.json({ success: true, categories: categories.filter(Boolean).sort() });
}

/**
 * GET /api/services/:id
 * Public when approved; the owning technician or an admin can always fetch it
 * (so the edit form still works while pending/rejected).
 */
async function getService(req, res) {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.");

  const { services } = collections();
  const service = await services.findOne({ _id: new ObjectId(id) });
  if (!service) throw new ApiError(404, "Service not found.");

  const isOwner = req.user && service.technicianEmail === req.user.email;
  const isAdmin = req.user && req.user.role === "admin";
  const isPublic = service.approvalStatus === "approved" && service.isAvailable;

  if (!isPublic && !isOwner && !isAdmin)
    throw new ApiError(404, "Service not found.");

  res.json({ success: true, service });
}

/**
 * GET /api/services/mine
 * Every service the signed-in technician owns (pending, rejected and approved),
 * so their dashboard can show moderation status.
 */
async function listMyServices(req, res) {
  const { services } = collections();
  const items = await services
    .find({ technicianEmail: req.user.email })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ success: true, services: items });
}

/**
 * GET /api/services/all?status=pending|approved|rejected|all (admin only)
 * The moderation queue: every listing regardless of state, plus the counts
 * per status so the admin UI can render tabs without extra round trips.
 */
async function listAllServices(req, res) {
  const { status = "all" } = req.query;
  const { services } = collections();

  const filter = {};
  if (["pending", "approved", "rejected"].includes(status)) {
    filter.approvalStatus = status;
  }

  const [items, counts] = await Promise.all([
    services.find(filter).sort({ createdAt: -1 }).toArray(),
    services
      .aggregate([{ $group: { _id: "$approvalStatus", count: { $sum: 1 } } }])
      .toArray(),
  ]);

  const byStatus = Object.fromEntries(
    counts.map((c) => [c._id || "pending", c.count]),
  );
  res.json({
    success: true,
    services: items,
    counts: {
      all: Object.values(byStatus).reduce((a, b) => a + b, 0),
      pending: byStatus.pending || 0,
      approved: byStatus.approved || 0,
      rejected: byStatus.rejected || 0,
    },
  });
}

/**
 * POST /api/services (technician only)
 * New services always start as `pending` until an admin approves them.
 */
async function createService(req, res) {
  const { services } = collections();

  const doc = {
    ...Object.fromEntries(EDITABLE_FIELDS.map((f) => [f, req.body[f]])),
    technicianName: req.user.name,
    technicianEmail: req.user.email,
    approvalStatus: "pending",
    isAvailable: true,
    createdAt: new Date(),
  };

  const result = await services.insertOne(doc);
  res.status(201).json({
    success: true,
    message: "Service submitted. It will be visible once an admin approves it.",
    service: { ...doc, _id: result.insertedId },
  });
}

/**
 * PUT /api/services/:id (owner technician only)
 * Editing a service resets approvalStatus to `pending` (spec step 3).
 */
async function updateService(req, res) {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.");

  const { services } = collections();
  const existing = await services.findOne({ _id: new ObjectId(id) });
  if (!existing) throw new ApiError(404, "Service not found.");
  if (existing.technicianEmail !== req.user.email) {
    throw new ApiError(403, "You can only edit your own services.");
  }

  const patch = Object.fromEntries(
    EDITABLE_FIELDS.map((f) => [f, req.body[f]]),
  );

  await services.updateOne(
    { _id: existing._id },
    { $set: { ...patch, approvalStatus: "pending" } },
  );

  res.json({
    success: true,
    message: "Service updated. It is pending admin approval again.",
    service: await services.findOne({ _id: existing._id }),
  });
}

/** PATCH /api/services/:id/availability — on/off switch, does NOT reset approval. */
async function setAvailability(req, res) {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.");

  const { services } = collections();
  const existing = await services.findOne({ _id: new ObjectId(id) });
  if (!existing) throw new ApiError(404, "Service not found.");
  if (existing.technicianEmail !== req.user.email) {
    throw new ApiError(403, "You can only manage your own services.");
  }

  await services.updateOne(
    { _id: existing._id },
    { $set: { isAvailable: req.body.isAvailable } },
  );
  res.json({ success: true, isAvailable: req.body.isAvailable });
}

/** DELETE /api/services/:id — owning technician (or an admin) removes it. */
async function deleteService(req, res) {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.");

  const { services, bookings } = collections();
  const existing = await services.findOne({ _id: new ObjectId(id) });
  if (!existing) throw new ApiError(404, "Service not found.");
  if (
    existing.technicianEmail !== req.user.email &&
    req.user.role !== "admin"
  ) {
    throw new ApiError(403, "You can only delete your own services.");
  }

  await services.deleteOne({ _id: existing._id });
  // Bookings keep their own copy of serviceTitle/serviceImage, so they stay intact.
  res.json({ success: true, message: "Service deleted." });
}

/**
 * PATCH /api/services/:id/moderation (admin only)
 * approvalStatus: approved | rejected — only approved services are public.
 */
async function moderateService(req, res) {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid service id.");

  const { services } = collections();
  const existing = await services.findOne({ _id: new ObjectId(id) });
  if (!existing) throw new ApiError(404, "Service not found.");

  await services.updateOne(
    { _id: existing._id },
    { $set: { approvalStatus: req.body.status } },
  );

  res.json({
    success: true,
    message: `Service ${req.body.status}.`,
    approvalStatus: req.body.status,
  });
}

/* ============================================================================
 * 8b. Controller — bookings  (merged from src/controllers/bookings.controller.js)
 * ============================================================================ */

function parseId(id) {
  if (!ObjectId.isValid(id)) throw new ApiError(400, "Invalid booking id.");
  return new ObjectId(id);
}

/**
 * POST /api/bookings (customer only)
 *
 * Rules enforced here:
 *  - technicians and admins never send repair requests
 *  - the service must be approved and available
 *  - nobody can request their own service
 *  - one active (requested/accepted/in-progress) request per service per customer
 */
async function createBooking(req, res) {
  const { services, bookings } = collections();
  const {
    serviceId,
    customerPhone,
    address,
    preferredDate,
    problemDescription,
  } = req.body;

  const service = await services.findOne({ _id: new ObjectId(serviceId) });
  if (!service) throw new ApiError(404, "Service not found.");
  if (service.approvalStatus !== "approved" || !service.isAvailable) {
    throw new ApiError(409, "This service is currently unavailable.");
  }
  if (service.technicianEmail === req.user.email) {
    throw new ApiError(
      403,
      "You cannot send a repair request for your own service.",
    );
  }

  const activeRequest = await bookings.findOne({
    serviceId,
    customerEmail: req.user.email,
    status: { $in: ["requested", "accepted", "in-progress"] },
  });
  if (activeRequest) {
    throw new ApiError(
      409,
      "You already have an active request for this service.",
    );
  }

  const doc = {
    serviceId,
    serviceTitle: service.title,
    serviceImage: service.image,
    category: service.category,
    basePrice: service.basePrice,
    technicianName: service.technicianName,
    technicianEmail: service.technicianEmail,
    customerName: req.user.name,
    customerEmail: req.user.email,
    customerPhone,
    address,
    preferredDate: new Date(preferredDate),
    problemDescription,
    status: "requested",
    finalAmount: null,
    paymentStatus: "unpaid",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const result = await bookings.insertOne(doc);
  res.status(201).json({
    success: true,
    message: "Repair request sent. The technician will review it shortly.",
    booking: { ...doc, _id: result.insertedId },
  });
}

/**
 * GET /api/bookings?scope=customer|technician|admin
 * Every query is pinned to the caller's own email unless they are an admin.
 */
async function listBookings(req, res) {
  const { scope = "customer" } = req.query;
  const { bookings } = collections();

  let filter = {};
  if (scope === "technician") {
    if (req.user.role !== "technician" && req.user.role !== "admin") {
      throw new ApiError(403, "Only technicians can view incoming jobs.");
    }
    filter = { technicianEmail: req.user.email };
  } else if (scope === "admin") {
    if (req.user.role !== "admin") throw new ApiError(403, "Admins only.");
    filter = {};
  } else {
    filter = { customerEmail: req.user.email };
  }

  const items = await bookings.find(filter).sort({ createdAt: -1 }).toArray();
  res.json({ success: true, bookings: items });
}

/**
 * GET /api/bookings/:id — customer, assigned technician or admin only.
 */
async function getBooking(req, res) {
  const { bookings } = collections();
  const booking = await bookings.findOne({ _id: parseId(req.params.id) });
  if (!booking) throw new ApiError(404, "Booking not found.");

  const isCustomer = booking.customerEmail === req.user.email;
  const isTechnician = booking.technicianEmail === req.user.email;
  const isAdmin = req.user.role === "admin";
  if (!isCustomer && !isTechnician && !isAdmin)
    throw new ApiError(403, "Not your booking.");

  res.json({ success: true, booking });
}

/**
 * Allowed forward transitions. Only a `requested` job can branch
 * (accepted/rejected/cancelled) — everything else moves one stage forward.
 */
const NEXT_STATUS = {
  requested: ["accepted", "rejected", "cancelled"],
  accepted: ["in-progress"],
  "in-progress": ["completed"],
  completed: [],
  rejected: [],
  cancelled: [],
};

const STATUS_MESSAGES = {
  accepted: "Request accepted.",
  rejected: "Request rejected.",
  cancelled: "Request cancelled.",
  "in-progress": "Job marked as in progress.",
  completed: "Job completed.",
};

/**
 * PATCH /api/bookings/:id/status
 *
 * Who can change what (spec table):
 *  requested -> accepted | rejected   technician who owns the job
 *  requested -> cancelled             the customer who created it
 *  accepted  -> in-progress           technician owner
 *  in-progress -> completed           technician owner + finalAmount > 0
 * Any other transition, wrong owner or change after payment -> rejected.
 */
async function updateBookingStatus(req, res) {
  const { bookings } = collections();
  const booking = await bookings.findOne({ _id: parseId(req.params.id) });
  if (!booking) throw new ApiError(404, "Booking not found.");

  const { status, finalAmount } = req.body;
  const allowed = NEXT_STATUS[booking.status] || [];

  if (!allowed.includes(status)) {
    throw new ApiError(
      400,
      `A job that is '${booking.status}' cannot move to '${status}'.`,
    );
  }

  if (booking.paymentStatus === "paid") {
    throw new ApiError(
      409,
      "This job has already been paid and can no longer be changed.",
    );
  }

  const isCustomerOwner = booking.customerEmail === req.user.email;
  const isTechnicianOwner = booking.technicianEmail === req.user.email;

  if (status === "cancelled") {
    if (!isCustomerOwner) {
      throw new ApiError(
        403,
        "Only the customer who sent this request can cancel it.",
      );
    }
  } else if (!isTechnicianOwner) {
    throw new ApiError(
      403,
      "Only the technician assigned to this job can update its status.",
    );
  }

  const update = { status, updatedAt: new Date() };

  if (status === "completed") {
    if (typeof finalAmount !== "number" || finalAmount <= 0) {
      throw new ApiError(
        400,
        "Set a final amount greater than 0 when completing the job.",
      );
    }
    update.finalAmount = finalAmount;
  }

  await bookings.updateOne({ _id: booking._id }, { $set: update });

  res.json({
    success: true,
    message: STATUS_MESSAGES[status] || "Status updated.",
    booking: await bookings.findOne({ _id: booking._id }),
  });
}

/* ============================================================================
 * 8c. Controller — payments  (merged from src/controllers/payments.controller.js)
 * ============================================================================ */

/**
 * POST /api/payments/checkout (owning customer only)
 * Creates a Stripe Checkout Session for a completed, unpaid job.
 * The payment record itself is written later by the webhook (commit: webhook).
 */
async function createCheckoutSession(req, res) {
  const { bookings } = collections();
  const { bookingId } = req.body;

  if (!ObjectId.isValid(bookingId))
    throw new ApiError(400, "Invalid booking id.");
  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });
  if (!booking) throw new ApiError(404, "Booking not found.");
  if (booking.customerEmail !== req.user.email) {
    throw new ApiError(403, "You can only pay for your own booking.");
  }
  if (booking.status !== "completed") {
    throw new ApiError(
      409,
      "Payment is only available after the job is completed.",
    );
  }
  if (booking.paymentStatus === "paid") {
    throw new ApiError(409, "This job has already been paid.");
  }

  const amount = booking.finalAmount ?? booking.basePrice;
  if (!(amount > 0))
    throw new ApiError(400, "This job has no payable amount yet.");

  const stripe = getStripe();
  const origin = redirectOrigin(req);

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        price_data: {
          currency: "usd",
          unit_amount: Math.round(amount * 100),
          product_data: {
            name: booking.serviceTitle,
            description: `FixMate repair job — ${booking.technicianName}`,
          },
        },
        quantity: 1,
      },
    ],
    metadata: { bookingId: String(booking._id) },
    client_reference_id: String(booking._id),
    customer_email: booking.customerEmail,
    success_url: `${origin}/dashboard/job/${booking._id}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/dashboard/job/${booking._id}?payment=cancelled`,
  });

  res.json({ success: true, url: session.url, sessionId: session.id, amount });
}

/**
 * Writes the payment record and flips the booking to paid.
 * Idempotent: the unique index on stripeSessionId + the paid check mean the
 * webhook and the client-side verify call can both run without duplicates.
 */
async function recordPayment(session) {
  const bookingId = session.metadata?.bookingId || session.client_reference_id;
  if (!bookingId || !ObjectId.isValid(bookingId))
    return { skipped: "no bookingId on session" };
  if (session.payment_status !== "paid")
    return { skipped: `session is ${session.payment_status}` };

  const { payments, bookings } = collections();

  const already = await payments.findOne({ stripeSessionId: session.id });
  if (already)
    return { skipped: "session already recorded", paymentId: already._id };

  const booking = await bookings.findOne({ _id: new ObjectId(bookingId) });
  if (!booking) return { skipped: "booking not found" };
  if (booking.paymentStatus === "paid")
    return { skipped: "booking already paid" };

  const payment = {
    bookingId: String(booking._id),
    serviceTitle: booking.serviceTitle,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    technicianName: booking.technicianName,
    technicianEmail: booking.technicianEmail,
    amount: (session.amount_total ?? 0) / 100,
    currency: session.currency || "usd",
    transactionId:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id,
    stripeSessionId: session.id,
    paymentStatus: "paid",
    paidAt: new Date(),
  };

  try {
    await payments.insertOne(payment);
  } catch (err) {
    if (err.code === 11000) return { skipped: "duplicate session id" }; // race with webhook
    throw err;
  }

  await bookings.updateOne(
    { _id: booking._id },
    { $set: { paymentStatus: "paid", updatedAt: new Date() } },
  );

  return { paymentId: payment._id, bookingId: booking._id };
}

/**
 * POST /api/payments/webhook — Stripe calls this on the deployed server URL.
 * Uses the RAW request body (registered before express.json) for signature check.
 */
async function stripeWebhookHandler(req, res) {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      secret,
    );
  } catch (err) {
    return res
      .status(400)
      .json({
        success: false,
        message: `Webhook signature failed: ${err.message}`,
      });
  }

  if (event.type === "checkout.session.completed") {
    try {
      const result = await recordPayment(event.data.object);
      console.log(
        "webhook checkout.session.completed:",
        JSON.stringify(result),
      );
    } catch (err) {
      console.error("webhook handler error:", err);
      return res
        .status(500)
        .json({ success: false, message: "Failed to record payment." });
    }
  }

  res.json({ received: true });
}

/**
 * POST /api/payments/verify (customer)
 * Fallback right after the Stripe redirect: retrieves the session from Stripe
 * and records the payment if the webhook has not landed yet.
 */
async function verifyPayment(req, res) {
  const stripe = getStripe();
  const { sessionId } = req.body;

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch {
    throw new ApiError(404, "Stripe session not found.");
  }

  if (session.payment_status !== "paid") {
    return res.json({
      success: true,
      paid: false,
      message: "Payment not completed yet.",
    });
  }

  const result = await recordPayment(session);

  const { bookings } = collections();
  const bookingId = session.metadata?.bookingId || session.client_reference_id;
  const booking =
    bookingId && ObjectId.isValid(bookingId)
      ? await bookings.findOne({ _id: new ObjectId(bookingId) })
      : null;
  if (!booking || booking.customerEmail !== req.user.email) {
    throw new ApiError(403, "This payment does not belong to you.");
  }

  res.json({
    success: true,
    paid: booking.paymentStatus === "paid",
    message:
      booking.paymentStatus === "paid"
        ? "Payment recorded."
        : result.skipped || "Pending",
    bookingId: String(booking._id),
  });
}

/**
 * GET /api/payments?scope=customer|technician|admin
 * Customer sees their receipts, technician their earnings, admin everything.
 */
async function listPayments(req, res) {
  const { scope = "customer" } = req.query;
  const { payments } = collections();

  let filter = {};
  if (scope === "admin") {
    if (req.user.role !== "admin") throw new ApiError(403, "Admins only.");
    filter = {};
  } else if (scope === "technician") {
    if (req.user.role !== "technician" && req.user.role !== "admin") {
      throw new ApiError(403, "Only technicians can view earnings.");
    }
    filter = { technicianEmail: req.user.email };
  } else {
    filter = { customerEmail: req.user.email };
  }

  const items = await payments.find(filter).sort({ paidAt: -1 }).toArray();
  const total = items.reduce((sum, p) => sum + (p.amount || 0), 0);

  res.json({
    success: true,
    payments: items,
    count: items.length,
    revenue: Math.round(total * 100) / 100,
  });
}

/* ============================================================================
 * 8d. Controller — admin  (merged from src/controllers/admin.controller.js)
 * ============================================================================ */

/**
 * GET /api/admin/stats — dashboard numbers for the admin overview.
 */
async function adminStats(req, res) {
  const { users, services, bookings, payments } = collections();

  const [
    roleCounts,
    serviceStatus,
    bookingStatus,
    revenue,
    paidCount,
    activeJobs,
  ] = await Promise.all([
    users
      .aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }])
      .toArray(),
    services
      .aggregate([{ $group: { _id: "$approvalStatus", count: { $sum: 1 } } }])
      .toArray(),
    bookings
      .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
      .toArray(),
    payments
      .aggregate([
        {
          $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } },
        },
      ])
      .toArray(),
    bookings.countDocuments({ paymentStatus: "paid" }),
    bookings.countDocuments({
      status: { $in: ["requested", "accepted", "in-progress"] },
    }),
  ]);

  const byRole = Object.fromEntries(
    roleCounts.map((r) => [r._id || "customer", r.count]),
  );
  const byService = Object.fromEntries(
    serviceStatus.map((s) => [s._id, s.count]),
  );
  const byBooking = Object.fromEntries(
    bookingStatus.map((b) => [b._id, b.count]),
  );

  res.json({
    success: true,
    stats: {
      users: {
        total: Object.values(byRole).reduce((a, b) => a + b, 0),
        customers: byRole.customer || 0,
        technicians: byRole.technician || 0,
        admins: byRole.admin || 0,
      },
      services: {
        total: Object.values(byService).reduce((a, b) => a + b, 0),
        pending: byService.pending || 0,
        approved: byService.approved || 0,
        rejected: byService.rejected || 0,
      },
      bookings: {
        total: Object.values(byBooking).reduce((a, b) => a + b, 0),
        active: activeJobs,
        byStatus: byBooking,
        paid: paidCount,
      },
      revenue: {
        total: Math.round((revenue[0]?.total || 0) * 100) / 100,
        transactions: revenue[0]?.count || 0,
      },
    },
  });
}

/**
 * GET /api/admin/users — every account with its role.
 */
async function listUsers(req, res) {
  const { users } = collections();
  const items = await users
    .find(
      {},
      {
        projection: {
          email: 1,
          name: 1,
          image: 1,
          role: 1,
          phone: 1,
          area: 1,
          createdAt: 1,
        },
      },
    )
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ success: true, users: items });
}

/**
 * PATCH /api/admin/users/role — change a user's role.
 * Guards: you cannot change your own role, and the last admin cannot be demoted.
 */
async function updateUserRole(req, res) {
  const { email, role } = req.body;
  const { users } = collections();

  if (email === req.user.email) {
    throw new ApiError(400, "You cannot change your own role.");
  }

  const target = await users.findOne({ email });
  if (!target) throw new ApiError(404, "User not found.");
  if ((target.role || "customer") === role) {
    return res.json({ success: true, message: `Role is already '${role}'.` });
  }

  if (target.role === "admin" && role !== "admin") {
    const admins = await users.countDocuments({ role: "admin" });
    if (admins <= 1) {
      throw new ApiError(400, "There must always be at least one admin.");
    }
  }

  await users.updateOne(
    { _id: target._id },
    { $set: { role, updatedAt: new Date() } },
  );

  res.json({ success: true, message: `${email} is now '${role}'.` });
}

/* ============================================================================
 * 8e. Controller — profile  (merged from src/controllers/profile.controller.js)
 * ============================================================================ */

const PUBLIC_FIELDS = {
  email: 1,
  name: 1,
  image: 1,
  role: 1,
  phone: 1,
  area: 1,
  bio: 1,
  createdAt: 1,
};

/**
 * GET /api/profile — the signed-in user's own record (phone/area/bio are not
 * always carried by the session cookie, so the dashboard reads them here).
 */
async function getProfile(req, res) {
  const { users } = collections();
  const user = await users.findOne(
    { email: req.user.email },
    { projection: PUBLIC_FIELDS },
  );
  if (!user) throw new ApiError(404, "Account not found.");

  res.json({
    success: true,
    user: { ...user, role: user.role || "customer" },
  });
}

/** Fields a user may edit on their own profile. `role` is never accepted here. */
const EDITABLE = ["name", "phone", "area", "bio", "image"];

/**
 * PATCH /api/profile — profile editing for every role.
 * Roles only change through the admin endpoint, never from here.
 */
async function updateProfile(req, res) {
  const { users } = collections();

  const patch = Object.fromEntries(
    Object.entries(req.body).filter(([key]) => EDITABLE.includes(key)),
  );
  if (Object.keys(patch).length === 0) {
    throw new ApiError(400, "No valid profile fields to update.");
  }

  const existing = await users.findOne({ email: req.user.email });
  if (!existing) throw new ApiError(404, "Account not found.");

  await users.updateOne(
    { email: req.user.email },
    { $set: { ...patch, updatedAt: new Date() } },
  );

  const user = await users.findOne(
    { email: req.user.email },
    { projection: PUBLIC_FIELDS },
  );
  res.json({ success: true, message: "Profile updated.", user });
}

/* ============================================================================
 * 8f. Controller — upload  (merged from src/controllers/upload.controller.js)
 * ============================================================================ */

/**
 * POST /api/upload (technician)
 * Uploads a base64 image to ImgBB from the server so the API key never has
 * to live in the browser bundle. Returns the public URL to store on a service.
 */
async function uploadImage(req, res) {
  const key = process.env.IMG_BB_API_KEY;
  if (!key) throw new ApiError(500, "ImgBB is not configured on the server.");

  const { image, name } = req.body;
  if (!image || typeof image !== "string") {
    throw new ApiError(400, "image must be a base64 string.");
  }

  const form = new FormData();
  form.append("image", image.replace(/^data:image\/\w+;base64,/, ""));
  if (name) form.append("name", name);

  let json;
  try {
    const response = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        body: form,
      },
    );
    json = await response.json();
  } catch {
    throw new ApiError(502, "Could not reach ImgBB. Try again.");
  }

  if (!json?.success) {
    throw new ApiError(502, json?.error?.message || "ImgBB upload failed.");
  }

  res.json({
    success: true,
    url: json.data.url,
    displayUrl: json.data.display_url || json.data.url,
    thumbUrl: json.data.thumb?.url || json.data.url,
    deleteUrl: json.data.delete_url,
  });
}

/* ============================================================================
 * 9. Express wiring + routes — order matters and mirrors the original
 *    app.js + routes/* files exactly:
 *      - CORS first, then the Stripe webhook with a RAW body (signature
 *        verification must see the untouched payload), then express.json.
 *      - Services: static paths (/categories, /all, /mine) before /:id;
 *        moderation before the single-service catch-all.
 *      - Admin routes carry requireAuth + requireRole("admin") inline.
 * ============================================================================ */

const app = express();

// ---- CORS: only the client origins we trust -------------------------------
const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // No Origin header = server-to-server / curl / Stripe webhook
      if (!origin || allowedOrigins.includes(origin))
        return callback(null, true);
      callback(new ApiError(403, `Origin ${origin} is not allowed by CORS`));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
  }),
);

// ---- Stripe webhook: MUST read the raw body for signature verification ----
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  stripeWebhookHandler,
);

// Large limit: service payloads can carry base64 images before ImgBB upload.
app.use(express.json({ limit: "10mb" }));

// ---- Health check (Render uptime probe) ----------------------------------
app.get("/health", (req, res) => {
  res.json({
    success: true,
    service: "fixmate-server",
    uptime: process.uptime(),
  });
});

// ---- API root (so GET / on the deployed domain isn't a 404) ---------------
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API is running.",
    endpoints: {
      health: "/health",
      api: "/api",
      services: "/api/services",
    },
  });
});

// ---- Lightweight access log (skips webhook noise) -------------------------
app.use((req, res, next) => {
  if (req.path.includes("/webhook")) return next();
  const start = Date.now();
  res.on("finish", () => {
    console.log(
      `${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`,
    );
  });
  next();
});

// ---- API root -------------------------------------------------------------
app.get("/api", (req, res) => {
  res.json({
    success: true,
    message: "FixMate API",
    docs: [
      "GET /health",
      "GET /api/services",
      "GET /api/bookings",
      "GET /api/payments",
    ],
  });
});

// ---- Services: public catalog (static paths before /:id) ------------------
app.get("/api/services", listServices);
app.get("/api/services/categories", listCategories);

// ---- Services: admin moderation queue (static path before /:id) -----------
app.get(
  "/api/services/all",
  requireAuth,
  requireRole("admin"),
  listAllServices,
);

// ---- Services: technician -------------------------------------------------
app.get(
  "/api/services/mine",
  requireAuth,
  requireRole("technician", "admin"),
  listMyServices,
);
app.post(
  "/api/services",
  requireAuth,
  requireRole("technician"),
  validate(serviceInputSchema),
  createService,
);
app.put(
  "/api/services/:id",
  requireAuth,
  requireRole("technician", "admin"),
  validate(serviceInputSchema),
  updateService,
);
app.patch(
  "/api/services/:id/availability",
  requireAuth,
  requireRole("technician"),
  validate(availabilitySchema),
  setAvailability,
);
app.delete(
  "/api/services/:id",
  requireAuth,
  requireRole("technician", "admin"),
  deleteService,
);

// ---- Services: admin moderation actions -----------------------------------
app.patch(
  "/api/services/:id/moderation",
  requireAuth,
  requireRole("admin"),
  validate(moderationSchema),
  moderateService,
);

// ---- Services: single service (last: matches /:id) ------------------------
app.get("/api/services/:id", optionalAuth, getService);

// ---- Bookings: status pipeline (server-enforced) --------------------------
app.post(
  "/api/bookings",
  requireAuth,
  requireRole("customer"),
  validate(bookingCreateSchema),
  createBooking,
);
app.get("/api/bookings", requireAuth, listBookings);
app.patch(
  "/api/bookings/:id/status",
  requireAuth,
  validate(bookingStatusSchema),
  updateBookingStatus,
);
app.get("/api/bookings/:id", requireAuth, getBooking);

// ---- Payments: Stripe checkout, verify, receipts --------------------------
app.get("/api/payments", requireAuth, listPayments);
app.post(
  "/api/payments/checkout",
  requireAuth,
  requireRole("customer"),
  validate(checkoutSchema),
  createCheckoutSession,
);
app.post(
  "/api/payments/verify",
  requireAuth,
  requireRole("customer"),
  validate(verifySchema),
  verifyPayment,
);

// ---- Admin: stats, users, role changes (admin only) -----------------------
app.get("/api/admin/stats", requireAuth, requireRole("admin"), adminStats);
app.get("/api/admin/users", requireAuth, requireRole("admin"), listUsers);
app.patch(
  "/api/admin/users/role",
  requireAuth,
  requireRole("admin"),
  validate(roleUpdateSchema),
  updateUserRole,
);

// ---- Upload: ImgBB image hosting (technician) -----------------------------
app.post(
  "/api/upload",
  requireAuth,
  requireRole("technician"),
  validate(uploadSchema),
  uploadImage,
);

// ---- Profile: read + edit own record (every role) -------------------------
app.get("/api/profile", requireAuth, getProfile);
app.patch("/api/profile", requireAuth, validate(profileSchema), updateProfile);

// ---- Fallbacks: JSON 404 + central error handler --------------------------
app.use(notFoundHandler);
app.use(errorHandler);

/* ============================================================================
 * 10. Boot — connect to MongoDB first, then listen.
 * ============================================================================ */

const port = process.env.PORT || 5000;

connectDB()
  .then(() => {
    app.listen(port, () => {
      console.log(`FixMate API listening on http://localhost:${port}`);
    });
  })
  .catch((err) => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });
