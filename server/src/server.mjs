import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { loadConfig } from "./config.mjs";
import { createDatabase } from "./database.mjs";
import { createLocalApi } from "./localApi.mjs";
import { createRealtimeHub } from "./realtime.mjs";
import { errorLogService } from "./services/errorLogService.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ALLOWED_STATIC_EXTS = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"]
]);

export function createHttpServer({ database, realtime = createRealtimeHub(), startedAt = Date.now(), tls = null }) {
  const api = createLocalApi(database, { realtime });
  const handler = async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
    response.setHeader("Cache-Control", "no-store");
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health/live") {
      return sendJson(response, 200, {status:"ok",service:"anchor-lan",mode:"local-only",uptimeSeconds:Math.floor((Date.now()-startedAt)/1000)});
    }
    if (request.method === "GET" && url.pathname === "/health/ready") {
      try {
        const ready = await database.ping();
        return sendJson(response, ready?200:503,{status:ready?"ready":"not_ready",checks:{postgres:ready},mode:"local-only"});
      } catch {
        return sendJson(response,503,{status:"not_ready",checks:{postgres:false},mode:"local-only"});
      }
    }
    if (request.method === "GET" && url.pathname === "/health/compatibility") {
      let schemaVersion = null;
      try {
        const r = await database.query("SELECT version FROM anchor_schema_migrations ORDER BY version DESC LIMIT 1");
        schemaVersion = r.rows?.[0]?.version || null;
      } catch {}
      return sendJson(response, 200, {
        serverVersion: "0.1.0",
        schemaVersion,
        minAgentVersion: "1.0.0",
        minClientVersion: "1.0.0",
        host: process.env.HOST || "127.0.0.1",
        port: Number(process.env.PORT || 4100)
      });
    }
    const staticFiles = {
      "/": ["../public/index.html", "text/html; charset=utf-8"],
      "/lan": ["../public/index.html", "text/html; charset=utf-8"],
      "/lan/": ["../public/index.html", "text/html; charset=utf-8"],
      "/lan/app.js": ["../public/app.js", "text/javascript; charset=utf-8"],
      "/lan/styles.css": ["../public/styles.css", "text/css; charset=utf-8"],
      "/captain": ["../captain/index.html", "text/html; charset=utf-8"],
      "/captain/": ["../captain/index.html", "text/html; charset=utf-8"],
      "/captain/app.js": ["../captain/app.js", "text/javascript; charset=utf-8"],
      "/captain/styles.css": ["../captain/styles.css", "text/css; charset=utf-8"],
      "/captain/manifest.webmanifest": ["../captain/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
      "/captain/icon.svg": ["../captain/icon.svg", "image/svg+xml; charset=utf-8"],
      "/printers": ["../printers/index.html", "text/html; charset=utf-8"],
      "/printers/": ["../printers/index.html", "text/html; charset=utf-8"],
      "/printers/app.js": ["../printers/app.js", "text/javascript; charset=utf-8"],
      "/printers/styles.css": ["../printers/styles.css", "text/css; charset=utf-8"],
      "/sync": ["../sync/index.html", "text/html; charset=utf-8"],
      "/sync/": ["../sync/index.html", "text/html; charset=utf-8"],
      "/sync/app.js": ["../sync/app.js", "text/javascript; charset=utf-8"],
      "/sync/styles.css": ["../sync/styles.css", "text/css; charset=utf-8"],
      "/logs": ["../logs/index.html", "text/html; charset=utf-8"],
      "/logs/": ["../logs/index.html", "text/html; charset=utf-8"],
      "/logs/app.js": ["../logs/app.js", "text/javascript; charset=utf-8"],
      "/logs/styles.css": ["../sync/styles.css", "text/css; charset=utf-8"]
    };
    if (request.method === "GET" && url.pathname === "/favicon.ico") {
      response.writeHead(204, { "Cache-Control": "public, max-age=86400" });
      return response.end();
    }
    if (request.method === "GET" && staticFiles[url.pathname]) {
      try {
        const [relativePath, contentType] = staticFiles[url.pathname];
        const body = await readFile(new URL(relativePath, import.meta.url));
        response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
        return response.end(body);
      } catch (error) {
        console.error("[anchor-lan] static asset read failed:", error.message);
        return sendJson(response, 500, { error: "STATIC_ASSET_ERROR" });
      }
    }
    if (request.method === "GET" && url.pathname === "/restaurantos/frontend/config/runtime-env.js") {
      const body = `window.__APP_ENV__ = window.__APP_ENV__ || {};\nObject.assign(window.__APP_ENV__, ${JSON.stringify({ AUTH_MODE: "server", LAN_MODE: "true" })});\n`;
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return response.end(body);
    }
    if (request.method === "GET" && url.pathname === "/sw.js") {
      // In LAN mode, never serve stale JS module caches via Service Worker;
      // unregister any prior PWA shell worker and clear old caches on reload.
      const body = [
        "self.addEventListener('install', () => self.skipWaiting());",
        "self.addEventListener('activate', (e) => {",
        "  e.waitUntil(",
        "    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))",
        "      .then(() => self.registration.unregister())",
        "      .then(() => self.clients.matchAll())",
        "      .then((clients) => clients.forEach((c) => c.navigate(c.url)))",
        "  );",
        "});"
      ].join("\n");
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return response.end(body);
    }
    if (request.method === "GET" && (url.pathname === "/app" || url.pathname === "/app/" || url.pathname === "/index.html" || url.pathname === "/app.webmanifest" || url.pathname.startsWith("/restaurantos/") || url.pathname.startsWith("/businessos/"))) {
      const rel = (url.pathname === "/app" || url.pathname === "/app/") ? "index.html" : url.pathname.replace(/^\/+/, "");
      const resolved = path.resolve(REPO_ROOT, rel);
      const ext = path.extname(resolved).toLowerCase();
      const contentType = ALLOWED_STATIC_EXTS.get(ext);
      if (resolved.startsWith(REPO_ROOT + path.sep) && contentType) {
        try {
          const body = await readFile(resolved);
          response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
          return response.end(body);
        } catch {
          return sendJson(response, 404, { error: "NOT_FOUND" });
        }
      }
    }
    if (url.pathname.startsWith("/api/")) {
      try { return await api.route(request,response,url); }
      catch(error) {
        const status=Number.isInteger(error.status)?error.status:500;
        if(status>=500) {
          console.error("[anchor-lan] request failed:",error);
          errorLogService.record({
            level:"ERROR", source:"SERVER", code:error.code||"INTERNAL_ERROR",
            message:error.message||"Internal server error",
            method:request.method, path:url.pathname, status, error
          });
        } else if(status===400||status===404||status===409) {
          errorLogService.record({
            level:"WARN", source:"SERVER", code:error.message||`HTTP_${status}`,
            message:`${request.method} ${url.pathname} -> ${status} ${error.message||""}`.trim(),
            method:request.method, path:url.pathname, status, error
          });
        }
        return sendJson(response,status,{error:status>=500?"INTERNAL_ERROR":error.message});
      }
    }
    return sendJson(response,404,{error:"NOT_FOUND"});
  };
  return tls ? https.createServer(tls, handler) : http.createServer(handler);
}
function sendJson(response,status,body){
  if(response.headersSent)return;
  response.writeHead(status,{"Content-Type":"application/json; charset=utf-8"});
  response.end(JSON.stringify(body));
}
async function main(){
  const config=loadConfig();
  const database=createDatabase(config.databaseUrl);
  await database.migrate();
  const tls=(config.tlsCertPath&&config.tlsKeyPath)
    ?{cert:await readFile(config.tlsCertPath),key:await readFile(config.tlsKeyPath)}
    :null;
  const scheme=tls?"https":"http";
  const server=createHttpServer({database,tls});
  server.listen(config.port,config.host,()=>{
    console.log(`[anchor-lan] listening on ${scheme}://${config.host}:${config.port}`);
    console.log("[anchor-lan] mode=local-only; Supabase integration is not loaded");
  });
  const shutdown=signal=>{
    console.log("[anchor-lan] received "+signal+"; shutting down");
    server.close(async()=>{await database.close();process.exit(0);});
    setTimeout(()=>process.exit(1),10000).unref();
  };
  process.on("unhandledRejection",(reason)=>{
    const err = reason instanceof Error ? reason : new Error(String(reason));
    errorLogService.record({ level:"ERROR", source:"PROCESS", code:"UNHANDLED_REJECTION", message:err.message, error:err });
  });
  process.on("uncaughtExceptionMonitor",(err)=>{
    errorLogService.record({ level:"ERROR", source:"PROCESS", code:"UNCAUGHT_EXCEPTION", message:err?.message||String(err), error:err });
  });
  process.on("SIGINT",()=>shutdown("SIGINT"));
  process.on("SIGTERM",()=>shutdown("SIGTERM"));
}
if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch(error=>{console.error("[anchor-lan] startup failed:",error.message);process.exitCode=1;});
}
