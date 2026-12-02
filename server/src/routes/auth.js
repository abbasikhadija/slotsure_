import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import Redis from 'ioredis';
import { RedisStore } from 'rate-limit-redis';
import { promisify } from 'node:util';
import { createAuthService } from '../services/auth.js';
import { requireUser } from '../middleware/auth.js';

// express-rate-limit's default store keeps counters in this process's memory.
// That is per-instance: on Vercel, concurrent/serial invocations can land on
// different (or recycled) function instances, each with its own counter, so the
// configured limits are not actually enforced across the deployment. Set
// RATE_LIMIT_REDIS_URL to share counters through Redis (Upstash's Redis-protocol
// endpoint, or any other Redis-compatible service) instead; local/self-hosted
// deployments without it keep the previous in-memory behavior unchanged.
// The client is memoized in module scope so a warm serverless invocation reuses
// one connection rather than opening a new one per request.
let sharedRedisClient;
function redisStore(prefix) {
  sharedRedisClient ??= new Redis(process.env.RATE_LIMIT_REDIS_URL);
  return new RedisStore({
    prefix,
    sendCommand: (command, ...args) => sharedRedisClient.call(command, ...args),
  });
}

export function authRouter({ pool, generateToken, cookieName, cookieOptions }) {
  const router = Router();
  const service = createAuthService(pool);
  const limitOptions = {
    windowMs: 15 * 60 * 1000,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many attempts. Please try again in 15 minutes.',
      },
    },
  };
  const useRedis = Boolean(process.env.RATE_LIMIT_REDIS_URL);
  const loginLimit = rateLimit({
    ...limitOptions,
    limit: 10,
    skipSuccessfulRequests: true,
    ...(useRedis && { store: redisStore('slotsure-rl:login:') }),
  });
  const registerLimit = rateLimit({
    ...limitOptions,
    limit: 5,
    ...(useRedis && { store: redisStore('slotsure-rl:register:') }),
  });
  router.get('/csrf', async (req, res) => {
    const csrfToken = generateToken(req);
    await promisify(req.session.save).call(req.session);
    res.json({ csrfToken });
  });
  router.get('/me', requireUser(pool), (req, res) =>
    res.json({ user: req.user }),
  );
  router.post('/register', registerLimit, async (req, res) => {
    const user = await service.register(req.body);
    // Registration and login are separate: session-store failure cannot make a
    // successful account insert appear to have failed.
    res.status(201).json({ user });
  });
  router.post('/login', loginLimit, async (req, res) => {
    const user = await service.login(req.body);
    await promisify(req.session.regenerate).call(req.session);
    req.session.userId = user.id;
    const csrfToken = generateToken(req);
    await promisify(req.session.save).call(req.session);
    res.json({ user, csrfToken });
  });
  router.post('/logout', async (req, res) => {
    await promisify(req.session.destroy).call(req.session);
    res.clearCookie(cookieName, cookieOptions);
    res.json({ message: 'Signed out.' });
  });
  return router;
}
