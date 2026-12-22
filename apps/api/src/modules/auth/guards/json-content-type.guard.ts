import {
  Injectable,
  UnsupportedMediaTypeException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';

const JSON_MEDIA_TYPE = 'application/json';

/**
 * Refuses HTML form posts, for routes that write the refresh cookie. SameSite
 * only limits when a browser sends a cookie, so a form on any site can still
 * replace or clear it, even on a route that ignores its body. A form always
 * declares its content type and cannot declare JSON.
 */
@Injectable()
export class JsonContentTypeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const contentType = context.switchToHttp().getRequest<Request>().headers[
      'content-type'
    ];
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== undefined && mediaType !== JSON_MEDIA_TYPE) {
      throw new UnsupportedMediaTypeException(
        `Content-Type must be ${JSON_MEDIA_TYPE}`
      );
    }
    return true;
  }
}
