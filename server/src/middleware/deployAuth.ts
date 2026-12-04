import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Gate for endpoints that spend the server's own funds (contract deployment
 * from FUNDER_PRIVATE_KEY). The caller must present DEPLOY_API_KEY either as
 * `Authorization: Bearer <key>` or `X-API-Key: <key>`. When DEPLOY_API_KEY is
 * unset the endpoint is disabled rather than open.
 */
export function requireDeployKey(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.DEPLOY_API_KEY;
  if (!expected) {
    return res.status(503).json({
      success: false,
      error: 'Deployment service not configured. Set DEPLOY_API_KEY or deploy from your own wallet.'
    });
  }

  const auth = req.header('authorization');
  const presented = auth?.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : req.header('x-api-key') ?? '';

  if (!presented || !timingSafeEqual(digest(presented), digest(expected))) {
    return res.status(401).json({ success: false, error: 'Missing or invalid API key' });
  }
  next();
}
