import {
  AUTH_ERROR_STATUS_MAP,
  CurrentUser,
  JwtAuthGuard,
  LocalAuthGuard,
  LoginUserHandler,
  LogoutUserHandler,
  Public,
  RefreshTokensHandler,
  RegisterUserHandler,
} from '@jovandyaz/auth-nestjs';
import type { RequestUser, SessionContext } from '@jovandyaz/auth/server';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Logger,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { stackOf } from '../../core/errors/stack-of';
import { unwrapOrThrow } from '../../core/http/unwrap-or-throw';
import { AnonymousAuthService } from './application/services/anonymous-auth.service';
import {
  AnonymousSessionDto,
  LoginDto,
  RefreshTokenDto,
  RegisterDto,
} from './dto/auth.dto';
import { DrizzleAnonymousDataMigrationRepository } from './infrastructure/persistence/drizzle-anonymous-data-migration.repository';
import {
  clearLegacyHostOnlyCookie,
  clearRefreshTokenCookie,
  deriveCookieDomain,
  resolveRefreshCookieName,
  setRefreshTokenCookie,
  type CookieConfig,
} from './utils/cookie.utils';
import {
  NATIVE_CLIENT_HEADER,
  resolveNativePlatform,
} from './utils/native-client';

const NATIVE_SESSION = { client: 'native' } as const satisfies Pick<
  SessionContext,
  'client'
>;

function isNativeClient(
  origin: string | undefined,
  clientHeader: string | undefined
): boolean {
  return resolveNativePlatform(origin, clientHeader) !== null;
}

@ApiTags('Authentication')
@Controller('auth')
@UseGuards(JwtAuthGuard)
export class AuthSessionController {
  private readonly logger = new Logger(AuthSessionController.name);
  private readonly secure: boolean;
  private readonly cookieDomain: string | undefined;
  private readonly backofficeUrl: string | undefined;

  constructor(
    private readonly registerHandler: RegisterUserHandler,
    private readonly loginHandler: LoginUserHandler,
    private readonly refreshHandler: RefreshTokensHandler,
    private readonly logoutHandler: LogoutUserHandler,
    private readonly anonymousAuthService: AnonymousAuthService,
    private readonly anonymousDataMigration: DrizzleAnonymousDataMigrationRepository,
    configService: ConfigService
  ) {
    const isProduction = configService.get('NODE_ENV') === 'production';
    const frontendUrl = configService.get<string>('FRONTEND_URL') ?? '';

    this.secure = isProduction;
    this.cookieDomain = isProduction
      ? deriveCookieDomain(frontendUrl)
      : undefined;
    this.backofficeUrl = configService.get<string>('BACKOFFICE_URL');
  }

  private cookieConfigFor(origin: string | undefined): CookieConfig {
    return {
      secure: this.secure,
      domain: this.cookieDomain,
      name: resolveRefreshCookieName(origin, this.backofficeUrl),
    };
  }

  @ApiOperation({ summary: 'Create an anonymous session' })
  @ApiResponse({ status: 201, description: 'Anonymous session created' })
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @Post('anonymous')
  @HttpCode(HttpStatus.CREATED)
  async createAnonymousSession(
    @Body() dto: AnonymousSessionDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('origin') origin?: string,
    @Headers(NATIVE_CLIENT_HEADER) clientHeader?: string
  ) {
    if (isNativeClient(origin, clientHeader)) {
      const session = await this.anonymousAuthService.createAnonymousSession(
        dto.anonymousToken,
        NATIVE_SESSION
      );
      return {
        user: session.user,
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
      };
    }

    const session = await this.anonymousAuthService.createAnonymousSession(
      dto.anonymousToken
    );

    const cookieConfig = this.cookieConfigFor(origin);
    clearLegacyHostOnlyCookie(res, cookieConfig);
    setRefreshTokenCookie(res, session.refreshToken, cookieConfig);

    return { user: session.user, accessToken: session.accessToken };
  }

  @ApiOperation({ summary: 'Login with email and password' })
  @ApiResponse({ status: 200, description: 'Login successful, returns tokens' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiResponse({ status: 503, description: 'Guest data could not be moved' })
  @Public()
  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @UseGuards(LocalAuthGuard)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @CurrentUser() user: RequestUser,
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('user-agent') userAgent?: string,
    @Ip() ipAddress?: string,
    @Headers('origin') origin?: string,
    @Headers(NATIVE_CLIENT_HEADER) clientHeader?: string
  ) {
    const isNative = isNativeClient(origin, clientHeader);
    // Before the session opens, so a failed move refuses the login instead of
    // leaving a client that has already dropped the guest's credential.
    await this.migrateGuest(dto, user.id);

    const result = await this.loginHandler.login(
      {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl ?? null,
      },
      { userAgent, ipAddress, ...(isNative && NATIVE_SESSION) }
    );

    const data = unwrapOrThrow(result, AUTH_ERROR_STATUS_MAP);

    return this.respondWithTokens(res, data, origin, isNative);
  }

  @ApiOperation({ summary: 'Register a new user account' })
  @ApiResponse({ status: 201, description: 'User registered successfully' })
  @ApiResponse({ status: 409, description: 'Email already registered' })
  @ApiResponse({
    status: 503,
    description: 'Account created, but guest data could not be moved',
  })
  @Public()
  @Throttle({ default: { limit: 3, ttl: 900000 } })
  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('user-agent') userAgent?: string,
    @Ip() ipAddress?: string,
    @Headers('origin') origin?: string,
    @Headers(NATIVE_CLIENT_HEADER) clientHeader?: string
  ) {
    const isNative = isNativeClient(origin, clientHeader);
    const result = await this.registerHandler.execute(dto, {
      userAgent,
      ipAddress,
      ...(isNative && NATIVE_SESSION),
    });
    const data = unwrapOrThrow(result, AUTH_ERROR_STATUS_MAP);

    try {
      await this.migrateGuest(dto, data.user.id);
    } catch (error) {
      await this.discardSession(data.tokens.refreshToken);
      throw error;
    }

    return this.respondWithTokens(res, data, origin, isNative);
  }

