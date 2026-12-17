import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Required for a container build promoted unchanged between environments.
  output: 'standalone',
  // The shared packages are TypeScript source. Transpiling them here is what
  // lets Next resolve `.js` specifiers to `.ts` files inside the workspace,
  // exactly as tsx does for the worker and ingress.
  transpilePackages: ['@relay/core', '@relay/adapters'],
  // PDF page rendering uses pdfjs/WASM assets that must load from node_modules.
  serverExternalPackages: ['pdf-to-img', 'pdfjs-dist'],
  experimental: {
    externalDir: true,
    // Media travels through a server action from the composer. The image cap is
    // 8 MB; the YouTube POC video cap is 50 MB, so leave headroom for form data.
    serverActions: { bodySizeLimit: '60mb' },
  },
  typescript: {
    // A workspace build must not silently succeed with type errors.
    ignoreBuildErrors: false,
  },
};

export default nextConfig;
