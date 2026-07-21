import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { bundleFormat, bundleVersion, maxUploadBytes, roomUploadQuotaBytes, version } from "./app-config.mjs";
import { applyAction, dice, stateForSession } from "./cloudflare/game-actions.mjs";
import { initialState, normalizeState } from "./cloudflare/initial-state.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(root, "public");
const dataDir = process.env.DATA_DIR || join(root, "data");
const uploadDir = join(dataDir, "uploads");
const port = Number(process.env.PORT || 3000);
mkdirSync(uploadDir, { recursive: true });

const settingsPath = join(dataDir, "server-settings.json");
let localSettings = {};
try {
  localSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
} catch {}
const dmKey = process.env.DM_KEY || localSettings.dmKey || "lantern";
const roomKey = process.env.ROOM_KEY || localSettings.roomKey || "lantern";

const db = new DatabaseSync(join(dataDir, "lantern-table.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS campaigns (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    password_secret TEXT NOT NULL,
    dm_secret TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS player_claims (
    campaign TEXT NOT NULL,
    actor TEXT NOT NULL,
    key_secret TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (campaign, actor)
  );
`);

const clients = new Map();
const sessions = new Map();
const loginFailures = new Map();
const sessionLifetime = 24 * 60 * 60 * 1000;
const sessionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) if (session.expiresAt <= now) sessions.delete(token);
  for (const [key, record] of loginFailures) if (now - record.startedAt > 10 * 60 * 1000) loginFailures.delete(key);
}, 30 * 60 * 1000);
sessionCleanup.unref();
const sseHeartbeat = setInterval(() => {
  for (const [campaign, group] of clients) {
    for (const client of group) {
      try { client.res.write(": heartbeat\n\n"); }
      catch { group.delete(client); }
    }
    if (!group.size) clients.delete(campaign);
  }
}, 20_000);
sseHeartbeat.unref();
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon"
};

function safeCampaign(value = "emberfall") {
  return String(value).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "emberfall";
}

function passwordSecret(value) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(String(value), salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(value, secret) {
  const [salt, stored] = String(secret || "").split(":");
  if (!salt || !stored) return false;
  const actual = scryptSync(String(value), salt, 32);
  const expected = Buffer.from(stored, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function roomRecord(id) {
  return db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
}

function createRoom(id, roomPassword, roomDmPassword) {
  if (roomRecord(id)) {
    const error = new Error("这个房间号已经存在");
    error.statusCode = 409;
    throw error;
  }
  if (String(roomPassword || "").length < 4 || String(roomDmPassword || "").length < 4) {
    const error = new Error("房间密码和 DM 密码至少需要 4 个字符");
    error.statusCode = 400;
    throw error;
  }
  db.prepare("INSERT INTO rooms (id, password_secret, dm_secret, created_at) VALUES (?, ?, ?, ?)").run(id, passwordSecret(roomPassword), passwordSecret(roomDmPassword), new Date().toISOString());
  getState(id);
  return roomRecord(id);
}

function ensureDefaultRoom() {
  if (!roomRecord("emberfall")) {
    db.prepare("INSERT INTO rooms (id, password_secret, dm_secret, created_at) VALUES (?, ?, ?, ?)").run("emberfall", passwordSecret(roomKey), passwordSecret(dmKey), new Date().toISOString());
  } else {
    db.prepare("UPDATE rooms SET password_secret = ?, dm_secret = ? WHERE id = ?").run(passwordSecret(roomKey), passwordSecret(dmKey), "emberfall");
  }
}

ensureDefaultRoom();


function getState(id) {
  const row = db.prepare("SELECT state FROM campaigns WHERE id = ?").get(id);
  if (row) return normalizeState(JSON.parse(row.state));
  const state = initialState(id);
  saveState(id, state);
  return state;
}

function saveState(id, state) {
  state.updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO campaigns (id, state, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
  `).run(id, JSON.stringify(state), state.updatedAt);
}

function exportBundle(id) {
  const state = getState(id);
  const urls = [...new Set([state.scene.mapUrl, ...state.tokens.map((token) => token.imageUrl), ...state.characters.map((character) => character.portraitUrl)].filter((url) => String(url || "").startsWith("/uploads/")))];
  const assets = urls.map((url) => {
    const filename = basename(url);
    const path = join(uploadDir, filename);
    if (!existsSync(path)) return null;
    const extension = extname(filename).toLowerCase();
    return { url, contentType: mime[extension] || "application/octet-stream", data: readFileSync(path).toString("base64") };
  }).filter(Boolean);
  return { format: bundleFormat, version: bundleVersion, exportedAt: new Date().toISOString(), state, assets };
}

