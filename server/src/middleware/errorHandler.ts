/**
 * ✨ built by nich
 * 🌐 GitHub: github.com/Sperax
 * 💫 Embrace the bugs, they make you stronger 🦋
 */

import { type Request, type Response, type NextFunction } from 'express';
import { redactSecrets } from '../utils/redact.js';

interface HttpError extends Error {
  statusCode?: number;
}

export const errorHandler = (
  err: HttpError | Error | unknown,
  req: Request,
  res: Response,
  _next: NextFunction
) => {
  // Type-safe error handling
  const error = err instanceof Error ? err : new Error('Unknown error occurred');
  const statusCode = (err as HttpError)?.statusCode || 500;
  const message = redactSecrets(error.message || 'Internal server error');
  
  console.error('Error:', message);

  res.status(statusCode).json({
    success: false,
    error: message,
    // Security: Only expose stack traces when explicitly opted in, never by default
    ...(process.env.SHOW_STACK_TRACES === 'true' && { stack: error.stack && redactSecrets(error.stack) })
  });
};

export class AppError extends Error {
  statusCode: number;
  
  constructor(message: string, statusCode: number = 500) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'AppError';
  }
}
