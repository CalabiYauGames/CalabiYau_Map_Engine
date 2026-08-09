import { createReadStream, existsSync, cpSync, mkdirSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const here = fileURLToPath(new URL(".", import.meta.url));
// The baked game-data libraries live outside the app, produced offline by the
// tools in ../../tools. They are static assets, not map data.
const GENERATED = resolve(here, "../generated");
// Only the map-independent libraries ship with the site; scene-v1 and the
// server catalog belonged to the old backend and are compiled in-browser now.
const PUBLISHED = ["items-v1.json", "assets-v1.json", "mesh-v1", "texture-v1"];

const CONTENT_TYPES: Record<string, string> = {
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".bin": "application/octet-stream",
};

/**
 * Serve `/artifacts/*` from `../generated` in dev and copy the published
 * libraries into `dist/artifacts` on build, so the pure-frontend app needs no
 * backend to reach its baked meshes, textures and item tables.
 */
function serveArtifacts(): Plugin {
  return {
    name: "map-engine-artifacts",
    configureServer(server) {
      server.middlewares.use("/artifacts", (request, response, next) => {
        const rawPath = (request.url ?? "/").split("?")[0];
        const relative = normalize(decodeURIComponent(rawPath)).replace(/^([/\\])+/, "");
        const filePath = join(GENERATED, relative);
        // Contain within GENERATED; reject any traversal outside it.
        if (!filePath.startsWith(GENERATED + sep) || !existsSync(filePath)) {
          next();
          return;
        }
        response.setHeader("Content-Type", CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream");
        response.setHeader("Cache-Control", "no-cache");
        createReadStream(filePath).pipe(response);
      });
    },
    closeBundle() {
      const outDir = resolve(here, "dist/artifacts");
      mkdirSync(outDir, { recursive: true });
      for (const name of PUBLISHED) {
        const from = join(GENERATED, name);
        if (existsSync(from)) cpSync(from, join(outDir, name), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), serveArtifacts()],
  // ugc.pack is the encrypted parser bundle, imported with `?url`.
  assetsInclude: ["**/*.pack"],
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  preview: { host: "127.0.0.1", port: 5173, strictPort: true },
});
