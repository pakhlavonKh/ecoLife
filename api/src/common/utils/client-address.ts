import { isIP } from 'node:net';
import type { Request } from 'express';

/**
 * Who is calling. In production a request comes through nginx, and a request of the
 * public site comes through Netlify before that:
 *   visitor → Netlify → nginx → API        staff → nginx → API
 */

/** Express "trust proxy": only hops inside the private network (nginx, Docker). */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

/** Netlify passes the address of the site's visitor in this header. */
const SITE_VISITOR_HEADER = 'x-nf-client-connection-ip';

/**
 * The address nginx saw. It cannot be forged, but all visitors of the site share the
 * few addresses of Netlify.
 */
export function connectionAddress(req: Request): string {
  return req.ips.at(-1) ?? req.ip ?? 'unknown';
}

/**
 * The address of one visitor of the site. Whoever calls the API past Netlify can
 * write anything into the header, so never rely on this address alone.
 */
export function siteVisitorAddress(req: Request): string {
  const visitor = req.get(SITE_VISITOR_HEADER)?.trim();
  return visitor && isIP(visitor) ? visitor : (req.ip ?? 'unknown');
}
