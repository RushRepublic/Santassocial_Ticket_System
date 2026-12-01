import { z } from "zod";

export const freeTicketIssuerEmail = "mathu.y@thinkcodesoft.com";
export const mobileSchema = z
  .string()
  .regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit Indian mobile number.");

export const guestNameSchema = z.string().trim().min(2).max(120);
export const guestQuantitySchema = z.number().int().min(0).max(100);
export const freeTicketSchema = z.object({
  name: guestNameSchema,
  mobile: mobileSchema,
  adults: guestQuantitySchema,
  kids: guestQuantitySchema,
  eventDate: z.iso.date(),
});
