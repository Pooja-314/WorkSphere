import type { NextConfig } from 'next';

const rawApiUpstream = process.env.API_UPSTREAM_URL?.trim().replace(/\/+$/, '');

if (rawApiUpstream && !/^https?:\/\//i.test(rawApiUpstream)) {
  throw new Error('API_UPSTREAM_URL must start with http:// or https://');
}

const nextConfig: NextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@worksphere/shared-types'],
  async rewrites() {
    if (!rawApiUpstream) {
      return [];
    }
    return [
      {
        source: '/api/:path*',
        destination: `${rawApiUpstream}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
