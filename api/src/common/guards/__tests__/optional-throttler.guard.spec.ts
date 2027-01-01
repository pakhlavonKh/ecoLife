import { Controller, HttpCode, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { StrictThrottle } from '../../decorators/throttle-profiles.decorator';
import { TRUSTED_PROXIES } from '../../utils/client-address';
import { OptionalThrottlerGuard } from '../optional-throttler.guard';

@Controller('bookings')
class SiteController {
  @Post()
  @HttpCode(200)
  @StrictThrottle(2)
  create() {
    return {};
  }
}

@Controller('auth')
class LoginController {
  @Post('login')
  @HttpCode(200)
  @StrictThrottle(2)
  login() {
    return {};
  }
}

@Module({
  imports: [
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 120 }]),
  ],
  controllers: [SiteController, LoginController],
  providers: [{ provide: APP_GUARD, useClass: OptionalThrottlerGuard }],
})
class TestModule {}

// Documentation-only address ranges.
const NETLIFY = '203.0.113.10';
const KARIM = '198.51.100.1';
const LOLA = '198.51.100.2';

describe('rate limits per visitor', () => {
  let app: NestExpressApplication;
  const disabled = process.env.DISABLE_THROTTLE;

  beforeEach(async () => {
    delete process.env.DISABLE_THROTTLE;
    const moduleRef = await Test.createTestingModule({
      imports: [TestModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    app.set('trust proxy', TRUSTED_PROXIES);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    if (disabled !== undefined) {
      process.env.DISABLE_THROTTLE = disabled;
    }
  });

  /** nginx appends the address it sees to whatever the client has sent. */
  const call = async (
    path: string,
    seenByNginx: string,
    headers: Record<string, string> = {},
  ) => {
    const sent = headers['X-Forwarded-For'];
    const res = await request(app.getHttpServer())
      .post(path)
      .set({
        ...headers,
        'X-Forwarded-For': sent ? `${sent}, ${seenByNginx}` : seenByNginx,
      });
    return res;
  };
  const bookViaSite = (visitor: string) =>
    call('/bookings', NETLIFY, { 'X-Nf-Client-Connection-Ip': visitor });

  it('counts visitors of the site separately although Netlify is in between', async () => {
    expect((await bookViaSite(KARIM)).status).toBe(200);
    expect((await bookViaSite(KARIM)).status).toBe(200);
    expect((await bookViaSite(KARIM)).status).toBe(429);

    const other = await bookViaSite(LOLA);
    expect(other.status).toBe(200);
    expect(other.headers['x-ratelimit-limit']).toBe('2');
    expect(other.headers['x-ratelimit-remaining']).toBe('1');
  });

  it('counts staff by their own address, not by the nginx container', async () => {
    expect((await call('/auth/login', KARIM)).status).toBe(200);
    expect((await call('/auth/login', KARIM)).status).toBe(200);
    expect((await call('/auth/login', KARIM)).status).toBe(429);
    expect((await call('/auth/login', LOLA)).status).toBe(200);
  });

  it('gives no extra login attempts for made-up addresses in the headers', async () => {
    const attempt = (fake: string) =>
      call('/auth/login', KARIM, {
        'X-Nf-Client-Connection-Ip': fake,
        'X-Forwarded-For': fake,
      });
    expect((await attempt('192.0.2.1')).status).toBe(200);
    expect((await attempt('192.0.2.2')).status).toBe(200);
    expect((await attempt('192.0.2.3')).status).toBe(429);
  });

  it('stops a script that calls past Netlify with a new visitor address every time', async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= 21; i++) {
      const res = await call('/bookings', KARIM, {
        'X-Nf-Client-Connection-Ip': `192.0.2.${i}`,
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('does not let a blocked visitor use up the limit of the others', async () => {
    for (let i = 0; i < 30; i++) {
      await bookViaSite(KARIM);
    }
    expect((await bookViaSite(LOLA)).status).toBe(200);
  });

  it('ignores a visitor header that is not an address', async () => {
    const book = (value: string) =>
      call('/bookings', KARIM, { 'X-Nf-Client-Connection-Ip': value });
    expect((await book('a')).status).toBe(200);
    expect((await book('b')).status).toBe(200);
    expect((await book('c')).status).toBe(429);
  });
});
