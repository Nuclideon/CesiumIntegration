// Minimal static server with COOP/COEP for SharedArrayBuffer support.
//
// udSDK's worker uses SharedArrayBuffer, which the browser will only expose
// when the page is `crossOriginIsolated`. That requires:
//   Cross-Origin-Opener-Policy:   same-origin
//   Cross-Origin-Embedder-Policy: credentialless    (or require-corp)
//
// `credentialless` is the permissive variant: cross-origin no-credentials
// fetches (Cesium CDN, OSM tiles) work without those origins having to send
// CORP headers themselves. Supported in Chrome/Edge 96+ and Firefox 119+.
//
// Run with:  node serve.js   (defaults to port 8080)

const http = require("http");
const fs = require("fs");
const path = require("path");
const url = require("url");

const mimeTypes = {
  ".html": "text/html; charset=UTF-8",
  ".js": "application/javascript; charset=UTF-8",
  ".mjs": "application/javascript; charset=UTF-8",
  ".css": "text/css; charset=UTF-8",
  ".json": "application/json; charset=UTF-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=UTF-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8080;

const server = http.createServer((req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Cache-Control", "no-store");

  const parsed = url.parse(req.url);
  let pathname = decodeURIComponent(parsed.pathname || "/");
  // Block traversal outside ROOT.
  const safe = path.normalize(path.join(ROOT, pathname));
  if (!safe.startsWith(ROOT)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  fs.stat(safe, (err, stat) => {
    let file = safe;
    if (!err && stat.isDirectory()) {
      file = path.join(safe, "index.html");
    }
    fs.readFile(file, (err2, data) => {
      if (err2) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("404 Not Found: " + pathname);
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.setHeader("Content-Type", mimeTypes[ext] || "application/octet-stream");
      res.writeHead(200);
      res.end(data);
    });
  });
});

server.listen(PORT, () => {
  console.log(`Serving ${ROOT}`);
  console.log(`  http://localhost:${PORT}/demo.html`);
  console.log(`  COOP=same-origin  COEP=credentialless  (crossOriginIsolated)`);
});
