import { Router } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { Errors } from '../../common/errors';
import { authenticate } from '../../middleware/auth';
import { authLimiter } from '../../middleware/rateLimit';
import { User } from '../../models';
import { login, publicUser, register } from './auth.service';

export const authRouter = Router();

authRouter.post('/register', authLimiter, asyncHandler(async (req, res) => {
  res.status(201).json(await register(req.body));
}));

authRouter.post('/login', authLimiter, asyncHandler(async (req, res) => {
  res.json(await login(req.body));
}));

authRouter.get('/me', authenticate, asyncHandler(async (req, res) => {
  const u = await User.findById(req.user!.id);
  if (!u) throw Errors.notFound('User');
  res.json({ user: publicUser(u) });
}));
