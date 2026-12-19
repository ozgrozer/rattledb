// Bundles the ESM build into a CommonJS entry (dist/index.cjs) for require() users.
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["drizzle-orm", "drizzle-orm/*"],
  sourcemap: true,
});
