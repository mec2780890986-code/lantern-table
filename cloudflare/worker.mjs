import { DurableObject } from "cloudflare:workers";
import { bundleFormat, bundleVersion, maxUploadBytes, roomUploadQuotaBytes, version } from "../app-config.mjs";
import { joinChunks, referencedAssetFilenames, splitChunks } from "./assets.mjs";
import { applyAction, stateForSession } from "./game-actions.mjs";
import { initialState, normalizeState } from "./initial-state.mjs";

const securityHeaders = {
  "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-resource-policy": "same-origin"
};

function safeCampaign(value = "emberfall") {
  return String(value).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "emberfall";
}

function json(status, value, headers = {}) {
  return Response.json(value, { status, headers: { ...securityHeaders, ...headers } });
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function passwordSecret(value, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(value)), "PBKDF2", false, ["deriveBits"]);
  const hash = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 }, key, 256));
  return `${bytesToBase64(salt)}:${bytesToBase64(hash)}`;
}

async function verifyPassword(value, secret) {
  const [saltValue, expected] = String(secret || "").split(":");
  if (!saltValue || !expected) return false;
  const actual = (await passwordSecret(value, base64ToBytes(saltValue))).split(":")[1];
  return constantTimeEqual(actual, expected);
}

async function credentialFingerprint(roomKey, dmKey) {
  return bytesToBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${roomKey}\0${dmKey}`))));
}

function imageType(bytes, contentType) {
  if (contentType === "image/png") return bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value);
  if (contentType === "image/jpeg") return bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217;
  if (contentType === "image/webp") return bytes.length >= 12 && new TextDecoder().decode(bytes.slice(0, 4)) === "RIFF" && new TextDecoder().decode(bytes.slice(8, 12)) === "WEBP";
  return false;
}

export class CampaignRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async room() { return this.ctx.storage.get("room"); }
  async checkLoginLimit(key) {
    const record = await this.ctx.storage.get(key);
    if (!record || Date.now() - record.startedAt > 600_000) { if (record) await this.ctx.storage.delete(key); return; }
    if (record.count >= 20) { const error = new Error("验证失败次数过多，请十分钟后再试"); error.statusCode = 429; throw error; }
  }
  async recordLoginFailure(key) {
    const record = await this.ctx.storage.get(key);
    await this.ctx.storage.put(key, !record || Date.now() - record.startedAt > 600_000 ? { count: 1, startedAt: Date.now() } : { ...record, count: record.count + 1 });
  }
  async state(id) {
    const stored = await this.ctx.storage.get("state");
    return stored ? normalizeState(stored) : initialState(id);
  }
  async save(state) {
    state.updatedAt = new Date().toISOString();
    await this.ctx.storage.put("state", state);
    await this.cleanupAssets(state);
  }

  async uploadUsage() {
    const metadata = await this.ctx.storage.list({ prefix: "asset-meta:" });
    return [...metadata.values()].reduce((total, asset) => total + Number(asset?.size || 0), 0);
  }

  async putAsset(filename, bytes, contentType) {
    const chunks = splitChunks(bytes);
    const entries = Object.fromEntries(chunks.map((chunk, index) => [`asset-chunk:${filename}:${index}`, chunk]));
    entries[`asset-meta:${filename}`] = { chunks: chunks.length, contentType, createdAt: Date.now(), size: bytes.byteLength };
    await this.ctx.storage.put(entries);
  }

  async cleanupAssets(state, graceMs = 600_000) {
    const referenced = referencedAssetFilenames(state);
    const metadata = await this.ctx.storage.list({ prefix: "asset-meta:" });
    const keys = [];
    for (const [key, asset] of metadata) {
      const filename = key.slice("asset-meta:".length);
      if (referenced.has(filename) || Date.now() - Number(asset?.createdAt || 0) < graceMs) continue;
      keys.push(key, ...Array.from({ length: Number(asset?.chunks || 0) }, (_, index) => `asset-chunk:${filename}:${index}`));
    }
    for (let offset = 0; offset < keys.length; offset += 128) await this.ctx.storage.delete(keys.slice(offset, offset + 128));
  }

  async getAsset(filename) {
    const metadata = await this.ctx.storage.get(`asset-meta:${filename}`);
    if (!metadata || !Number.isInteger(metadata.chunks) || metadata.chunks < 1) return null;
    const keys = Array.from({ length: metadata.chunks }, (_, index) => `asset-chunk:${filename}:${index}`);
    const stored = await this.ctx.storage.get(keys);
    const chunks = keys.map((key) => stored.get(key));
    if (chunks.some((chunk) => !chunk)) return null;
    return { bytes: joinChunks(chunks), contentType: metadata.contentType, size: metadata.size };
  }

  async session(request, id, url) {
    const token = request.headers.get("x-session-token") || url.searchParams.get("session") || "";
    const session = token ? await this.ctx.storage.get(`session:${token}`) : null;
    if (!session || session.expiresAt <= Date.now()) {
      if (token) await this.ctx.storage.delete(`session:${token}`);
      const error = new Error("会话已失效，请重新选择身份");
      error.statusCode = 401;
      throw error;
    }
    return session;
  }

  async createSession(request, id) {
    const input = await request.json();
    let room = await this.room();
    const loginFailureKey = `failure:${request.headers.get("cf-connecting-ip") || "local"}`;
    await this.checkLoginLimit(loginFailureKey);
    const defaultRoomKey = this.env.ROOM_KEY || "lantern";
    const defaultDmKey = this.env.DM_KEY || "lantern";
    const fingerprint = await credentialFingerprint(defaultRoomKey, defaultDmKey);
    if (!room && id === "emberfall") {
      room = { passwordSecret: await passwordSecret(defaultRoomKey), dmSecret: await passwordSecret(defaultDmKey), fingerprint, managedDefaults: true, createdAt: new Date().toISOString() };
      await this.ctx.storage.put({ room, state: initialState(id) });
    }
    if (room?.managedDefaults && room.fingerprint !== fingerprint) {
      room = { ...room, passwordSecret: await passwordSecret(defaultRoomKey), dmSecret: await passwordSecret(defaultDmKey), fingerprint };
      await this.ctx.storage.put("room", room);
    }
    if (!room && input.createRoom === true && input.role === "dm") {
      if (String(input.roomPassword || "").length < 4 || String(input.dmKey || "").length < 4) {
        const error = new Error("房间密码和 DM 密码至少需要 4 个字符"); error.statusCode = 400; throw error;
      }
      room = { passwordSecret: await passwordSecret(input.roomPassword), dmSecret: await passwordSecret(input.dmKey), createdAt: new Date().toISOString() };
      await this.ctx.storage.put({ room, state: initialState(id) });
    }
    if (!room) { await this.recordLoginFailure(loginFailureKey); const error = new Error("房间不存在，请检查房间号或由 DM 创建"); error.statusCode = 404; throw error; }
    if (!await verifyPassword(input.roomPassword, room.passwordSecret)) { await this.recordLoginFailure(loginFailureKey); const error = new Error("房间密码不正确"); error.statusCode = 403; throw error; }
    if (input.role === "dm" && !await verifyPassword(input.dmKey, room.dmSecret)) { await this.recordLoginFailure(loginFailureKey); const error = new Error("DM 密码不正确"); error.statusCode = 403; throw error; }
    const actor = String(input.actor || "旅人").trim().slice(0, 20) || "旅人";
    if (input.role !== "dm") {
      if (String(input.playerKey || "").length < 16) { const error = new Error("浏览器控制凭证无效，请刷新页面后重试"); error.statusCode = 400; throw error; }
      const claim = await this.ctx.storage.get(`claim:${actor}`);
      if (!claim) await this.ctx.storage.put(`claim:${actor}`, { secret: await passwordSecret(input.playerKey), createdAt: new Date().toISOString() });
      else if (!await verifyPassword(input.playerKey, claim.secret)) { const error = new Error("这个称呼已绑定到其他设备，请让 DM 在设置中解除绑定"); error.statusCode = 403; throw error; }
    }
    const token = crypto.randomUUID().replaceAll("-", "");
    const session = { token, campaign: id, actor, role: input.role === "dm" ? "dm" : "player", expiresAt: Date.now() + 86_400_000 };
    await this.ctx.storage.put(`session:${token}`, session); await this.ctx.storage.delete(loginFailureKey);
    return json(201, session);
  }

  async upload(request, id, session) {
    if (request.headers.get("x-upload-purpose") === "map" && session.role !== "dm") return json(403, { error: "需要 DM 权限" });
    const contentType = request.headers.get("content-type") || "";
    if (!/^image\/(png|jpeg|webp)$/.test(contentType)) return json(400, { error: "只支持 PNG、JPG 和 WebP" });
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > maxUploadBytes) return json(413, { error: "图片不能超过 8 MB" });
    if (!imageType(bytes, contentType)) return json(400, { error: "图片内容与文件格式不匹配" });
    await this.cleanupAssets(await this.state(id));
    const usage = await this.uploadUsage();
    if (usage + bytes.length > roomUploadQuotaBytes) return json(413, { error: "这个房间的图片已接近 250 MB，请先导出备份并清理旧素材" });
    const extension = contentType === "image/png" ? ".png" : contentType === "image/webp" ? ".webp" : ".jpg";
    const filename = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}${extension}`;
    await this.putAsset(filename, bytes, contentType);
    return json(201, { url: `/uploads/${id}/${filename}` });
  }

  async export(id) {
    const state = await this.state(id);
    const urls = [...new Set([state.scene.mapUrl, ...state.tokens.map((item) => item.imageUrl), ...state.characters.map((item) => item.portraitUrl)].filter((url) => String(url || "").startsWith(`/uploads/${id}/`)))];
    const assets = [];
    for (const url of urls) {
      const asset = await this.getAsset(url.split("/").at(-1));
      if (asset) assets.push({ url, contentType: asset.contentType || "application/octet-stream", data: bytesToBase64(asset.bytes) });
    }
    return { format: bundleFormat, version: bundleVersion, exportedAt: new Date().toISOString(), state, assets };
  }

  async restore(id, imported) {
    const bundle = imported?.format === bundleFormat ? imported : { state: imported, assets: [] };
    if (!bundle.state || typeof bundle.state !== "object") throw new Error("备份文件缺少战役数据");
    const state = normalizeState(bundle.state); state.id = id;
    const replacements = new Map();
    let usage = await this.uploadUsage();
    for (const [index, asset] of (Array.isArray(bundle.assets) ? bundle.assets : []).slice(0, 80).entries()) {
      if (!/^image\/(png|jpeg|webp)$/.test(String(asset.contentType || ""))) continue;
      const bytes = base64ToBytes(String(asset.data || ""));
      if (!bytes.length || bytes.length > 6_000_000 || !imageType(bytes, asset.contentType)) continue;
      const extension = asset.contentType === "image/png" ? ".png" : asset.contentType === "image/webp" ? ".webp" : ".jpg";
      if (usage + bytes.length > roomUploadQuotaBytes) continue;
      const filename = `restored-${Date.now()}-${index}${extension}`;
      await this.putAsset(filename, bytes, asset.contentType);
      usage += bytes.length;
      replacements.set(String(asset.url), `/uploads/${id}/${filename}`);
    }
    if (replacements.has(state.scene.mapUrl)) state.scene.mapUrl = replacements.get(state.scene.mapUrl);
    for (const token of state.tokens) if (replacements.has(token.imageUrl)) token.imageUrl = replacements.get(token.imageUrl);
    for (const character of state.characters) if (replacements.has(character.portraitUrl)) character.portraitUrl = replacements.get(character.portraitUrl);
    await this.save(state);
    return state;
  }

  broadcast(state) {
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(JSON.stringify(stateForSession(state, socket.deserializeAttachment()))); } catch { socket.close(1011, "同步失败"); }
    }
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const id = safeCampaign(url.searchParams.get("campaign"));
      if (request.method === "GET" && url.pathname.startsWith("/uploads/")) {
        const filename = url.pathname.split("/").at(-1);
        const asset = await this.getAsset(filename);
        if (!asset) return json(404, { error: "文件不存在" });
        return new Response(asset.bytes, { headers: { ...securityHeaders, "content-type": asset.contentType, "cache-control": "public, max-age=86400" } });
      }
      if (request.method === "POST" && url.pathname === "/api/session") return await this.createSession(request, id);
      const session = await this.session(request, id, url);
      if (request.method === "GET" && url.pathname === "/api/session") return json(200, { actor: session.actor, role: session.role, expiresAt: session.expiresAt });
      if (request.method === "DELETE" && url.pathname === "/api/session") { await this.ctx.storage.delete(`session:${session.token}`); return json(200, { ok: true }); }
      if (request.method === "GET" && url.pathname === "/api/state") return json(200, stateForSession(await this.state(id), session));
      if (request.method === "GET" && url.pathname === "/api/events") {
        if (request.headers.get("upgrade") !== "websocket") return json(426, { error: "需要 WebSocket 连接" });
        const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
        this.ctx.acceptWebSocket(server); server.serializeAttachment(session); server.send(JSON.stringify(stateForSession(await this.state(id), session)));
        return new Response(null, { status: 101, webSocket: client });
      }
      if (request.method === "POST" && url.pathname === "/api/action") {
        const action = await request.json();
        const state = applyAction(await this.state(id), { ...action, actor: session.actor, role: session.role, authenticatedDm: session.role === "dm" });
        await this.save(state); this.broadcast(state); return json(200, stateForSession(state, session));
      }
      if (request.method === "POST" && url.pathname === "/api/upload") return await this.upload(request, id, session);
      if (url.pathname === "/api/player-claims" && session.role !== "dm") return json(403, { error: "需要 DM 权限" });
      if (request.method === "GET" && url.pathname === "/api/player-claims") {
        const entries = await this.ctx.storage.list({ prefix: "claim:" });
        return json(200, { claims: [...entries].map(([key, claim]) => ({ actor: key.slice(6), createdAt: claim.createdAt })).sort((a, b) => a.actor.localeCompare(b.actor)) });
      }
      if (request.method === "DELETE" && url.pathname === "/api/player-claims") {
        const actor = String((await request.json()).actor || "").trim().slice(0, 20);
        if (!actor) return json(400, { error: "请选择要解除绑定的玩家" });
        await this.ctx.storage.delete(`claim:${actor}`);
        const sessions = await this.ctx.storage.list({ prefix: "session:" });
        const sessionKeys = [...sessions].filter(([, active]) => active.role === "player" && active.actor === actor).map(([key]) => key);
        if (sessionKeys.length) await this.ctx.storage.delete(sessionKeys);
        for (const socket of this.ctx.getWebSockets()) if (socket.deserializeAttachment()?.role === "player" && socket.deserializeAttachment()?.actor === actor) socket.close(1008, "玩家绑定已解除");
        return json(200, { ok: true, actor });
      }
      if (request.method === "GET" && url.pathname === "/api/export") {
        if (session.role !== "dm") return json(403, { error: "只有 DM 可以导出完整战役包" });
        return json(200, await this.export(id), { "content-disposition": `attachment; filename="${id}-full-backup.json"` });
      }
      if (request.method === "POST" && url.pathname === "/api/import") {
        if (session.role !== "dm") return json(403, { error: "需要 DM 权限" });
        const state = await this.restore(id, await request.json()); this.broadcast(state); return json(200, state);
      }
      return json(404, { error: "未找到接口" });
    } catch (error) { return json(error.statusCode || 400, { error: error.message || "请求失败" }); }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json(200, { status: "ok", version, platform: "cloudflare" });
    if (url.pathname === "/api/meta") return json(200, { version, defaultCredentials: !env.DM_KEY || !env.ROOM_KEY || env.DM_KEY === "lantern" || env.ROOM_KEY === "lantern", cloudSyncedData: false, uploadLimitMb: 8, roomQuotaMb: 250, realtimeTransport: "websocket" });
    if (url.pathname.startsWith("/uploads/")) {
      const campaign = safeCampaign(decodeURIComponent(url.pathname.split("/")[2] || ""));
      url.searchParams.set("campaign", campaign);
      return env.CAMPAIGNS.getByName(campaign).fetch(new Request(url, request));
    }
    if (url.pathname.startsWith("/api/")) return env.CAMPAIGNS.getByName(safeCampaign(url.searchParams.get("campaign"))).fetch(request);
    return env.ASSETS.fetch(request);
  }
};