  @ApiOperation({ summary: 'Refresh access token' })
  @ApiResponse({ status: 200, description: 'New tokens generated' })
  @ApiResponse({ status: 401, description: 'Invalid refresh token' })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Body() dto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('origin') origin?: string,
    @Headers(NATIVE_CLIENT_HEADER) clientHeader?: string
  ) {
    if (isNativeClient(origin, clientHeader)) {
      return this.refreshNative(dto.refreshToken);
    }

    const cookieConfig = this.cookieConfigFor(origin);
    const refreshToken = this.extractRefreshToken(req, dto, cookieConfig.name);

    if (!refreshToken) {
      throw new BadRequestException('Refresh token is required');
    }

    // Drop any stale host-only cookie up front so a reuse error (which throws
    // below) still heals a browser that is sending a duplicate refresh cookie.
    clearLegacyHostOnlyCookie(res, cookieConfig);

    const result = await this.refreshHandler.execute(refreshToken);
    const data = unwrapOrThrow(result, AUTH_ERROR_STATUS_MAP);

    setRefreshTokenCookie(res, data.refreshToken, cookieConfig);

    return { accessToken: data.accessToken };
  }

  @ApiOperation({ summary: 'Logout user and invalidate session' })
  @ApiResponse({ status: 204, description: 'Logout successful' })
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() req: Request,
    @Body() body: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('origin') origin?: string,
    @Headers(NATIVE_CLIENT_HEADER) clientHeader?: string
  ) {
    if (isNativeClient(origin, clientHeader)) {
      await this.revokeSession(body.refreshToken);
      return;
    }

    const cookieConfig = this.cookieConfigFor(origin);
    const refreshToken = this.extractRefreshToken(req, body, cookieConfig.name);

    await this.revokeSession(refreshToken);

    clearLegacyHostOnlyCookie(res, cookieConfig);
    clearRefreshTokenCookie(res, cookieConfig);
  }

  private async refreshNative(refreshToken: string | undefined) {
    if (!refreshToken) {
      throw new BadRequestException('Refresh token is required');
    }

    const result = await this.refreshHandler.execute(refreshToken);
    const data = unwrapOrThrow(result, AUTH_ERROR_STATUS_MAP);

    return { accessToken: data.accessToken, refreshToken: data.refreshToken };
  }

  private async revokeSession(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) {
      return;
    }

    const result = await this.logoutHandler.execute(refreshToken);
    unwrapOrThrow(result, AUTH_ERROR_STATUS_MAP);
  }

  private async discardSession(refreshToken: string): Promise<void> {
    try {
      await this.logoutHandler.discard(refreshToken);
    } catch (error) {
      this.logger.error('Unissued session not revoked', stackOf(error));
    }
  }

  private extractRefreshToken(
    req: Request,
    dto: RefreshTokenDto,
    cookieName: string
  ): string | undefined {
    return req.cookies?.[cookieName] ?? dto.refreshToken;
  }

  private async migrateGuest(
    guest: Pick<LoginDto, 'anonymousUserId' | 'anonymousToken'>,
    registeredUserId: string
  ): Promise<void> {
    if (!guest.anonymousUserId || !guest.anonymousToken) {
      return;
    }

    try {
      await this.verifyAndMigrateAnonymousData(
        guest.anonymousUserId,
        guest.anonymousToken,
        registeredUserId
      );
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        this.logger.warn(`Guest data not moved: ${error.message}`);
        return;
      }
      this.logger.error('Guest data move failed', stackOf(error));
      throw new ServiceUnavailableException('Guest data could not be moved');
    }
  }

  private async verifyAndMigrateAnonymousData(
    anonymousUserId: string,
    anonymousToken: string,
    registeredUserId: string
  ): Promise<void> {
    const verified = await this.anonymousAuthService.verifyMigrationProof(
      anonymousToken,
      anonymousUserId
    );

    if (!verified) {
      throw new ForbiddenException(
        'Invalid anonymous token: cannot verify ownership of anonymous session'
      );
    }

    await this.anonymousDataMigration.migrateAnonymousData(
      anonymousUserId,
      registeredUserId
    );
  }

  private respondWithTokens(
    res: Response,
    data: {
      user: unknown;
      tokens: { accessToken: string; refreshToken: string };
    },
    origin: string | undefined,
    isNative: boolean
  ) {
    if (isNative) {
      return {
        user: data.user,
        tokens: {
          accessToken: data.tokens.accessToken,
          refreshToken: data.tokens.refreshToken,
        },
      };
    }

    const cookieConfig = this.cookieConfigFor(origin);
    clearLegacyHostOnlyCookie(res, cookieConfig);
    setRefreshTokenCookie(res, data.tokens.refreshToken, cookieConfig);
    return {
      user: data.user,
      tokens: { accessToken: data.tokens.accessToken },
    };
  }
}
