import { bounded } from "./game-actions.mjs";

const randomUUID = () => crypto.randomUUID();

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

export { initialState, normalizeState };
