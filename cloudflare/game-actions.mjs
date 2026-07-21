function isDm(payload) {
  return payload.authenticatedDm === true;
}

const randomUUID = () => crypto.randomUUID();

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

export { applyAction, bounded, dice, stateForSession };