function restoreBundle(id, imported) {
  const bundle = imported?.format === bundleFormat ? imported : { state: imported, assets: [] };
  if (!bundle.state || typeof bundle.state !== "object") throw new Error("备份文件缺少战役数据");
  const state = normalizeState(bundle.state);
  state.id = id;
  const replacements = new Map();
  for (const [index, asset] of (Array.isArray(bundle.assets) ? bundle.assets : []).slice(0, 80).entries()) {
    if (!/^image\/(png|jpeg|webp)$/.test(String(asset.contentType || ""))) continue;
    const extension = asset.contentType === "image/png" ? ".png" : asset.contentType === "image/webp" ? ".webp" : ".jpg";
    const filename = `${id}-restored-${Date.now()}-${index}${extension}`;
    const bytes = Buffer.from(String(asset.data || ""), "base64");
    if (!bytes.length || bytes.length > 6_000_000) continue;
    writeFileSync(join(uploadDir, filename), bytes);
    replacements.set(String(asset.url), `/uploads/${filename}`);
  }
  if (replacements.has(state.scene.mapUrl)) state.scene.mapUrl = replacements.get(state.scene.mapUrl);
  for (const token of state.tokens) if (replacements.has(token.imageUrl)) token.imageUrl = replacements.get(token.imageUrl);
  for (const character of state.characters) if (replacements.has(character.portraitUrl)) character.portraitUrl = replacements.get(character.portraitUrl);
  return state;
}

const securityHeaders = {
  "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-resource-policy": "same-origin"
};

