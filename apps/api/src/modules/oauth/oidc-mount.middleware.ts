import {
  UnsupportedMediaTypeException,
  type INestApplication,
} from '@nestjs/common';
import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { OAUTH_PROVIDER } from './oauth.tokens';
import type { OidcProviderHandle } from './oidc-provider.factory';

const OAUTH_PREFIX = '/oauth';
const WELL_KNOWN_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
]);

export function isOauthPath(path: string): boolean {
  return (
    path === OAUTH_PREFIX ||
    path.startsWith(`${OAUTH_PREFIX}/`) ||
    WELL_KNOWN_PATHS.has(path)
  );
}

/**
 * Forwards /oauth/* and the root well-knowns to oidc-provider. The mount
 * stays dormant only when the OIDC provider handle is null (the OAuth env is
 * unset); anything else not handled falls through to Nest's router.
 *
 * oidc-provider derives its mount prefix from originalUrl minus url, so the
 * /oauth prefix is stripped from url (and prepended to originalUrl for the
 * root well-knowns) — discovery then stays at the RFC 8414 root while every
 * rendered endpoint URL is absolute and /oauth-prefixed.
 */
export function createOidcMount(app: INestApplication): RequestHandler {
  const handle = app.get<OidcProviderHandle | null>(OAUTH_PROVIDER);
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!handle || !isOauthPath(req.path)) {
        return next();
      }
      if (req.path.startsWith(OAUTH_PREFIX)) {
        const stripped = req.url.slice(OAUTH_PREFIX.length);
        req.url = stripped.startsWith('/') ? stripped : `/${stripped}`;
      } else {
        req.originalUrl = `${OAUTH_PREFIX}${req.url}`;
      }
      handle.callback(req, res);
    } catch (error) {
      next(error);
    }
  };
}

// Content autosaves carry the note's CRDT state alongside its HTML, which
// roughly doubles the payload; express's 100kb default cut those off.
const JSON_BODY_LIMIT = '2mb';
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded';

/**
 * Parses only JSON because an HTML form on any site can post urlencoded here
 * without a CORS preflight. Refuses that type instead of leaving it unparsed,
 * or a route whose fields are all optional would accept it as an empty body.
 * Skips the oauth surfaces because oidc-provider reads the raw request stream
 * itself and a pre-parsed body breaks it.
 */
export function applyBodyParsersExcludingOauth(app: INestApplication): void {
  const jsonParser = express.json({ limit: JSON_BODY_LIMIT });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isOauthPath(req.path)) {
      return next();
    }
    if (req.is(FORM_MEDIA_TYPE)) {
      return next(
        new UnsupportedMediaTypeException(
          `${FORM_MEDIA_TYPE} bodies are not accepted`
        )
      );
    }
    return jsonParser(req, res, next);
  });
}
