// URLs derived from .env, shared by the tasks, doctor and the e2e checks.

/** Public HTTPS origin of a hosted install: https://<domain>[:<OVERLEAF_HTTPS_PORT>]. */
export function publicOrigin(env: Record<string, string | undefined>): string {
  const port = env.OVERLEAF_HTTPS_PORT;
  return `https://${env.OVERLEAF_DOMAIN ?? "localhost"}${port && port !== "443" ? `:${port}` : ""}`;
}

/** Overleaf on the host's loopback (bound to 127.0.0.1:OVERLEAF_PORT in every mode). */
export const localOrigin = (env: Record<string, string | undefined>) => `http://127.0.0.1:${env.OVERLEAF_PORT ?? "8600"}`;

/** `***` plus the last 4 characters: enough to tell tokens apart in a CI log. */
export const maskSecret = (s: string | undefined) => (s ? `***${s.slice(-4)}` : "");

/** Validates a TCP port flag value; returns an error message or null. */
export function badPort(name: string, v: string | undefined): string | null {
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? null : `--${name} must be a port number (1-65535), not ${v}`;
}
