import { z } from 'zod';

export const registerBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Valid email address is required')
      .transform((v) => v.toLowerCase()),
    password: z
      .string()
      .min(12, 'Password must be at least 12 characters long')
      .max(128, 'Password must be at most 128 characters long'),
    fullName: z
      .string()
      .trim()
      .min(2, 'Full name must be at least 2 characters long')
      .max(120, 'Full name must be at most 120 characters long'),
  })
  .strict();

export const loginBodySchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .email('Valid email address is required')
      .transform((v) => v.toLowerCase()),
    password: z.string().min(1, 'Password is required').max(128),
  })
  .strict();

export const updateProfileBodySchema = registerBodySchema.pick({ fullName: true }).strict();

export type UpdateProfileBody = z.infer<typeof updateProfileBodySchema>;
export type RegisterBody = z.infer<typeof registerBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;

export interface SafeUserDto {
  id: string;
  email: string;
  fullName: string;
  isPlatformAdmin: boolean;
  isActive: boolean;
  createdAt: string;
}
