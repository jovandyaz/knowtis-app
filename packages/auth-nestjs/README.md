# @jovandyaz/auth-nestjs

NestJS dynamic module wiring the auth use cases on top of [`@jovandyaz/auth/server`](../auth/README.md). The package owns the handlers, Passport strategies, guards, decorators and error mapping; the consuming app implements the port interfaces (repositories, token service, password hasher, email) and passes the classes to `AuthNestjsModule.registerAsync()`. Nx project name: `auth-nestjs`.

## Install

Published to GitHub Packages (`publishConfig.registry` in `package.json`):

```bash
pnpm add @jovandyaz/auth-nestjs --registry https://npm.pkg.github.com
```

Inside this monorepo, import through the `tsconfig.base.json` alias `@jovandyaz/auth-nestjs`.

## Peer dependencies

`@jovandyaz/auth`, `@nestjs/common ^11`, `@nestjs/core ^11`, `@nestjs/event-emitter ^3`, `@nestjs/jwt ^11`, `@nestjs/passport ^11`, `neverthrow ^8`, `passport-jwt ^4`, `passport-local ^1`, `rxjs ^7.8`, `express 5.2.1`.

## Exports

From `src/index.ts`:

- **Module:** `AuthNestjsModule.registerAsync(options: AuthModuleAsyncOptions)`. `AuthModuleAsyncOptions`: `useFactory` (returns `AuthSecretsOptions`, resolved at boot from the `inject` tokens), `inject?`, `imports?` (modules the port classes and the factory's `inject` tokens come from), and the port classes `userRepository`, `sessionRepository`, `tokenService`, `passwordHasher`, optional `emailService` (+ `useExistingEmailService` to bind with `useExisting`), `emailVerificationTokenRepository`, `passwordResetTokenRepository`. `AuthSecretsOptions`: `tokenConfig` (`TokenConfig`: `accessTokenSecret`, `refreshTokenSecret`, `accessTokenExpiresIn?` default `'15m'`, `refreshTokenExpiresIn?`, `additionalPublicKeys?` PEM keys for ES256 verification), `tokenHashKey` (32 bytes, base64).
- **Ports (consumer implements):** `UserRepository` (`UserEntity`, `CreateUserData`), `SessionRepository` (`SessionEntity`, `CreateSessionData`, `RotateSessionData`, `RotationOutcome`), `TokenService` (`JwtPayload`, `GenerateTokensOptions`), `PasswordHasher` (returns `Result<_, AuthDomainError>`, unlike the plain-promise hasher in `@jovandyaz/auth/server`), `EmailService`, `EmailVerificationTokenRepository` (`EmailVerificationTokenEntity`, `CreateEmailVerificationTokenData`), `PasswordResetTokenRepository` (`PasswordResetTokenEntity`, `CreatePasswordResetTokenData`).
- **DI tokens:** `USER_REPOSITORY`, `SESSION_REPOSITORY`, `TOKEN_SERVICE`, `PASSWORD_HASHER`, `TOKEN_HASHER`, `EMAIL_SERVICE`, `EMAIL_VERIFICATION_TOKEN_REPOSITORY`, `PASSWORD_RESET_TOKEN_REPOSITORY`, `AUTH_MODULE_OPTIONS` (the factory's resolved `AuthSecretsOptions`); JWT claim constants `JWT_ISSUER` (`knowtis-api`), `JWT_AUDIENCE_ACCESS` (`knowtis:access`), `JWT_AUDIENCE_REFRESH` (`knowtis:refresh`).
- **Services:** `TokenHasher` (built by the module from `tokenHashKey`; throws at construction if the key does not decode to 32 bytes), `createSessionWithTokens(deps, params)` (mints a token pair for a `familyId` and persists the session: `SESSION_EXPIRY_MS` on the web, the native idle and absolute lifetimes when `params.client` is `'native'`, the idle one alone for a native guest).
- **Handlers** (all return `Result<T, AuthDomainError>`): `LoginUserHandler` (`ValidateUserInput`, `ValidatedUser`, `LoginUserOutput`), `RegisterUserHandler` (`RegisterUserInput`, `RegisterUserOutput`), `RefreshTokensHandler`, `LogoutUserHandler`, `ForgotPasswordHandler` (`ForgotPasswordInput`), `ResetPasswordHandler` (`ResetPasswordInput`), `VerifyEmailHandler` (`VerifyEmailInput`), `VerifyEmailCodeHandler` (`VerifyEmailCodeInput`), `ResendVerificationHandler` (`ResendVerificationInput`).
- **Guards and decorators:** `JwtAuthGuard` (Passport `jwt`, honours `@Public()`), `LocalAuthGuard`, `@CurrentUser()`, `@Public()`, `IS_PUBLIC_KEY`. The module provides and exports the guards but does not register them as `APP_GUARD`; controllers opt in with `@UseGuards(JwtAuthGuard)`.
- **Strategies:** `JwtStrategy`, `LocalStrategy`.
- **HTTP:** `AUTH_ERROR_STATUS_MAP` (`AuthErrorCode` to `HttpStatus`).
- **Logging:** `AuthAuditListener` (`@OnEvent` handlers for every `AuthEventName`).

### SessionRepository contract

- `rotate(data)` must decide and write atomically, serialized with every other `rotate` and `deleteByFamilyId` of the same family. It returns `rotated` (the presented session was live), `grace` (rotated less than `graceMs` ago), `recovered` (rotated earlier, `recoverUnconfirmed` is set and no other session of the family was rotated since), `reused` or `missing`. On the last two it stored nothing and no session of the family is left: `reused` means it revoked the family, `missing` that the family was already gone. It must log a reuse before it revokes, so a failed revocation still leaves the signal.
- `createIfPasswordUnchanged(data, passwordHash)` stores the session only while the user still has that hash, and otherwise fails with `INVALID_CREDENTIALS`. The check must hold until the session is stored, and run again after any wait for a concurrent password change (in Postgres, `FOR SHARE` on the user row; `FOR KEY SHARE` does not re-check), so the `deleteAllByUserId` that follows the change sees the session. `LoginUserHandler.login` uses it with the hash `validateCredentials` verified, which it keeps to itself: pass `login` the very object `validateCredentials` returned, because a copy is refused.
- `deleteByFamilyId` returns whether it deleted a session. Revocations, the one `rotate` runs on a reused token included, must wait for their locks or throw, never return with sessions left.
- `deleteAllByUserId` and `deleteAllByUserIdExceptFamily` must not miss the successor of a rotation in flight.
- `RefreshTokensHandler` sets `recoverUnconfirmed` only for tokens whose signed claims say `client: 'native'`. `LogoutUserHandler` verifies the token, deletes the whole family its signed `familyId` names, and emits `auth.logout` only when it deleted one. An invalid or expired token deletes nothing. `discard(refreshToken)` ends a session whose tokens were never handed out, without the event.
- `deleteExpired(now)` is housekeeping for the app to schedule; no handler calls it.

### JwtStrategy behaviour

Bearer tokens are verified by header `alg`: `HS256` against `accessTokenSecret`, `ES256` against the first entry of `additionalPublicKeys`; anything else is rejected. Tokens without a `source` claim are session tokens and must carry `iss === JWT_ISSUER`, `aud === JWT_AUDIENCE_ACCESS` and a string `familyId`, and `SessionRepository.hasLiveSessionForFamily(familyId)` must be true, so a logged-out family is refused immediately. Tokens with a `source` claim (MCP exchange, OAuth) skip the session check; the app is expected to gate them separately. `validate()` returns a `RequestUser`.

## Usage

```ts
import { AuthNestjsModule } from '@jovandyaz/auth-nestjs';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// The consumer's @Injectable() implementations of the port interfaces.
declare class DrizzleUserRepository {}
declare class DrizzleSessionRepository {}
declare class JwtTokenService {}
declare class BcryptPasswordHasher {}

@Module({
  imports: [
    AuthNestjsModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        tokenConfig: {
          accessTokenSecret: config.getOrThrow<string>('JWT_SECRET'),
          refreshTokenSecret: config.getOrThrow<string>('JWT_REFRESH_SECRET'),
          accessTokenExpiresIn: '15m',
          refreshTokenExpiresIn: '7d',
        },
        tokenHashKey: config.getOrThrow<string>('TOKEN_HASH_KEY'),
      }),
      userRepository: DrizzleUserRepository,
      sessionRepository: DrizzleSessionRepository,
      tokenService: JwtTokenService,
      passwordHasher: BcryptPasswordHasher,
    }),
  ],
})
export class AuthModule {}
```

`ConfigService` here comes from a global `ConfigModule`; otherwise list its module in `imports`. The factory runs when the app boots, so a missing secret fails startup rather than module import. The full wiring used by the API, including `additionalPublicKeys` for MCP OAuth tokens and the optional email ports, is `apps/api/src/modules/auth/auth.module.ts`.

## Development

```bash
pnpm nx test auth-nestjs
pnpm nx lint auth-nestjs
```

Specs sit next to their sources and under `src/lib/**/__tests__/`.
