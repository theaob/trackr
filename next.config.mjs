import { execSync } from "child_process";
import fs from "fs";
import path from "path";
import crypto from "crypto";

const packageJson = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")
);

function resolveCommit() {
  const envCommit =
    process.env.GIT_COMMIT ||
    process.env.NEXT_PUBLIC_GIT_COMMIT ||
    process.env.GITHUB_SHA ||
    process.env.VERCEL_GIT_COMMIT_SHA;

  if (envCommit) {
    return envCommit.slice(0, 7);
  }

  try {
    return execSync("git rev-parse --short HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    // If build-info.json exists, use it
    try {
      const info = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "build-info.json"), "utf8")
      );
      if (info.commitHash) return String(info.commitHash).slice(0, 7);
    } catch {}

    // Deterministic fallback from version rather than static string
    return crypto
      .createHash("sha256")
      .update(packageJson.version || "0.0.0")
      .digest("hex")
      .slice(0, 7);
  }
}

const commitHash = resolveCommit();

try {
  const buildInfo = {
    version: packageJson.version,
    commitHash,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(process.cwd(), "build-info.json"),
    JSON.stringify(buildInfo, null, 2) + "\n"
  );
} catch {}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // With experimental.agentUpgrade: or `next dev` writes an AGENTS.md into the repository.
  agentRules: false,
  // This machine's own data (session secret, uploads, backups) isn't part of the app.
  outputFileTracingExcludes: { "/**": ["./data/**", "./data/.*", "./e2e-data/**", "./e2e-data/.*", "./prisma/*.db", "./.env*"] },
  reactStrictMode: false, // helps with @hello-pangea/dnd animations in development
  env: {
    GIT_COMMIT: commitHash,
    NEXT_PUBLIC_GIT_COMMIT: commitHash,
  },
  // Tamam never uses next/image. Leaving the optimizer on only exposes
  // /_next/image, which has had serious advisories of its own.
  images: { unoptimized: true },
  // Uploads go through a server action, and Next refuses anything over 1 MB unless told otherwise.
  // The 25 MB a file may be (MAX_ATTACHMENT_SIZE), and room for the form around it.
  experimental: { serverActions: { bodySizeLimit: "26mb" }, agentUpgrade: false },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Nothing legitimate frames Tamam; refusing it stops clickjacking.
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        source: "/fonts/:file*.woff2",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;
