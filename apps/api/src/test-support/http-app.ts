import { join } from 'node:path';

import { VersioningType, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { AcceptLanguageResolver, I18nModule } from 'nestjs-i18n';

export const testI18nModule = () =>
  I18nModule.forRoot({
    fallbackLanguage: 'en',
    loaderOptions: { path: join(__dirname, '../i18n/'), watch: false },
    resolvers: [AcceptLanguageResolver],
  });

/** The cookies and `/api/v1` routing `main.ts` sets up; filters, pipes and CORS stay with each spec. */
export function applyHttpConventions(app: INestApplication): void {
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
    prefix: 'v',
  });
}
