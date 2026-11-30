import { z } from "zod"

export const CATEGORIES = [
  "Smartphone",
  "Laptop & PC",
  "AC",
  "Refrigerator",
  "TV",
  "Washing Machine",
  "Electrical",
]

export const SERVICE_MODES = ["Home Visit", "Shop Drop-off"]

// ---------- services ----------
export const serviceInputSchema = z.object({
  title: z.string().trim().min(4, "Title must be at least 4 characters").max(120),
  category: z.enum(CATEGORIES, { message: "Pick a valid category" }),
  description: z.string().trim().min(10, "Description must be at least 10 characters").max(2000),
  image: z.string().url("A service image URL is required").max(500),
  basePrice: z.coerce.number().positive("Base price must be greater than 0").max(100000),
  estimatedDuration: z.string().trim().min(2, "Estimated duration is required").max(60),
  serviceMode: z.enum(SERVICE_MODES, { message: "Pick a valid service mode" }),
  serviceArea: z.string().trim().min(2, "Service area is required").max(120),
})

export const moderationSchema = z.object({
  status: z.enum(["approved", "rejected"], { message: "Status must be approved or rejected" }),
})

export const availabilitySchema = z.object({
  isAvailable: z.boolean({ message: "isAvailable must be true or false" }),
})

// ---------- bookings ----------
export const bookingCreateSchema = z.object({
  serviceId: z.string().regex(/^[a-f\d]{24}$/i, "Invalid service id"),
  customerPhone: z
    .string()
    .trim()
    .regex(/^[+\d][\d\s-]{5,19}$/, "Enter a valid phone number"),
  address: z.string().trim().min(5, "Address must be at least 5 characters").max(300),
  preferredDate: z.coerce.date({
    error: () => "Preferred date is required",
  }),
  problemDescription: z
    .string()
    .trim()
    .min(10, "Describe the problem in at least 10 characters")
    .max(2000),
})

export const bookingStatusSchema = z.object({
  status: z.enum(["accepted", "rejected", "cancelled", "in-progress", "completed"], {
    message: "Invalid status",
  }),
  finalAmount: z.coerce.number().positive("Final amount must be greater than 0").optional(),
})

// ---------- payments ----------
export const checkoutSchema = z.object({
  bookingId: z.string().regex(/^[a-f\d]{24}$/i, "Invalid booking id"),
})

export const verifySchema = z.object({
  sessionId: z.string().min(4, "Session id is required").max(200),
})

// ---------- upload ----------
export const uploadSchema = z.object({
  image: z.string().min(10, "Image data is missing").max(7500000, "Image is too large (max ~5MB)"),
  name: z.string().trim().max(120).optional(),
})

// ---------- profile ----------
export const profileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
    phone: z
      .string()
      .trim()
      .refine((v) => v === "" || /^[+\d][\d\s-]{5,19}$/.test(v), "Enter a valid phone number")
      .optional(),
    area: z.string().trim().max(120).optional(),
    bio: z.string().trim().max(500, "Bio must be 500 characters or fewer").optional(),
    image: z.string().trim().max(500).optional(),
  })
  .refine(
    (value) => Object.keys(value).some((key) => value[key] !== undefined),
    { message: "No valid profile fields to update." },
  )

// ---------- admin ----------
export const roleUpdateSchema = z.object({
  email: z.string().trim().email("A valid user email is required"),
  role: z.enum(["customer", "technician", "admin"], { message: "Role must be customer, technician or admin" }),
})
