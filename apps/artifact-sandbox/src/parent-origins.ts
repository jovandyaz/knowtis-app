const LOCAL_NOTES_ORIGIN = 'http://localhost:4200';
const CAPACITOR_IOS_ORIGIN = 'capacitor://localhost';
const WEB_PROTOCOLS: readonly string[] = ['http:', 'https:'];

function toExactOrigin(candidate: string): string {
  if (candidate === CAPACITOR_IOS_ORIGIN) {
    return candidate;
  }
  const invalid = new Error(
    `VITE_ARTIFACT_PARENT_ORIGINS: "${candidate}" is neither an exact http(s) origin such as https://knowtis.app nor ${CAPACITOR_IOS_ORIGIN}`
  );
  if (!URL.canParse(candidate)) {
    throw invalid;
  }
  const url = new URL(candidate);
  if (
    url.origin !== candidate ||
    !WEB_PROTOCOLS.includes(url.protocol) ||
    url.hostname.includes('*')
  ) {
    throw invalid;
  }
  return candidate;
}

interface ParentOriginsOptions {
  /** A Vercel build (`VERCEL=1`), which deploys the shim and so may not fall back to localhost. */
  readonly vercelBuild?: boolean;
}

/**
 * The app origins allowed to connect, each once, from the comma-separated build variable. Unset
 * means local development against the notes dev server, except in a Vercel build, where it fails
 * like anything that is not an exact origin.
 */
export function parseParentOrigins(
  raw: string | undefined,
  { vercelBuild = false }: ParentOriginsOptions = {}
): string[] {
  if (!raw?.trim() && vercelBuild) {
    throw new Error(
      `VITE_ARTIFACT_PARENT_ORIGINS must be set for a Vercel build, for example https://knowtis.app; unset, the shim would accept only ${LOCAL_NOTES_ORIGIN}`
    );
  }
  const list = raw?.trim() ? raw : LOCAL_NOTES_ORIGIN;
  const origins = [
    ...new Set(
      list
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '')
        .map(toExactOrigin)
    ),
  ];
  if (origins.length === 0) {
    throw new Error(`VITE_ARTIFACT_PARENT_ORIGINS: "${list}" lists no origin`);
  }
  return origins;
}
