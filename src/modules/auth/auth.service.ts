import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { Errors } from '../../common/errors';
import { parse, pointSchema } from '../../common/validate';
import { signToken } from '../../middleware/auth';
import { User } from '../../models';
import type { UserDoc } from '../../models/user.model';

export const registerSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(8).max(128),
    role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
    capacity: z.coerce.number().int().min(1).max(20).optional(),
    location: pointSchema.optional(),
    admin_secret: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.role === 'restaurant' && !v.location) {
      ctx.addIssue({ code: 'custom', path: ['location'], message: 'restaurants must provide a location {lat,lng}' });
    }
  });

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

export function publicUser(u: UserDoc) {
  return {
    id: String(u._id),
    name: u.name,
    email: u.email,
    role: u.role,
    ...(u.role === 'rider' ? { capacity: u.capacity ?? 2 } : {}),
    ...(u.location ? { location: { lat: u.location.lat, lng: u.location.lng } } : {}),
  };
}

export async function register(body: unknown) {
  const v = parse(registerSchema, body);
  // Admin accounts can only be created with ADMIN_REGISTRATION_SECRET (or by the seed script).
  if (v.role === 'admin') {
    const secret = process.env.ADMIN_REGISTRATION_SECRET;
    const given = v.admin_secret ?? '';
    const ok =
      !!secret &&
      secret.length === given.length &&
      crypto.timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(secret, 'utf8'));
    if (!ok) throw Errors.forbidden('Admin registration is not allowed');
  }
  if (await User.exists({ email: v.email })) throw Errors.conflict('EMAIL_TAKEN', 'Email already registered');
  const user = await User.create({
    name: v.name,
    email: v.email,
    passwordHash: await bcrypt.hash(v.password, 10),
    role: v.role,
    capacity: v.role === 'rider' ? (v.capacity ?? 2) : undefined,
    location: v.location,
  });
  return { user: publicUser(user), token: signToken({ id: String(user._id), role: user.role }) };
}

export async function login(body: unknown) {
  const v = parse(loginSchema, body);
  const user = await User.findOne({ email: v.email });
  const ok = user ? await bcrypt.compare(v.password, user.passwordHash) : false;
  if (!user || !ok) throw Errors.unauthenticated('Invalid email or password');
  return { user: publicUser(user), token: signToken({ id: String(user._id), role: user.role }) };
}
