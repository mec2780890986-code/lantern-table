import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const port = 3199;
const base = `http://127.0.0.1:${port}`;

async function waitForServer() {
  for (let index = 0; index < 40; index += 1) {
    try { const response = await fetch(base); if (response.ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("测试服务器没有启动");
}

async function openSession(campaign, actor, role = "player", dmKey = "", roomPassword = "table-pass", createRoom = false, playerKey = `device-key-${campaign}-${actor}-0123456789`) {
  const response = await fetch(`${base}/api/session?campaign=${campaign}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ actor, role, dmKey, roomPassword, createRoom, playerKey })
  });
  const result = await response.json();
  return { response, result };
}

async function api(campaign, path, token, options = {}) {
  return fetch(`${base}${path}${path.includes("?") ? "&" : "?"}campaign=${campaign}`, {
    ...options,
    headers: { ...(options.headers || {}), ...(token ? { "x-session-token": token } : {}) }
  });
}

async function act(campaign, token, type, payload = {}, spoof = {}) {
  return api(campaign, "/api/action", token, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, payload, ...spoof })
  });
}

test("client includes four persistent themes, dice reveal, and public launcher", async () => {
  const [html, app, styles, publicLauncher, funnelHelper] = await Promise.all([
    readFile(join(process.cwd(), "public", "index.html"), "utf8"),
    readFile(join(process.cwd(), "public", "app.js"), "utf8"),
    readFile(join(process.cwd(), "public", "styles.css"), "utf8"),
    readFile(join(process.cwd(), "scripts", "start-public.ps1"), "utf8"),
    readFile(join(process.cwd(), "scripts", "tailscale-funnel-admin.ps1"), "utf8")
  ]);
  assert.equal((html.match(/data-theme-choice=/g) || []).length, 4);
  assert.match(html, /id="themeButton"/);
  assert.match(html, /id="diceAnimation"/);
  assert.match(app, /localStorage\.setItem\("lantern:theme"/);
  assert.match(app, /function animateNewestRoll/);
  assert.match(app, /function bindInlineTitle/);
  assert.match(app, /characterQuickUpdate/);
  assert.match(html, /id="toggleLeftRailButton"/);
  assert.match(styles, /html\[data-theme="warroom"\]/);
  assert.match(styles, /html\[data-theme="astrolabe"\]/);
  assert.match(styles, /html\[data-theme="archive"\]/);
  assert.match(styles, /--map-frame-inset:24px/);
  assert.match(styles, /--map-frame-inset-x:92px/);
  assert.match(styles, /grid-template-columns:minmax\(0,1fr\) 46px/);
  assert.match(app, /const frameInset =/);
  assert.match(app, /archiveRoster/);
  assert.match(html, /class="archive-evidence"/);
  assert.match(styles, /@keyframes diceToss/);
  assert.match(styles, /workspace\.left-collapsed/);
  assert.match(styles, /v0\.9\.4 · 地下城档案库移动端重排/);
  assert.match(styles, /workspace\.left-collapsed\.right-collapsed[\s\S]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(styles, /html\[data-theme="archive"\] \.table-stage \{ order:1; min-height:0; \}/);
  assert.match(styles, /html\[data-theme="archive"\] body\.player-mode \.tabs \{ grid-template-columns:repeat\(2,minmax\(0,1fr\)\); \}/);
  assert.match(publicLauncher, /Start-Process.+-Verb RunAs/);
  assert.match(publicLauncher, /ParentProcessId/);
  assert.match(funnelHelper, /funnel --bg 3000/);
  assert.match(funnelHelper, /funnel reset/);
  assert.ok(funnelHelper.includes("'https://[a-zA-Z0-9.-]+\\.ts\\.net'"));
});

test("server sessions enforce DM and player permissions", async (t) => {
  const testRoot = join(process.cwd(), ".test-data");
  await mkdir(testRoot, { recursive: true });
  const dataDir = await mkdtemp(join(testRoot, "lantern-table-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, DM_KEY: "test-key" },
    stdio: "ignore"
  });
  t.after(async () => { child.kill("SIGTERM"); await rm(testRoot, { recursive: true, force: true }); });
  await waitForServer();

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, "0.9.4");
  const home = await fetch(base);
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  assert.match(home.headers.get("content-security-policy"), /frame-ancestors 'none'/);

  assert.equal((await api("test", "/api/state", "")).status, 401);
  assert.equal((await openSession("missing", "莉娅")).response.status, 404);
  assert.equal((await openSession("short", "渡鸦", "dm", "test-key", "abc", true)).response.status, 400);

  const created = await openSession("test", "渡鸦", "dm", "test-key", "table-pass", true);
  assert.equal(created.response.status, 201);
  const dm = created.result.token;
  const invalidRoomPassword = await openSession("test", "莉娅", "player", "", "wrong-pass");
  assert.equal(invalidRoomPassword.response.status, 403);
  const invalidDm = await openSession("test", "冒牌 DM", "dm", "wrong-key", "table-pass");
  assert.equal(invalidDm.response.status, 403);

  const lyra = (await openSession("test", "莉娅")).result.token;
  const borin = (await openSession("test", "博林")).result.token;
  assert.ok(lyra && borin && dm);
  assert.equal((await openSession("test", "莉娅", "player", "", "table-pass", false, "different-device-key-0123456789")).response.status, 403);

  const validated = await api("test", "/api/session", dm).then((response) => response.json());
  assert.equal(validated.role, "dm");
  assert.equal(validated.actor, "渡鸦");

  const initial = await api("test", "/api/state", lyra).then((response) => response.json());
  assert.equal(initial.name, "烬落堡之夜");
  assert.equal(initial.characters.length, 3);
  assert.equal(initial.tokens.find((token) => token.kind === "enemy").ac, undefined);

  const rolled = await act("test", lyra, "roll", { expression: "1d20+5", mode: "advantage", label: "隐匿" }, { actor: "伪造姓名", role: "dm", dmKey: "test-key" }).then((response) => response.json());
  assert.equal(rolled.log.at(-1).actor, "莉娅");
  assert.equal(rolled.log.at(-1).expression, "1d20+5");
  assert.equal(rolled.log.at(-1).rolls.length, 2);

  const spoofedDm = await act("test", lyra, "fog", { index: 7 }, { role: "dm", dmKey: "test-key" });
  assert.equal(spoofedDm.status, 400);
  const dmFog = await act("test", dm, "fog", { index: 7 });
  assert.equal(dmFog.status, 200);
  assert.ok((await dmFog.json()).fog.includes(7));

  const enemyId = initial.tokens.find((token) => token.kind === "enemy").id;
  assert.equal((await act("test", dm, "enemyVisibility", { id: enemyId, field: "showAc", value: true })).status, 200);
  const updatedEnemy = await act("test", dm, "enemyUpdate", { id: enemyId, name: "黑棘狼", hp: 24, maxHp: 25, ac: 16, attacks: ["撕咬 +5 · 2d4+3", "扑倒 +5"] }).then((response) => response.json());
  assert.equal(updatedEnemy.tokens.find((token) => token.id === enemyId).maxHp, 25);
  assert.deepEqual(updatedEnemy.tokens.find((token) => token.id === enemyId).attacks, ["撕咬 +5 · 2d4+3", "扑倒 +5"]);
  const visibleToPlayer = await api("test", "/api/state", lyra).then((response) => response.json());
  assert.equal(visibleToPlayer.tokens.find((token) => token.id === enemyId).ac, 16);
  assert.equal(visibleToPlayer.tokens.find((token) => token.id === enemyId).attacks, undefined);

  const scaledMap = await act("test", dm, "scene", { mapFit: "custom", mapScale: 2.25 }).then((response) => response.json());
  assert.equal(scaledMap.scene.mapFit, "custom");
  assert.equal(scaledMap.scene.mapScale, 2.25);

  const upload = await api("test", "/api/upload", lyra, {
    method: "POST",
    headers: { "content-type": "image/png", "x-upload-purpose": "token" },
    body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  });
  assert.equal(upload.status, 201);
  const uploaded = await upload.json();
  assert.equal((await fetch(`${base}${uploaded.url}`)).status, 200);
  assert.equal((await act("test", lyra, "tokenImage", { id: "t-lyra", imageUrl: uploaded.url })).status, 200);

  const characterUpdate = await act("test", lyra, "characterUpdate", { id: "c-lyra", name: "莉娅", className: "游荡者", level: 4, hp: 22, maxHp: 28, tempHp: 3, ac: 16, initiative: 6, speed: 30, proficiency: 2, attributes: { str: 9, dex: 18, con: 12, int: 14, wis: 13, cha: 11 }, actions: ["短剑 +6 · 1d6+4"], resources: [{ name: "幸运点", current: 1, max: 2 }] });
  assert.equal(characterUpdate.status, 200);
  assert.equal((await characterUpdate.json()).characters.find((character) => character.id === "c-lyra").level, 4);
  assert.equal((await act("test", lyra, "characterUpdate", { id: "c-borin", name: "被篡改" })).status, 400);
  const quickUpdated = await act("test", lyra, "characterQuickUpdate", { id: "c-lyra", hp: 25, maxHp: 32, ac: 17, speed: 35 }).then((response) => response.json());
  assert.equal(quickUpdated.characters.find((character) => character.id === "c-lyra").maxHp, 32);
  assert.equal(quickUpdated.characters.find((character) => character.id === "c-lyra").ac, 17);
  assert.equal((await act("test", lyra, "characterQuickUpdate", { id: "c-borin", hp: 1 })).status, 400);
  const resourceUpdated = await act("test", lyra, "resourceUpdate", { id: "c-lyra", index: 0, delta: -1 }).then((response) => response.json());
  assert.equal(resourceUpdated.characters.find((character) => character.id === "c-lyra").resources[0].current, 0);
  assert.equal((await act("test", dm, "scene", { campaignName: "灰烬王冠", name: "钟楼下层" })).status, 200);
  const renamedState = await api("test", "/api/state", dm).then((response) => response.json());
  assert.equal(renamedState.name, "灰烬王冠");
  assert.equal(renamedState.scene.name, "钟楼下层");

  assert.equal((await act("test", lyra, "tokenFootprint", { id: "t-lyra", footprint: 2 })).status, 200);
  const snapped = await act("test", lyra, "moveToken", { id: "t-lyra", x: 30, y: 30 }).then((response) => response.json());
  assert.equal(snapped.tokens.find((token) => token.id === "t-lyra").x, 31.25);
  assert.equal(snapped.tokens.find((token) => token.id === "t-lyra").y, 30);

  const playerDrawing = await act("test", lyra, "drawing", { color: "#73a3aa", width: 3, points: [{ x: 25, y: 25 }, { x: 30, y: 30 }] }).then((response) => response.json());
  assert.equal(playerDrawing.drawings.at(-1).owner, "莉娅");
  assert.equal((await act("test", dm, "campaignSettings", { allowPlayerDrawing: false })).status, 200);
  assert.equal((await act("test", lyra, "drawing", { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] })).status, 400);

  assert.equal((await act("test", dm, "journalUpdate", { objective: "找到密室", clues: ["钟声来自地下"] })).status, 200);
  assert.equal((await act("test", lyra, "partyNotes", { text: "下次先检查祭坛。" })).status, 200);

  const combatState = await api("test", "/api/state", dm).then((response) => response.json());
  const reversedOrder = [...combatState.combat.order].reverse().map((item, index) => ({ id: item.id, score: index + 10 }));
  assert.equal((await act("test", dm, "combatOrder", { order: reversedOrder })).status, 200);
  assert.equal((await act("test", lyra, "endTurn")).status, 400);
  const ended = await act("test", borin, "endTurn").then((response) => response.json());
  assert.equal(ended.combat.turnIndex, 4);

  assert.equal((await api("test", "/api/export", lyra)).status, 403);
  const backupResponse = await api("test", "/api/export", dm);
  assert.equal(backupResponse.status, 200);
  const backup = await backupResponse.json();
  assert.equal(backup.format, "lantern-table-bundle");
  assert.equal(backup.assets.length, 1);

  const otherDm = (await openSession("other-room", "另一位 DM", "dm", "other-key", "other-pass", true)).result.token;
  const otherState = await api("other-room", "/api/state", otherDm).then((response) => response.json());
  assert.notEqual(otherState.journal.objective, "找到密室");
  assert.equal((await api("other-room", "/api/state", dm)).status, 401);

  const restoredDm = (await openSession("restored", "渡鸦", "dm", "test-key", "restore-pass", true)).result.token;
  const restoreResponse = await api("restored", "/api/import", restoredDm, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(backup) });
  assert.equal(restoreResponse.status, 200);
  const restored = await restoreResponse.json();
  const restoredImage = restored.tokens.find((token) => token.id === "t-lyra").imageUrl;
  assert.match(restoredImage, /^\/uploads\/restored-restored-/);
  assert.equal((await fetch(`${base}${restoredImage}`)).status, 200);

  assert.equal((await api("test", "/api/session", lyra, { method: "DELETE" })).status, 200);
  assert.equal((await api("test", "/api/state", lyra)).status, 401);

  const claimsResponse = await api("test", "/api/player-claims", dm);
  assert.equal(claimsResponse.status, 200);
  const claims = await claimsResponse.json();
  assert.ok(claims.claims.some((claim) => claim.actor === "莉娅"));
  assert.equal((await api("test", "/api/player-claims", dm, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor: "莉娅" }) })).status, 200);
  assert.equal((await openSession("test", "莉娅", "player", "", "table-pass", false, "new-device-key-0123456789")).response.status, 201);
});
