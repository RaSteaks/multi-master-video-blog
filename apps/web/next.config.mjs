import path from "node:path";
import { fileURLToPath } from "node:url";
import profiles from "../../config/resource-profile.cjs";

const resources = profiles.resolveResourceProfile();
const webRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webRoot, "../..");
// The Markdown decoder's browser entry creates a DOM element at import time.
// The editor and its worker share a browser chunk, so use the package's DOM-free entry.
const entityDecoder = fileURLToPath(import.meta.resolve("decode-named-character-reference"));
const apiUrl = (process.env.API_INTERNAL_URL || "http://127.0.0.1:8060").replace(/\/$/, "");

const allowedDevOrigins = (process.env.NEXT_ALLOWED_DEV_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const directusUrl = (
  process.env.DIRECTUS_URL ||
  process.env.NEXT_PUBLIC_DIRECTUS_URL ||
  "http://127.0.0.1:8055"
).replace(/\/$/, "");

const directusAdminRoutes = [
  "admin",
  "server",
  "auth",
  "access",
  "users",
  "permissions",
  "roles",
  "policies",
  "collections",
  "fields",
  "relations",
  "items",
  "files",
  "folders",
  "assets",
  "utils",
  "extensions",
  "settings",
  "license",
  "flows",
  "notifications",
  "comments",
  "activity",
  "presets",
  "dashboards",
  "panels",
  "webhooks",
  "operations",
  "revisions",
  "versions",
  "shares",
  "translations",
  "graphql",
  "websocket"
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  turbopack: {
    resolveAlias: {
      "decode-named-character-reference": { browser: "./" + path.relative(webRoot, entityDecoder).split(path.sep).join("/") },
    },
  },
  webpack(config, { isServer }) {
    if (!isServer) config.resolve.alias["decode-named-character-reference$"] = entityDecoder;
    return config;
  },
  // Isolated browser fixtures must not share the running author's dev cache/lock.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // Old dev-route validators can still reference layouts removed before deployment.
  typescript: {
    tsconfigPath: process.env.NEXT_TSCONFIG_PATH ||
      (process.env.NODE_ENV === "production" ? "tsconfig.build.json" : "tsconfig.json")
  },
  reactStrictMode: true,
  // Standalone keeps the workspace layout so traced shared modules still resolve.
  ...(process.env.STANDALONE_BUILD === "true" ? { output: "standalone", outputFileTracingRoot: repoRoot } : {}),
  // Keep production builds reliable on the same low-memory hosts used for deployment.
  experimental: {
    agentUpgrade: "security",
    cpus: resources.buildWorkers,
    memoryBasedWorkersCount: !resources.enabled,
    // Development/direct-Next uploads must allow a 1 MiB chunk on very slow links.
    // Production Nginx routes /api directly; this matches the browser's chunk deadline.
    proxyTimeout: 300_000
  },
  ...(allowedDevOrigins.length > 0 ? { allowedDevOrigins } : {}),
  async headers() {
    // Forward the profile and manuscript before optional CMS data is ready.
    const rules = ["/", "/posts/:slug"].map(source => ({
      source, headers: [{ key: "X-Accel-Buffering", value: "no" }]
    }));
    if (process.env.NODE_ENV === "development") {
      // Dev stylesheets keep the same URL across edits.
      rules.push({ source: "/_next/static/chunks/:file(.*\\.css)", headers: [{ key: "Cache-Control", value: "no-store" }] });
    }
    return rules;
  },
  async rewrites() {
    return [
      // Standalone documentation bypasses the App Router layout and CMS reads.
      { source: "/support", destination: "/support/index.html" },
      ...directusAdminRoutes.map((route) => ({
        source: `/${route}/:path*`,
        destination: `${directusUrl}/${route}/:path*`
      })),
      {
        source: "/media/:path*",
        destination: `${apiUrl}/media/:path*`
      },
      {
        source: "/api/:path*",
        destination: `${apiUrl}/:path*`
      }
    ];
  }
};

export default nextConfig;
