import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { joinChunks, referencedAssetFilenames, splitChunks } from "../cloudflare/assets.mjs";
import { applyAction, stateForSession } from "../cloudflare/game-actions.mjs";
import { initialState } from "../cloudflare/initial-state.mjs";

test("Cloudflare game core keeps DM permissions and player redaction", () => {
  const state = initialState("cloudflare-test");
  assert.throws(() => applyAction(state, { type: "addToken", actor: "玩家", role: "player" }), /DM 权限/);
  const updated = applyAction(state, { type: "addToken", actor: "主持人", role: "dm", authenticatedDm: true });
  const enemy = updated.tokens.at(-1);
  enemy.showHp = false;
  enemy.showAc = false;
  const visible = stateForSession(updated, { role: "player" }).tokens.at(-1);
  assert.equal(visible.hp, undefined);
  assert.equal(visible.ac, undefined);
  assert.equal(visible.attacks, undefined);
});

test("Cloudflare deployment routes APIs before static assets", async () => {
  const config = JSON.parse((await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8")).replace(/^\s*\/\/.*$/gm, ""));
  assert.deepEqual(config.assets.run_worker_first, ["/api/*", "/uploads/*"]);
  assert.equal(config.durable_objects.bindings[0].class_name, "CampaignRoom");
  assert.equal(config.r2_buckets, undefined);
  const client = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(client, /realtimeTransport === "websocket" \? new WebSocket/);
});

test("Cloudflare image chunks round-trip without corruption", () => {
  const original = Uint8Array.from({ length: 8_000_000 }, (_, index) => index % 251);
  const chunks = splitChunks(original);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.byteLength < 2_000_000));
  assert.deepEqual(joinChunks(chunks), original);
});

test("Cloudflare asset cleanup keeps only images referenced by room state", () => {
  const state = initialState("asset-test");
  state.scene.mapUrl = "/uploads/asset-test/map.webp";
  state.tokens.push({ imageUrl: "/uploads/asset-test/token.png" });
  state.characters.push({ portraitUrl: "https://example.com/external.jpg" });
  assert.deepEqual([...referencedAssetFilenames(state)].sort(), ["map.webp", "token.png"]);
});
