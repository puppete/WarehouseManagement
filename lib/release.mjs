// Keep this number unchanged while old and new clients can use the same API.
// It is a code contract, not a deploy-time environment setting.
export const API_COMPATIBILITY = 1;

/** The HTML and version endpoint must identify the process that served them. */
export function getReleaseInfo(env = process.env) {
  const value = env.RELEASE_ID?.trim();
  return {
    releaseId: value && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : 'development',
    apiCompatibility: API_COMPATIBILITY,
  };
}
