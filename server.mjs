import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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
const version = "0.9.4";
const maxUploadBytes = 8_000_000;
const roomUploadQuotaBytes = 250_000_000;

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

function initialState(id) {
  return {
    id,
    name: "烬落堡之夜",
    scene: { name: "渡鸦岭 · 废弃礼拜堂", mapUrl: "", mapFit: "contain", mapScale: 1, grid: true, gridSize: 64, gridCols: 16, gridRows: 10, snapToGrid: true },
    settings: { allowPlayerDrawing: true },
    fog: [0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 20, 24, 25, 26, 27, 28, 32, 33, 34, 35, 36, 40, 41, 42, 43, 44, 45, 46, 47],
    drawings: [],
    pings: [],
    journal: {
      objective: "调查礼拜堂钟楼",
      clues: ["北门泥地有两组脚印", "祭坛蜡油仍有余温", "狼群避开了钟楼阴影"],
      partyNotes: "守墓人声称午夜后听见了第二次钟响。"
    },
    combat: {
      active: true,
      round: 2,
      turnIndex: 1,
      order: [
        { id: "c-lyra", kind: "character", name: "莉娅", score: 23 },
        { id: "c-borin", kind: "character", name: "博林", score: 19 },
        { id: "t-wolf-1", kind: "enemy", name: "腐狼", score: 15 },
        { id: "c-mira", kind: "character", name: "弥拉", score: 14 },
        { id: "t-wolf-2", kind: "enemy", name: "腐狼", score: 12 }
      ]
    },
    tokens: [
      { id: "t-lyra", name: "莉娅", owner: "莉娅", kind: "player", x: 28, y: 63, color: "#d6a84b", initials: "莉", footprint: 1 },
      { id: "t-borin", name: "博林", owner: "博林", kind: "player", x: 38, y: 71, color: "#7aa0ad", initials: "博", footprint: 1 },
      { id: "t-mira", name: "弥拉", owner: "弥拉", kind: "player", x: 20, y: 74, color: "#9a718c", initials: "弥", footprint: 1 },
      { id: "t-wolf-1", name: "腐狼", owner: "DM", kind: "enemy", x: 69, y: 30, color: "#7e4a3b", initials: "狼", hp: 11, maxHp: 11, ac: 13, showHp: true, showAc: false, imageUrl: "", footprint: 1, attacks: ["撕咬 +4 · 1d6+2"] },
      { id: "t-wolf-2", name: "腐狼", owner: "DM", kind: "enemy", x: 77, y: 42, color: "#7e4a3b", initials: "狼", hp: 7, maxHp: 11, ac: 13, showHp: true, showAc: false, imageUrl: "", footprint: 1, attacks: ["撕咬 +4 · 1d6+2"] }
    ],
    characters: [
      { id: "c-lyra", name: "莉娅", player: "莉娅", className: "游荡者", level: 3, hp: 18, maxHp: 24, tempHp: 0, ac: 15, initiative: 5, speed: 30, proficiency: 2, attributes: { str: 9, dex: 17, con: 12, int: 14, wis: 13, cha: 11 }, conditions: [], resources: [{ name: "幸运点", current: 1, max: 1 }], actions: ["短剑 +5 · 1d6+3", "短弓 +5 · 1d6+3", "隐匿 +7"] },
      { id: "c-borin", name: "博林", player: "博林", className: "战士", level: 3, hp: 31, maxHp: 31, tempHp: 0, ac: 18, initiative: 1, speed: 25, proficiency: 2, attributes: { str: 17, dex: 12, con: 16, int: 9, wis: 11, cha: 10 }, conditions: ["激励"], resources: [{ name: "回气", current: 1, max: 1 }, { name: "动作如潮", current: 1, max: 1 }], actions: ["战锤 +5 · 1d8+3", "重弩 +3 · 1d10+1", "回气 1/1"] },
      { id: "c-mira", name: "弥拉", player: "弥拉", className: "牧师", level: 3, hp: 20, maxHp: 23, tempHp: 0, ac: 16, initiative: 0, speed: 30, proficiency: 2, attributes: { str: 12, dex: 10, con: 14, int: 11, wis: 17, cha: 13 }, conditions: ["专注"], resources: [{ name: "一环法术位", current: 4, max: 4 }, { name: "二环法术位", current: 2, max: 2 }], actions: ["圣火 DC 13", "硬头锤 +4 · 1d6+2", "引导神力 1/1"] }
    ],
    log: [
      { id: randomUUID(), type: "system", actor: "渡鸦", text: "队伍抵达废弃礼拜堂。雨声盖住了北侧长廊里的动静。", time: Date.now() - 180000 },
      { id: randomUUID(), type: "roll", actor: "莉娅", label: "调查检定", detail: "17 + 5", total: 22, time: Date.now() - 90000 },
      { id: randomUUID(), type: "chat", actor: "博林", text: "门轴上有新鲜划痕。我们不是第一批访客。", time: Date.now() - 30000 }
    ],
    updatedAt: new Date().toISOString()
  };
}

