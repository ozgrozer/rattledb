import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // rattledb-drizzle is linked from ../../packages during development (file: dependency);
  // let Turbopack resolve files outside this example's directory.
  turbopack: { root: path.resolve(__dirname, "../..") },
  transpilePackages: ["rattledb-drizzle"],
};

export default nextConfig;