function json(res, status, value, headers = {}) {
  res.writeHead(status, { ...securityHeaders, "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(value));
}

async function body(req, limit = 8_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("上传内容过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function emit(id, state) {
  for (const client of clients.get(id) || []) client.res.write(`data: ${JSON.stringify(stateForSession(state, client.session))}\n\n`);
}

function playerClaim(campaign, actor) {
  return db.prepare("SELECT * FROM player_claims WHERE campaign = ? AND actor = ?").get(campaign, actor);
}

function verifyOrCreatePlayerClaim(campaign, actor, playerKey) {
  if (String(playerKey || "").length < 16) {
    const error = new Error("浏览器控制凭证无效，请刷新页面后重试");
    error.statusCode = 400;
    throw error;
  }
  const claim = playerClaim(campaign, actor);
  if (!claim) {
    db.prepare("INSERT INTO player_claims (campaign, actor, key_secret, created_at) VALUES (?, ?, ?, ?)").run(campaign, actor, passwordSecret(playerKey), new Date().toISOString());
    return;
  }
  if (!verifyPassword(playerKey, claim.key_secret)) {
    const error = new Error("这个称呼已绑定到其他设备，请让 DM 在设置中解除绑定");
    error.statusCode = 403;
    throw error;
  }
}

function loginKey(req, campaign) {
  return `${req.socket.remoteAddress || "local"}:${campaign}`;
}

function checkLoginLimit(key) {
  const now = Date.now();
  const record = loginFailures.get(key);
  if (!record || now - record.startedAt > 10 * 60 * 1000) {
    loginFailures.delete(key);
    return;
  }
  if (record.count >= 20) {
    const error = new Error("验证失败次数过多，请十分钟后再试");
    error.statusCode = 429;
    throw error;
  }
}

function recordLoginFailure(key) {
  const now = Date.now();
  const record = loginFailures.get(key);
  if (!record || now - record.startedAt > 10 * 60 * 1000) loginFailures.set(key, { count: 1, startedAt: now });
  else record.count += 1;
}

function createSession(campaign, actor, role, roomPassword, suppliedKey, shouldCreate = false, playerKey = "") {
  let room = roomRecord(campaign);
  const legacyCampaign = db.prepare("SELECT id FROM campaigns WHERE id = ?").get(campaign);
  if (!room && legacyCampaign) {
    db.prepare("INSERT INTO rooms (id, password_secret, dm_secret, created_at) VALUES (?, ?, ?, ?)").run(campaign, passwordSecret("lantern"), passwordSecret(dmKey), new Date().toISOString());
    room = roomRecord(campaign);
  }
  if (!room && shouldCreate && role === "dm") room = createRoom(campaign, roomPassword, suppliedKey);
  if (!room) {
    const error = new Error("房间不存在，请检查房间号或由 DM 创建");
    error.statusCode = 404;
    throw error;
  }
  if (!verifyPassword(roomPassword, room.password_secret)) {
    const error = new Error("房间密码不正确");
    error.statusCode = 403;
    throw error;
  }
  if (role === "dm" && !verifyPassword(suppliedKey, room.dm_secret)) {
    const error = new Error("DM 密码不正确");
    error.statusCode = 403;
    throw error;
  }
  const normalizedActor = String(actor || "旅人").trim().slice(0, 20) || "旅人";
  if (role !== "dm") verifyOrCreatePlayerClaim(campaign, normalizedActor, playerKey);
  const token = randomUUID().replaceAll("-", "");
  const session = { token, campaign, actor: normalizedActor, role: role === "dm" ? "dm" : "player", expiresAt: Date.now() + sessionLifetime };
  sessions.set(token, session);
  return session;
}

function isSupportedImage(bytes, contentType) {
  if (contentType === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (contentType === "image/jpeg") return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  if (contentType === "image/webp") return bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  return false;
}

function roomUploadUsage(campaign) {
  return readdirSync(uploadDir)
    .filter((name) => name.startsWith(`${campaign}-`))
    .reduce((total, name) => total + statSync(join(uploadDir, name)).size, 0);
}

function sessionFrom(req, campaign, url) {
  const token = String(req.headers["x-session-token"] || url?.searchParams.get("session") || "");
  const session = sessions.get(token);
  if (!session || session.campaign !== campaign || session.expiresAt <= Date.now()) {
    if (session?.expiresAt <= Date.now()) sessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + sessionLifetime;
  return session;
}

function requireSession(req, campaign, url) {
  const session = sessionFrom(req, campaign, url);
  if (!session) {
    const error = new Error("会话已失效，请重新选择身份");
    error.statusCode = 401;
    throw error;
  }
  return session;
}


async function serveStatic(req, res, pathname) {
  let relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = normalize(join(publicDir, relative));
  if (!candidate.startsWith(publicDir) || !existsSync(candidate)) return false;
  const info = await stat(candidate);
  if (!info.isFile()) return false;
  res.writeHead(200, { ...securityHeaders, "content-type": mime[extname(candidate).toLowerCase()] || "application/octet-stream", "cache-control": "no-cache" });
  res.end(await readFile(candidate));
  return true;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const id = safeCampaign(url.searchParams.get("campaign"));

    if (req.method === "GET" && url.pathname === "/api/health") {
      const integrity = db.prepare("PRAGMA quick_check").get();
      return json(res, 200, { status: integrity.quick_check === "ok" ? "ok" : "degraded", version });
    }
    if (req.method === "GET" && url.pathname === "/api/meta") {
      return json(res, 200, {
        version,
        defaultCredentials: dmKey === "lantern" || roomKey === "lantern",
        cloudSyncedData: /onedrive|dropbox|google drive|icloud/i.test(dataDir),
        uploadLimitMb: maxUploadBytes / 1_000_000,
        roomQuotaMb: roomUploadQuotaBytes / 1_000_000
      });
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      const request = JSON.parse((await body(req, 20_000)).toString("utf8"));
      const key = loginKey(req, id);
      checkLoginLimit(key);
      let session;
      try {
        session = createSession(id, request.actor, request.role, request.roomPassword, request.dmKey, request.createRoom === true, request.playerKey);
        loginFailures.delete(key);
      } catch (error) {
        if ([403, 404].includes(error.statusCode)) recordLoginFailure(key);
        throw error;
      }
      return json(res, 201, { token: session.token, actor: session.actor, role: session.role, campaign: session.campaign, expiresAt: session.expiresAt });
    }
    if (req.method === "GET" && url.pathname === "/api/session") {
      const session = requireSession(req, id, url);
      return json(res, 200, { actor: session.actor, role: session.role, expiresAt: session.expiresAt });
    }
    if (req.method === "DELETE" && url.pathname === "/api/session") {
      const session = requireSession(req, id, url);
      sessions.delete(session.token);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const session = requireSession(req, id, url);
      return json(res, 200, stateForSession(getState(id), session));
    }
    if (url.pathname === "/api/player-claims") {
      const session = requireSession(req, id, url);
      if (session.role !== "dm") return json(res, 403, { error: "需要 DM 权限" });
      if (req.method === "GET") {
        const claims = db.prepare("SELECT actor, created_at FROM player_claims WHERE campaign = ? ORDER BY actor").all(id);
        return json(res, 200, { claims: claims.map((claim) => ({ actor: claim.actor, createdAt: claim.created_at })) });
      }
      if (req.method === "DELETE") {
        const request = JSON.parse((await body(req, 10_000)).toString("utf8"));
        const claimActor = String(request.actor || "").trim().slice(0, 20);
        if (!claimActor) return json(res, 400, { error: "请选择要解除绑定的玩家" });
        db.prepare("DELETE FROM player_claims WHERE campaign = ? AND actor = ?").run(id, claimActor);
        for (const [token, active] of sessions) {
          if (active.campaign === id && active.role === "player" && active.actor === claimActor) sessions.delete(token);
        }
        for (const client of clients.get(id) || []) {
          if (client.session.role === "player" && client.session.actor === claimActor) {
            client.res.end();
            clients.get(id).delete(client);
          }
        }
        return json(res, 200, { ok: true, actor: claimActor });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      const session = requireSession(req, id, url);
      res.writeHead(200, { ...securityHeaders, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify(stateForSession(getState(id), session))}\n\n`);
      if (!clients.has(id)) clients.set(id, new Set());
      const client = { res, session };
      clients.get(id).add(client);
      req.on("close", () => clients.get(id)?.delete(client));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/action") {
      const session = requireSession(req, id, url);
      const request = JSON.parse((await body(req)).toString("utf8"));
      const authenticatedRequest = { ...request, actor: session.actor, role: session.role, dmKey: "", authenticatedDm: session.role === "dm" };
      const state = applyAction(getState(id), authenticatedRequest);
      saveState(id, state);
      emit(id, state);
      return json(res, 200, stateForSession(state, session));
    }
    if (req.method === "POST" && url.pathname === "/api/upload") {
      const session = requireSession(req, id, url);
      const purpose = req.headers["x-upload-purpose"] || "map";
      if (purpose === "map" && session.role !== "dm") return json(res, 403, { error: "需要 DM 权限" });
      const contentType = String(req.headers["content-type"] || "");
      if (!/^image\/(png|jpeg|webp)$/.test(contentType)) return json(res, 400, { error: "只支持 PNG、JPG 和 WebP" });
      const bytes = await body(req, maxUploadBytes);
      if (!isSupportedImage(bytes, contentType)) return json(res, 400, { error: "图片内容与文件格式不匹配" });
      if (roomUploadUsage(id) + bytes.length > roomUploadQuotaBytes) return json(res, 413, { error: "这个房间的图片已接近 250 MB，请先导出备份并清理旧素材" });
      const extension = contentType === "image/png" ? ".png" : contentType === "image/webp" ? ".webp" : ".jpg";
      const filename = `${id}-${Date.now()}-${randomBytes(3).toString("hex")}${extension}`;
      await writeFile(join(uploadDir, filename), bytes);
      return json(res, 201, { url: `/uploads/${filename}` });
    }
    if (req.method === "GET" && url.pathname === "/api/export") {
      const session = requireSession(req, id, url);
      if (session.role !== "dm") return json(res, 403, { error: "只有 DM 可以导出完整战役包" });
      return json(res, 200, exportBundle(id), { "content-disposition": `attachment; filename="${id}-full-backup.json"` });
    }
    if (req.method === "POST" && url.pathname === "/api/import") {
      const session = requireSession(req, id, url);
      if (session.role !== "dm") return json(res, 403, { error: "需要 DM 权限" });
      const imported = JSON.parse((await body(req, 50_000_000)).toString("utf8"));
      const restored = restoreBundle(id, imported);
      saveState(id, restored);
      emit(id, restored);
      return json(res, 200, restored);
    }
    if (req.method === "GET" && url.pathname.startsWith("/uploads/")) {
      const filename = basename(url.pathname);
      const candidate = join(uploadDir, filename);
      if (!existsSync(candidate)) return json(res, 404, { error: "文件不存在" });
      res.writeHead(200, { ...securityHeaders, "content-type": mime[extname(candidate)] || "application/octet-stream", "cache-control": "public, max-age=86400" });
      res.end(readFileSync(candidate));
      return;
    }
    if (await serveStatic(req, res, url.pathname)) return;
    json(res, 404, { error: "未找到页面" });
  } catch (error) {
    json(res, error.statusCode || 400, { error: error.message || "请求失败" });
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Lantern Table ready at http://localhost:${port}`);
});

function close() {
  clearInterval(sessionCleanup);
  clearInterval(sseHeartbeat);
  for (const group of clients.values()) {
    for (const client of group) client.res.end();
  }
  clients.clear();
  sessions.clear();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGINT", close);
process.on("SIGTERM", close);

export { server, applyAction, dice, initialState };