function normalizeState(state) {
  state.scene ||= { name: "未命名场景", mapUrl: "", grid: true, gridSize: 64 };
  state.scene.gridSize = Math.max(24, Math.min(120, Number(state.scene.gridSize || 64)));
  state.scene.gridCols = Math.max(6, Math.min(40, Number(state.scene.gridCols || 16)));
  state.scene.gridRows = Math.max(4, Math.min(30, Number(state.scene.gridRows || 10)));
  state.scene.snapToGrid = state.scene.snapToGrid !== false;
  state.scene.mapFit = ["contain", "cover", "custom"].includes(state.scene.mapFit) ? state.scene.mapFit : "contain";
  state.scene.mapScale = bounded(state.scene.mapScale, .25, 4, 1);
  state.settings = { allowPlayerDrawing: true, ...(state.settings || {}) };
  state.fog ||= [];
  state.tokens ||= [];
  state.characters ||= [];
  state.log ||= [];
  state.drawings ||= [];
  state.drawings = state.drawings.map((drawing) => ({ owner: "DM", ...drawing }));
  state.pings = (state.pings || []).filter((ping) => Date.now() - Number(ping.time || 0) < 15000).slice(-12);
  state.journal ||= { objective: "调查当前场景", clues: [], partyNotes: "" };
  state.journal.objective ||= "调查当前场景";
  state.journal.clues ||= [];
  state.journal.partyNotes ||= "";
  state.tokens = state.tokens.map((token) => {
    if (token.kind !== "enemy") return { imageUrl: "", size: 1, footprint: 1, ...token };
    return {
      hp: 10,
      maxHp: 10,
      ac: 12,
      showHp: true,
      showAc: false,
      imageUrl: "",
      size: 1,
      footprint: 1,
      attacks: ["攻击 +2 · 1d6"],
      ...token
    };
  });
  state.characters = state.characters.map((character) => ({
    level: 1,
    portraitUrl: "",
    tempHp: 0,
    proficiency: 2,
    attributes: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    resources: [],
    conditions: [],
    actions: [],
    ...character,
    attributes: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10, ...(character.attributes || {}) },
    resources: Array.isArray(character.resources) ? character.resources : []
  }));
  if (!state.combat) {
    state.combat = { active: true, round: 1, turnIndex: 0, order: [] };
  }
  const validIds = new Set([...state.characters.map((item) => item.id), ...state.tokens.filter((item) => item.kind === "enemy").map((item) => item.id)]);
  state.combat.order = (state.combat.order || []).filter((item) => validIds.has(item.id));
  for (const character of state.characters) {
    if (!state.combat.order.some((item) => item.id === character.id)) state.combat.order.push({ id: character.id, kind: "character", name: character.name, score: 10 + character.initiative });
  }
  for (const token of state.tokens.filter((item) => item.kind === "enemy")) {
    if (!state.combat.order.some((item) => item.id === token.id)) state.combat.order.push({ id: token.id, kind: "enemy", name: token.name, score: 10 });
  }
  state.combat.turnIndex = Math.max(0, Math.min(state.combat.turnIndex || 0, Math.max(0, state.combat.order.length - 1)));
  return state;
}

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
  return { format: "lantern-table-bundle", version: 1, exportedAt: new Date().toISOString(), state, assets };
}

