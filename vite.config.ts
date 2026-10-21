// 中文：构建配置——开发时服务 generated/ 资产，构建时复制并审计产物。
import { createReadStream, existsSync, cpSync, mkdirSync, readdirSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const here = fileURLToPath(new URL(".", import.meta.url));
// 中文：离线烘焙产物目录，不是地图数据，所以不放在 src/ 下。
// The baked game-data libraries are produced offline by the tools in ../tools
// and written here by `python -m tools.map_baker`. They are static assets, not
// map data, so they live beside the app rather than in src/.
const GENERATED = resolve(here, "generated");
// Only the map-independent libraries ship with the site; scene-v1 and the
// server catalog belonged to the old backend and are compiled in-browser now.
const PUBLISHED = ["items-v1.json", "assets-v1.json", "mesh-v1", "texture-v1", "environment-v1", "icon-v1"];

const CONTENT_TYPES: Record<string, string> = {
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".bin": "application/octet-stream",
  ".png": "image/png",
};

/**
 * Serve `/artifacts/*` from `../generated` in dev and copy the published
 * libraries into `dist/artifacts` on build, so the pure-frontend app needs no
 * backend to reach its baked meshes, textures and item tables.
 */
// 中文：开发时提供 /artifacts，构建时复制库到 dist，无后端也能取到烘焙资源。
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
        // Closed with the response, not left to the collector. A client that
        // navigates away mid-download -- which a reload during the four-megabyte
        // environment payload does -- otherwise leaves the fd open, and on
        // Windows an open fd is enough to make the next bake's atomic rename
        // fail with EACCES on a file nothing appears to be using.
        const stream = createReadStream(filePath);
        response.on("close", () => stream.destroy());
        stream.pipe(response);
      });
    },
    closeBundle() {
      const outDir = resolve(here, "dist/artifacts");
      mkdirSync(outDir, { recursive: true });
      const missing: string[] = [];
      for (const name of PUBLISHED) {
        const from = join(GENERATED, name);
        if (existsSync(from)) cpSync(from, join(outDir, name), { recursive: true });
        else missing.push(name);
      }
      // A build is the last chance to notice an unbaked library: once it is a
      // dist, the only symptom is a viewer full of placeholder boxes.
      if (missing.length) {
        this.warn(`generated/ is missing ${missing.join(", ")} -- run \`python -m tools.map_baker\` and build again, or the site ships without them.`);
      }
    },
  };
}

/** Refuse a release that exposes the decrypted core or source maps. */
// 中文：构建审计——产物中禁止出现裸 .wasm 与 sourcemap。
function auditDistribution(): Plugin {
  return {
    name: "map-engine-protected-build-audit",
    enforce: "post",
    closeBundle() {
      const outDir = resolve(here, "dist");
      if (!existsSync(outDir)) return;
      const forbidden: string[] = [];
      const visit = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) visit(path);
          else if (entry.name.endsWith(".wasm") || entry.name.endsWith(".map")) forbidden.push(path);
        }
      };
      visit(outDir);
      if (forbidden.length) this.error(`protected build contains forbidden artifacts: ${forbidden.join(", ")}`);
    },
  };
}

/**
 * Vite watches its root, and chokidar follows junctions by default -- two of
 * which escape this repo. `.claude/worktrees/` holds git worktrees that link
 * out to `../paks` (~490k files) and `../Test_Maps`, so the watcher walked half
 * a million pak entries on boot: an *idle* dev server, no browser attached, sat
 * at 3 GB RSS and ~85% CPU with a quarter-million open handles, still climbing.
 * Pruning `.claude` and refusing to follow links keeps it near 200 MB.
 */
const WATCH = { ignored: ["**/.claude/**"], followSymlinks: false };
// 中文：忽略 .claude 且不跟随符号链接，避免监视器扫入十万级外部文件。

export default defineConfig({
  plugins: [react(), serveArtifacts(), auditDistribution()],
  // ugc.pack is the encrypted WASM core, imported with `?url`.
  // 中文：加密后的 WASM 核心以 URL 形式引入。
  assetsInclude: ["**/*.pack"],
  server: { host: "0.0.0.0", port: 5173, strictPort: true, watch: WATCH },
  preview: { host: "0.0.0.0", port: 5173, strictPort: true },
  build: { sourcemap: false },
});
