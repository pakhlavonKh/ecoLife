import { ExecutionContext, Injectable } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';
import type { Request } from 'express';
import { connectionAddress, siteVisitorAddress } from '../utils/client-address';

/**
 * Visitors of the site share the addresses of its proxy, so one connection address may
 * use this many times the limit of a single visitor.
 */
const CONNECTION_LIMIT_FACTOR = 10;

/**
 * Production throttle guard that can be disabled for e2e (DISABLE_THROTTLE=true).
 * Needed so the concurrency gate can fire 20 parallel booking requests.
 *
 * The limit of a route is counted per visitor, never for everybody together: otherwise
 * a few guests (or one script) would close the site and the login for all others.
 */
@Injectable()
export class OptionalThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (process.env.DISABLE_THROTTLE === 'true') {
      return true;
    }
    return super.canActivate(context);
  }

  protected async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    const req = this.getRequestResponse(props.context).req as Request;
    // Staff open the admin panel directly: a visitor header there can only be forged.
    const visitor = this.isStaffRoute(props.context)
      ? (req.ip ?? 'unknown')
      : siteVisitorAddress(req);

    await super.handleRequest({
      ...props,
      getTracker: () => `visitor:${visitor}`,
    });
    // Counted second, so a visitor who is already blocked does not use up the limit of
    // the others. Its numbers stay out of the X-RateLimit headers.
    return super.handleRequest({
      ...props,
      limit: props.limit * CONNECTION_LIMIT_FACTOR,
      throttler: { ...props.throttler, setHeaders: false },
      getTracker: () => `connection:${connectionAddress(req)}`,
    });
  }

  private isStaffRoute(context: ExecutionContext): boolean {
    const path: unknown = this.reflector.get(PATH_METADATA, context.getClass());
    return /^(admin|auth)(\/|$)/.test(String(path));
  }
}
