import {
  Injectable,
  UnsupportedMediaTypeException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';

const JSON_MEDIA_TYPE = 'application/json';

/**
 * Requires a declared JSON body type, for routes that write the refresh cookie.
 * SameSite does not protect them: a form on any site, or a bodyless fetch from
 * a sibling subdomain, can still replace or clear the cookie. Declaring JSON is
 * what forces a CORS preflight, which only the app's own origins pass.
 */
@Injectable()
export class JsonContentTypeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const contentType = context.switchToHttp().getRequest<Request>().headers[
      'content-type'
    ];
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== JSON_MEDIA_TYPE) {
      throw new UnsupportedMediaTypeException(
        `Content-Type must be ${JSON_MEDIA_TYPE}`
      );
    }
    return true;
  }
}
