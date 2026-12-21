import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { Errors } from '../common/errors';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];

export interface AuthUser {
  id: string;
  role: Role;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

export function signToken(user: AuthUser, expiresIn: string = config.jwt.expiresIn): string {
  return jwt.sign({ role: user.role }, config.jwt.secret, {
    subject: user.id,
    expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });
}

export function verifyToken(token: string): AuthUser | null {
  try {
    const p = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (!p.sub || !p.role || !ROLES.includes(p.role as Role)) return null;
    return { id: p.sub, role: p.role as Role };
  } catch {
    return null;
  }
}

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return null;
}

/** Standard header auth. */
export function authenticate(req: Request, _res: Response, next: NextFunction) {
  const token = bearer(req);
  if (!token) return next(Errors.unauthenticated('Missing Bearer token'));
  const user = verifyToken(token);
  if (!user) return next(Errors.unauthenticated('Invalid or expired token'));
  req.user = user;
  next();
}

/**
 * Auth for SSE: browsers' EventSource cannot set headers, so the token may also be
 * passed as ?token=. Header takes precedence.
 */
export function authenticateStream(req: Request, _res: Response, next: NextFunction) {
  const token = bearer(req) ?? (typeof req.query.token === 'string' ? req.query.token : null);
  if (!token) return next(Errors.unauthenticated('Missing token (Bearer header or ?token=)'));
  const user = verifyToken(token);
  if (!user) return next(Errors.unauthenticated('Invalid or expired token'));
  req.user = user;
  next();
}

export const authorize =
  (...roles: Role[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(Errors.unauthenticated());
    if (!roles.includes(req.user.role)) return next(Errors.forbidden(`Requires role: ${roles.join(' or ')}`));
    next();
  };
