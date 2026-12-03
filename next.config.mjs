const releaseId = process.env.RELEASE_ID || 'development';
if (!/^(?:[a-f0-9]{40}|local-[a-z0-9]+(?:-[a-z0-9]+)*|development)$/.test(releaseId) || releaseId.length > 100) {
  throw new Error('Invalid RELEASE_ID');
}
const versionedAssets = releaseId !== 'development';
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  ...(versionedAssets ? { assetPrefix: `/releases/${releaseId}`, deploymentId: releaseId } : {}),
  async rewrites() {
    // The production gateway retains older release assets; this fallback also
    // lets the compiled Node server serve its own assets during CI acceptance.
    return versionedAssets ? [{source:`/releases/${releaseId}/_next/static/:path*`,destination:'/_next/static/:path*'}] : [];
  },
  poweredByHeader: false,
  serverExternalPackages: ['pg'],
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'same-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ] }];
  },
};
export default nextConfig;
