import { readFile, stat } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { extname, resolve, sep } from 'node:path';

import { z } from 'zod';

const PRODUCTION_APP_ORIGIN = 'https://knowtis.app';
const PRODUCTION_PARENT_ORIGINS = [
  PRODUCTION_APP_ORIGIN,
  'capacitor://localhost',
];
const CSP_HEADER = 'content-security-policy';
const FRAME_ANCESTORS = 'frame-ancestors';
const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1'];
const NOT_FOUND_STATUS = 404;
const SERVER_ERROR_STATUS = 500;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const headerRulesSchema = z.object({
  headers: z.array(
    z.object({
      source: z.string(),
      headers: z.array(z.object({ key: z.string(), value: z.string() })),
    })
  ),
});

interface HeaderRule {
  matches: RegExp;
  headers: [string, string][];
}

export interface ArtifactSandboxServer {
  close: () => Promise<void>;
}

export interface ArtifactSandboxServerOptions {
  /** The built sandbox, `dist/apps/artifact-sandbox`. */
  root: string;
  /** `apps/artifact-sandbox/vercel.json`, whose header rules are served as they are. */
  vercelConfig: string;
  /** The app origin that replaces the production web app origin in every `frame-ancestors`. */
  appOrigin: string;
  port: number;
}

// Vercel sources are path-to-regexp patterns. The sandbox's are plain paths and
// `(...)` groups, which mean the same as a RegExp; a named parameter would not.
function sourcePattern(source: string): RegExp {
  if (/(?<!\?):[A-Za-z_]/.test(source)) {
    throw new Error(`Unsupported Vercel source pattern: ${source}`);
  }
  return new RegExp(`^${source}$`);
}

function withAppOrigin(csp: string, appOrigin: string): string {
  const directives = csp.split(';').map((directive) => directive.trim());
  const ancestors = directives.find((directive) =>
    directive.startsWith(`${FRAME_ANCESTORS} `)
  );
  const sources = ancestors?.split(/\s+/) ?? [];
  if (!PRODUCTION_PARENT_ORIGINS.every((origin) => sources.includes(origin))) {
    throw new Error(
      `Every sandbox CSP must allow ${PRODUCTION_PARENT_ORIGINS.join(' and ')} as ancestors: ${csp}`
    );
  }
  return directives
    .map((directive) =>
      directive === ancestors
        ? directive
            .split(/\s+/)
            .map((source) =>
              source === PRODUCTION_APP_ORIGIN ? appOrigin : source
            )
            .join(' ')
        : directive
    )
    .join('; ');
}

async function headerRules(
  vercelConfig: string,
  appOrigin: string
): Promise<HeaderRule[]> {
  const { headers } = headerRulesSchema.parse(
    JSON.parse(await readFile(vercelConfig, 'utf8'))
  );
  return headers.map(({ source, headers: rule }) => ({
    matches: sourcePattern(source),
    headers: rule.map(({ key, value }) => [
      key,
      key.toLowerCase() === CSP_HEADER
        ? withAppOrigin(value, appOrigin)
        : value,
    ]),
  }));
}

function headersFor(rules: HeaderRule[], path: string): [string, string][] {
  const headers = rules
    .filter(({ matches }) => matches.test(path))
    .flatMap((rule) => rule.headers);
  const keys = headers.map(([key]) => key.toLowerCase());
  if (new Set(keys).size !== keys.length) {
    throw new Error(`Two sandbox header rules set the same header on ${path}`);
  }
  return headers;
}

async function servedFile(root: string, path: string): Promise<string | null> {
  const file = resolve(root, `.${decodeURIComponent(path)}`);
  if (!file.startsWith(`${root}${sep}`)) {
    return null;
  }
  const found = await stat(file).catch(() => null);
  return found?.isFile() ? file : null;
}

function listen(listener: RequestListener, port: number, host: string) {
  return new Promise<Server>((done, reject) => {
    const server = createServer(listener);
    server.once('error', reject);
    server.listen(port, host, () => done(server));
  });
}

/**
 * Serves the built sandbox on `localhost` with the headers its Vercel project sends, so a test
 * sees the same CSPs a browser gets in production; `nx serve` and `nx preview` send none.
 */
export async function serveArtifactSandbox({
  root,
  vercelConfig,
  appOrigin,
  port,
}: ArtifactSandboxServerOptions): Promise<ArtifactSandboxServer> {
  const rules = await headerRules(vercelConfig, appOrigin);
  const respond = async (
    path: string,
    response: Parameters<RequestListener>[1]
  ) => {
    for (const [key, value] of headersFor(rules, path)) {
      response.setHeader(key, value);
    }
    const file = await servedFile(root, path);
    if (file === null) {
      response.writeHead(NOT_FOUND_STATUS).end();
      return;
    }
    const body = await readFile(file);
    response
      .writeHead(200, {
        'content-type':
          CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
      })
      .end(body);
  };
  const listener: RequestListener = (request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    respond(pathname, response).catch((error: unknown) => {
      console.error('artifact sandbox server:', error);
      response.writeHead(SERVER_ERROR_STATUS).end();
    });
  };
  const servers = await Promise.all(
    LOOPBACK_ADDRESSES.map((host) => listen(listener, port, host))
  );
  return {
    close: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((done) => {
              server.closeAllConnections();
              server.close(() => done());
            })
        )
      );
    },
  };
}
