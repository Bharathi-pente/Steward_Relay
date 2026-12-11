import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Required for a container build promoted unchanged between environments.
  output: 'standalone',
  // The shared packages are TypeScript source. Transpiling them here is what
  // lets Next resolve `.js` specifiers to `.ts` files inside the workspace,
  // exactly as tsx does for the worker and ingress.
  transpilePackages: ['@relay/core', '@relay/adapters'],
  experimental: {
    externalDir: true,
    // Image posts travel through a server action from the composer; the default
    // 1 MB limit would reject ordinary photos. Matches the 8 MB adapter cap.
    serverActions: { bodySizeLimit: '9mb' },
  },
  typescript: {
    // A workspace build must not silently succeed with type errors.
    ignoreBuildErrors: false,
  },
};

export default nextConfig;