function restoreBundle(id, imported) {
  const bundle = imported?.format === "lantern-table-bundle" ? imported : { state: imported, assets: [] };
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

function isDm(payload) {
  return payload.authenticatedDm === true || (payload.role === "dm" && payload.dmKey === dmKey);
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

function stateForSession(state, session) {
  if (session?.role === "dm") return state;
  const visible = structuredClone(state);
  for (const token of visible.tokens.filter((item) => item.kind === "enemy")) {
    delete token.attacks;
    if (!token.showHp) { delete token.hp; delete token.maxHp; }
    if (!token.showAc) delete token.ac;
  }
  return visible;
}

function dice(expression, mode = "normal") {
  const match = String(expression).trim().toLowerCase().match(/^(\d{0,2})d(4|6|8|10|12|20|100)([+-]\d{1,3})?$/);
  if (!match) throw new Error("请输入类似 1d20+5 的骰子表达式");
  const count = Math.max(1, Number(match[1] || 1));
  const sides = Number(match[2]);
  const modifier = Number(match[3] || 0);
  if (count > 20) throw new Error("一次最多投掷 20 颗骰子");
  if (mode !== "normal" && sides === 20 && count === 1) {
    const candidates = [1 + Math.floor(Math.random() * 20), 1 + Math.floor(Math.random() * 20)];
    const chosen = mode === "advantage" ? Math.max(...candidates) : Math.min(...candidates);
    return { rolls: candidates, chosen, modifier, total: chosen + modifier, detail: `[${candidates.join(", ")}] ${modifier >= 0 ? "+" : "−"} ${Math.abs(modifier)}` };
  }
  const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
  const rolled = rolls.reduce((sum, value) => sum + value, 0);
  return { rolls, modifier, total: rolled + modifier, detail: `${rolls.join(" + ")}${modifier ? ` ${modifier >= 0 ? "+" : "−"} ${Math.abs(modifier)}` : ""}` };
}

function bounded(value, min, max, fallback = min) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function cleanList(values, maxItems, maxLength) {
  return (Array.isArray(values) ? values : []).map((value) => String(value).trim().slice(0, maxLength)).filter(Boolean).slice(0, maxItems);
}

function canEditCharacter(character, dm, actor) {
  return dm || character.player === actor;
}

function applyAction(state, request) {
  const { type, payload = {}, actor = "旅人" } = request;
  const dm = isDm(request);
  const dmOnly = new Set(["scene", "fog", "fogBatch", "addToken", "removeToken", "enemyHp", "enemyAc", "enemyUpdate", "enemyVisibility", "clearDrawings", "journalUpdate", "resetCombat", "campaignSettings", "combatOrder", "rollInitiative", "addCharacter", "removeCharacter", "import"]);
  if (dmOnly.has(type) && !dm) throw new Error("需要 DM 权限");

  if (type === "message") {
    const text = String(payload.text || "").trim().slice(0, 500);
    if (text) state.log.push({ id: randomUUID(), type: "chat", actor, text, time: Date.now() });
  }
  if (type === "roll") {
    const expression = String(payload.expression || "1d20").trim().toLowerCase();
    const result = dice(expression, payload.mode);
    state.log.push({ id: randomUUID(), type: "roll", actor, label: payload.label || expression, expression, ...result, time: Date.now() });
  }
  if (type === "moveToken") {
    const token = state.tokens.find((item) => item.id === payload.id);
    if (!token) throw new Error("未找到棋子");
    if (!dm && token.owner !== actor) throw new Error("只能移动自己的棋子");
    let x = bounded(payload.x, 0, 100, token.x);
    let y = bounded(payload.y, 0, 100, token.y);
    const footprint = Math.max(1, Math.min(3, Number(token.footprint || 1)));
    if (state.scene.snapToGrid && payload.free !== true) {
      const cellWidth = 100 / state.scene.gridCols;
      const cellHeight = 100 / state.scene.gridRows;
      const col = Math.max(0, Math.min(state.scene.gridCols - footprint, Math.floor(x / cellWidth - footprint / 2 + .5)));
      const row = Math.max(0, Math.min(state.scene.gridRows - footprint, Math.floor(y / cellHeight - footprint / 2 + .5)));
      x = (col + footprint / 2) * cellWidth;
      y = (row + footprint / 2) * cellHeight;
    }
    token.x = bounded(x, 1, 99, token.x);
    token.y = bounded(y, 1, 99, token.y);
  }
  if (type === "hp") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!dm && character.player !== actor) throw new Error("只能修改自己的角色");
    character.hp = Math.max(0, Math.min(character.maxHp, character.hp + Number(payload.delta || 0)));
  }
  if (type === "characterQuickUpdate") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!canEditCharacter(character, dm, actor)) throw new Error("只能修改自己的角色");
    if (payload.level !== undefined) character.level = bounded(payload.level, 1, 20, character.level);
    if (payload.maxHp !== undefined) character.maxHp = bounded(payload.maxHp, 1, 999, character.maxHp);
    if (payload.hp !== undefined) character.hp = bounded(payload.hp, 0, character.maxHp, character.hp);
    else character.hp = Math.min(character.hp, character.maxHp);
    if (payload.tempHp !== undefined) character.tempHp = bounded(payload.tempHp, 0, 999, character.tempHp);
    if (payload.ac !== undefined) character.ac = bounded(payload.ac, 0, 99, character.ac);
    if (payload.initiative !== undefined) character.initiative = bounded(payload.initiative, -20, 30, character.initiative);
    if (payload.speed !== undefined) character.speed = bounded(payload.speed, 0, 300, character.speed);
  }
  if (type === "resourceUpdate") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!canEditCharacter(character, dm, actor)) throw new Error("只能修改自己的角色");
    const index = Math.trunc(Number(payload.index));
    const resource = character.resources[index];
    if (!resource) throw new Error("未找到角色资源");
    const next = payload.value !== undefined ? payload.value : resource.current + Number(payload.delta || 0);
    resource.current = bounded(next, 0, resource.max, resource.current);
  }
  if (type === "characterUpdate") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!canEditCharacter(character, dm, actor)) throw new Error("只能修改自己的角色");
    const oldName = character.name;
    character.name = String(payload.name || character.name).trim().slice(0, 30) || character.name;
    character.player = dm ? (String(payload.player || character.player).trim().slice(0, 20) || character.player) : character.player;
    character.className = String(payload.className || "冒险者").trim().slice(0, 40) || "冒险者";
    if (payload.portraitUrl !== undefined) character.portraitUrl = String(payload.portraitUrl || "").slice(0, 500);
    character.level = bounded(payload.level, 1, 20, character.level);
    character.maxHp = bounded(payload.maxHp, 1, 999, character.maxHp);
    character.hp = bounded(payload.hp, 0, character.maxHp, character.hp);
    character.tempHp = bounded(payload.tempHp, 0, 999, character.tempHp);
    character.ac = bounded(payload.ac, 0, 99, character.ac);
    character.initiative = bounded(payload.initiative, -20, 30, character.initiative);
    character.speed = bounded(payload.speed, 0, 300, character.speed);
    character.proficiency = bounded(payload.proficiency, 0, 12, character.proficiency);
    for (const key of ["str", "dex", "con", "int", "wis", "cha"]) character.attributes[key] = bounded(payload.attributes?.[key], 1, 30, character.attributes[key]);
    character.actions = cleanList(payload.actions, 16, 120);
    character.resources = (Array.isArray(payload.resources) ? payload.resources : []).slice(0, 12).map((resource) => {
      const max = bounded(resource.max, 0, 99, 0);
      return { name: String(resource.name || "资源").trim().slice(0, 30) || "资源", current: bounded(resource.current, 0, max, max), max };
    });
    const token = state.tokens.find((item) => item.name === oldName && item.kind === "player");
    if (token) { token.name = character.name; token.owner = character.player; token.initials = character.name.slice(0, 1); }
    const combatant = state.combat.order.find((item) => item.id === character.id);
    if (combatant) { combatant.name = character.name; combatant.score = Number(combatant.score || 10 + character.initiative); }
  }
  if (type === "addCharacter") {
    if (state.characters.length >= 12) throw new Error("一个房间最多保留 12 名角色");
    const id = randomUUID();
    const name = String(payload.name || "新角色").trim().slice(0, 30) || "新角色";
    const player = String(payload.player || name).trim().slice(0, 20) || name;
    state.characters.push({ id, name, player, className: "冒险者", level: 1, portraitUrl: "", hp: 10, maxHp: 10, tempHp: 0, ac: 10, initiative: 0, speed: 30, proficiency: 2, attributes: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 }, conditions: [], resources: [], actions: ["徒手攻击 +2 · 1"] });
    state.tokens.push({ id: `t-${id}`, name, owner: player, kind: "player", x: 25, y: 75, color: "#8c806b", initials: name.slice(0, 1), imageUrl: "", size: 1, footprint: 1 });
    state.combat.order.push({ id, kind: "character", name, score: 10 });
  }
  if (type === "removeCharacter") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    state.characters = state.characters.filter((item) => item.id !== payload.id);
    state.tokens = state.tokens.filter((item) => !(item.kind === "player" && item.name === character.name));
    state.combat.order = state.combat.order.filter((item) => item.id !== payload.id);
  }
  if (type === "condition") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!dm && character.player !== actor) throw new Error("只能修改自己的角色");
    const value = String(payload.value || "").trim().slice(0, 20);
    if (value && !character.conditions.includes(value)) character.conditions.push(value);
  }
  if (type === "removeCondition") {
    const character = state.characters.find((item) => item.id === payload.id);
    if (!character) throw new Error("未找到角色");
    if (!dm && character.player !== actor) throw new Error("只能修改自己的角色");
    character.conditions = character.conditions.filter((item) => item !== payload.value);
  }
  if (type === "fog") {
    const index = Number(payload.index);
    state.fog = state.fog.includes(index) ? state.fog.filter((item) => item !== index) : [...state.fog, index];
  }
  if (type === "fogBatch") {
    const indexes = [...new Set((payload.indexes || []).map(Number).filter((value) => Number.isInteger(value) && value >= 0 && value < 1000))];
    if (payload.reveal) state.fog = [...new Set([...state.fog, ...indexes])];
    else state.fog = state.fog.filter((item) => !indexes.includes(item));
  }
  if (type === "scene") {
    if (payload.campaignName) state.name = String(payload.campaignName).trim().slice(0, 80) || state.name;
    if (payload.name) state.scene.name = String(payload.name).slice(0, 80);
    if (payload.mapUrl !== undefined) state.scene.mapUrl = String(payload.mapUrl).slice(0, 500);
    if (payload.mapFit !== undefined && ["contain", "cover", "custom"].includes(payload.mapFit)) state.scene.mapFit = payload.mapFit;
    if (payload.mapScale !== undefined) state.scene.mapScale = bounded(payload.mapScale, .25, 4, state.scene.mapScale);
    if (payload.grid !== undefined) state.scene.grid = Boolean(payload.grid);
    if (payload.gridSize !== undefined) state.scene.gridSize = bounded(payload.gridSize, 24, 120, state.scene.gridSize);
    if (payload.gridCols !== undefined) state.scene.gridCols = bounded(payload.gridCols, 6, 40, state.scene.gridCols);
    if (payload.gridRows !== undefined) state.scene.gridRows = bounded(payload.gridRows, 4, 30, state.scene.gridRows);
    if (payload.snapToGrid !== undefined) state.scene.snapToGrid = Boolean(payload.snapToGrid);
  }
  if (type === "addToken") {
    const token = { id: randomUUID(), name: payload.name || "无名敌人", owner: "DM", kind: "enemy", x: 58, y: 35, color: "#7e4a3b", initials: String(payload.name || "敌").slice(0, 1), hp: 10, maxHp: 10, ac: 12, showHp: true, showAc: false, imageUrl: "", size: 1, footprint: 1, attacks: ["攻击 +2 · 1d6"] };
    state.tokens.push(token);
    state.combat.order.push({ id: token.id, kind: "enemy", name: token.name, score: 10 });
  }
  if (type === "removeToken") {
    state.tokens = state.tokens.filter((item) => item.id !== payload.id);
    state.combat.order = state.combat.order.filter((item) => item.id !== payload.id);
  }
  if (type === "tokenImage") {
    const token = state.tokens.find((item) => item.id === payload.id);
    if (!token) throw new Error("未找到棋子");
    if (!dm && token.owner !== actor) throw new Error("只能修改自己的棋子");
    token.imageUrl = String(payload.imageUrl || "").slice(0, 500);
  }
  if (type === "tokenSize") {
    const token = state.tokens.find((item) => item.id === payload.id);
    if (!token) throw new Error("未找到棋子");
    if (!dm && token.owner !== actor) throw new Error("只能修改自己的棋子");
    token.size = Math.max(.55, Math.min(2.5, Number(payload.size || 1)));
  }
  if (type === "tokenFootprint") {
    const token = state.tokens.find((item) => item.id === payload.id);
    if (!token) throw new Error("未找到棋子");
    if (!dm && token.owner !== actor) throw new Error("只能修改自己的棋子");
    token.footprint = Math.max(1, Math.min(3, Math.round(Number(payload.footprint || 1))));
  }
  if (type === "enemyHp") {
    const token = state.tokens.find((item) => item.id === payload.id && item.kind === "enemy");
    if (!token) throw new Error("未找到敌人");
    if (payload.maxHp !== undefined) token.maxHp = Math.max(1, Math.min(999, Number(payload.maxHp)));
    token.hp = Math.max(0, Math.min(token.maxHp, payload.value !== undefined ? Number(payload.value) : token.hp + Number(payload.delta || 0)));
  }
  if (type === "enemyAc") {
    const token = state.tokens.find((item) => item.id === payload.id && item.kind === "enemy");
    if (!token) throw new Error("未找到敌人");
    token.ac = Math.max(0, Math.min(99, Number(payload.value)));
  }
  if (type === "enemyUpdate") {
    const token = state.tokens.find((item) => item.id === payload.id && item.kind === "enemy");
    if (!token) throw new Error("未找到敌人");
    token.name = String(payload.name || token.name).trim().slice(0, 40) || token.name;
    token.initials = token.name.slice(0, 1);
    token.maxHp = bounded(payload.maxHp, 1, 9999, token.maxHp);
    token.hp = bounded(payload.hp, 0, token.maxHp, token.hp);
    token.ac = bounded(payload.ac, 0, 99, token.ac);
    token.attacks = cleanList(payload.attacks, 12, 120);
    const combatant = state.combat.order.find((item) => item.id === token.id);
    if (combatant) combatant.name = token.name;
  }
  if (type === "enemyVisibility") {
    const token = state.tokens.find((item) => item.id === payload.id && item.kind === "enemy");
    if (!token) throw new Error("未找到敌人");
    if (!["showHp", "showAc"].includes(payload.field)) throw new Error("未知的显示选项");
    token[payload.field] = Boolean(payload.value);
  }
  if (type === "drawing") {
    if (!dm && !state.settings.allowPlayerDrawing) throw new Error("DM 尚未开放玩家画笔");
    const points = (payload.points || []).slice(0, 160).map((point) => ({ x: Math.max(0, Math.min(100, Number(point.x))), y: Math.max(0, Math.min(100, Number(point.y))) }));
    if (points.length < 2) throw new Error("画笔轨迹过短");
    state.drawings.push({ id: randomUUID(), owner: dm ? "DM" : actor, points, color: /^#[0-9a-f]{6}$/i.test(payload.color) ? payload.color : "#d9b96e", width: Math.max(1, Math.min(12, Number(payload.width || 3))) });
    state.drawings = state.drawings.slice(-80);
  }
  if (type === "undoDrawing") {
    if (dm) state.drawings.pop();
    else {
      const index = state.drawings.findLastIndex((drawing) => drawing.owner === actor);
      if (index >= 0) state.drawings.splice(index, 1);
    }
  }
  if (type === "clearDrawings") state.drawings = [];
  if (type === "ping") {
    state.pings.push({ id: randomUUID(), actor, x: bounded(payload.x, 0, 100, 50), y: bounded(payload.y, 0, 100, 50), color: dm ? "#d7845e" : "#79aeb7", time: Date.now() });
    state.pings = state.pings.slice(-12);
  }
  if (type === "campaignSettings") {
    if (payload.allowPlayerDrawing !== undefined) state.settings.allowPlayerDrawing = Boolean(payload.allowPlayerDrawing);
  }
  if (type === "journalUpdate") {
    if (payload.objective !== undefined) state.journal.objective = String(payload.objective).trim().slice(0, 300);
    if (payload.clues !== undefined) state.journal.clues = (payload.clues || []).map((item) => String(item).trim().slice(0, 200)).filter(Boolean).slice(0, 20);
  }
  if (type === "partyNotes") state.journal.partyNotes = String(payload.text || "").slice(0, 3000);
  if (type === "endTurn") {
    if (!state.combat.active || !state.combat.order.length) throw new Error("当前没有进行中的战斗");
    const current = state.combat.order[state.combat.turnIndex];
    if (!dm) {
      const character = current.kind === "character" ? state.characters.find((item) => item.id === current.id) : null;
      if (!character || character.player !== actor) throw new Error("还没有轮到你结束回合");
    }
    state.combat.turnIndex += 1;
    if (state.combat.turnIndex >= state.combat.order.length) {
      state.combat.turnIndex = 0;
      state.combat.round += 1;
    }
    const next = state.combat.order[state.combat.turnIndex];
    state.log.push({ id: randomUUID(), type: "system", actor: "战斗", text: `${actor} 结束回合。现在轮到 ${next.name}。`, time: Date.now() });
  }
  if (type === "resetCombat") {
    state.combat.active = true;
    state.combat.round = 1;
    state.combat.turnIndex = 0;
  }
  if (type === "combatOrder") {
    const currentId = state.combat.order[state.combat.turnIndex]?.id;
    const valid = new Map(state.combat.order.map((item) => [item.id, item]));
    const order = (Array.isArray(payload.order) ? payload.order : []).map((item) => {
      const existing = valid.get(String(item.id));
      return existing ? { ...existing, score: bounded(item.score, -20, 99, existing.score) } : null;
    }).filter(Boolean);
    if (order.length !== valid.size) throw new Error("先攻列表不完整");
    state.combat.order = order;
    state.combat.turnIndex = Math.max(0, state.combat.order.findIndex((item) => item.id === currentId));
  }
  if (type === "rollInitiative") {
    for (const item of state.combat.order) {
      const character = item.kind === "character" ? state.characters.find((entry) => entry.id === item.id) : null;
      item.score = 1 + Math.floor(Math.random() * 20) + Number(character?.initiative || 0);
    }
    state.combat.order.sort((a, b) => b.score - a.score);
    state.combat.turnIndex = 0;
    state.combat.round = 1;
    state.combat.active = true;
  }
  state.log = state.log.slice(-120);
  return state;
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
