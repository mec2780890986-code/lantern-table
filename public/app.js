let room = new URLSearchParams(location.search).get("room")?.replace(/[^a-z0-9_-]/gi, "").toLowerCase() || "emberfall";
const api = (path) => `${path}${path.includes("?") ? "&" : "?"}campaign=${encodeURIComponent(room)}`;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const themeOptions = {
  ember: { label:"烛火羊皮", icon:"☼", color:"#15120f" },
  warroom: { label:"冒险者作战桌", icon:"⚔", color:"#1b100a" },
  astrolabe: { label:"秘法观星台", icon:"✧", color:"#07121d" },
  archive: { label:"地下城档案库", icon:"▤", color:"#d8cfb9" }
};

let state = null;
let actor = localStorage.getItem(`lantern:${room}:actor`) || "莉娅";
let role = localStorage.getItem(`lantern:${room}:role`) || "player";
let sessionToken = sessionStorage.getItem(`lantern:${room}:session`) || "";
let eventStream = null;
let realtimeTransport = "sse";
let reconnectCheckTimer = null;
let selectedCharacter = null;
let rollMode = "normal";
let fogEditing = false;
let dragToken = null;
let mapPan = null;
let drawingDraft = null;
let measureDraft = null;
let measureTimer = null;
let fogSelection = null;
let activeTool = "select";
let drawColor = "#d9b96e";
let selectedTokenId = null;
let gridCols = 8;
let gridRows = 6;
let tokenCellPx = 52;
let view = { scale: 1, x: 0, y: 0, locked: true };
let toastTimer;
let diceAnimationTimer;
let lastAnimatedRollId = null;
let activeTheme = themeOptions[localStorage.getItem("lantern:theme")] ? localStorage.getItem("lantern:theme") : "ember";
let leftRailHidden = localStorage.getItem("lantern:layout:left") === "hidden";
let rightRailHidden = localStorage.getItem("lantern:layout:right") === "hidden";

const joinDialog = $("#joinDialog");
const joinForm = $("#joinForm");
const nameInput = $("#nameInput");
const dmKeyField = $("#dmKeyField");
const dmKeyInput = $("#dmKeyInput");
const joinRoomInput = $("#joinRoomInput");
const roomPasswordInput = $("#roomPasswordInput");
const createRoomField = $("#createRoomField");
const createRoomInput = $("#createRoomInput");
const mapBoard = $("#mapBoard");
const mapCanvas = $("#mapCanvas");
const mapImage = $("#mapImage");
const drawLayer = $("#drawLayer");
const drawContext = drawLayer.getContext("2d");
const selectionRect = $("#selectionRect");
const tokenLayer = $("#tokenLayer");
const fogLayer = $("#fogLayer");
const pingLayer = $("#pingLayer");
const gameLog = $("#gameLog");

applyTheme(activeTheme);
applyRailLayout();
$("#roomCode").textContent = room.toUpperCase();
joinRoomInput.value = room;
nameInput.value = actor;
$$('[data-role]').forEach((button) => button.classList.toggle("active", button.dataset.role === role));
dmKeyField.classList.toggle("hidden", role !== "dm");
createRoomField.classList.toggle("hidden", role !== "dm");
dmKeyInput.required = role === "dm";

function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("visible"), 2200);
}

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (sessionToken) headers["x-session-token"] = sessionToken;
  const response = await fetch(api(path), { ...options, headers });
  const result = await response.json();
  if (response.status === 401) {
    sessionToken = "";
    sessionStorage.removeItem(`lantern:${room}:session`);
    eventStream?.close();
    if (!joinDialog.open) joinDialog.showModal();
  }
  if (!response.ok) throw new Error(result.error || "操作失败");
  return result;
}

async function action(type, payload = {}) {
  try {
    state = await request("/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type, payload })
    });
    render();
  } catch (error) {
    toast(error.message);
  }
}

async function uploadImage(file, purpose) {
  if (!file) return null;
  if (file.size > 8_000_000) throw new Error("图片不能超过 8 MB");
  const response = await fetch(api("/api/upload"), {
    method: "POST",
    headers: {
      "content-type": file.type,
      "x-session-token": sessionToken,
      "x-upload-purpose": purpose
    },
    body: await file.arrayBuffer()
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "图片上传失败");
  return result.url;
}

function playerKeyFor(targetRoom, targetActor) {
  const storageKey = `lantern:${targetRoom}:player-key:${targetActor}`;
  let key = localStorage.getItem(storageKey);
  if (!key) {
    key = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
    localStorage.setItem(storageKey, key);
  }
  return key;
}

async function loadReleaseMeta() {
  try {
    const response = await fetch("/api/meta");
    const meta = await response.json();
    realtimeTransport = meta.realtimeTransport || "sse";
    const messages = [];
    if (meta.defaultCredentials) messages.push("服务器仍在使用示例密码 lantern，请在正式邀请玩家前完成首次配置。");
    if (meta.cloudSyncedData) messages.push("数据目录位于云同步文件夹，建议改用本机数据目录，避免数据库同步冲突。");
    const notice = $("#releaseNotice");
    if (messages.length) {
      notice.innerHTML = messages.map((message) => `<span>${escapeHtml(message)}</span>`).join("");
      notice.hidden = false;
    }
    $("#releaseVersion").textContent = `v${meta.version}`;
  } catch {}
}

function percent(value, max) { return `${Math.max(0, Math.min(100, (value / max) * 100))}%`; }
function time(value) { return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value)); }
function escapeHtml(value) { return String(value).replace(/[&<>'"]/g, (char) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", "'":"&#39;", '"':"&quot;" }[char])); }
function modifier(score) { const value = Math.floor((Number(score) - 10) / 2); return value >= 0 ? `+${value}` : String(value); }
function editingWithin(panel) { const active = document.activeElement; return panel?.contains(active) && (active.isContentEditable || ["INPUT","TEXTAREA","SELECT"].includes(active.tagName)); }

function applyTheme(theme, announce = false) {
  activeTheme = themeOptions[theme] ? theme : "ember";
  localStorage.setItem("lantern:theme", activeTheme);
  document.documentElement.dataset.theme = activeTheme;
  const option = themeOptions[activeTheme];
  const themeButton = $("#themeButton");
  themeButton.textContent = option.icon;
  themeButton.title = `当前：${option.label} · 点击切换`;
  themeButton.setAttribute("aria-label", `当前主题为${option.label}，点击切换`);
  $('meta[name="theme-color"]').setAttribute("content", option.color);
  $$('[data-theme-choice]').forEach((button) => {
    const selected = button.dataset.themeChoice === activeTheme;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  if (announce) toast(`已切换为${option.label}`);
}

function applyRailLayout() {
  const workspace = $("#workspace");
  workspace.classList.toggle("left-collapsed", leftRailHidden);
  workspace.classList.toggle("right-collapsed", rightRailHidden);
  const leftButton = $("#toggleLeftRailButton");
  const rightButton = $("#toggleRightRailButton");
  leftButton.classList.toggle("active", leftRailHidden);
  rightButton.classList.toggle("active", rightRailHidden);
  leftButton.setAttribute("aria-pressed", String(leftRailHidden));
  rightButton.setAttribute("aria-pressed", String(rightRailHidden));
  leftButton.setAttribute("aria-label", leftRailHidden ? "展开队伍侧栏" : "收起队伍侧栏");
  rightButton.setAttribute("aria-label", rightRailHidden ? "展开资料侧栏" : "收起资料侧栏");
}

function playDiceAnimation(entry) {
  const overlay = $("#diceAnimation");
  const sides = String(entry.expression || "1d20").match(/d(4|6|8|10|12|20|100)/i)?.[1] || "20";
  clearTimeout(diceAnimationTimer);
  overlay.classList.remove("active");
  void overlay.offsetWidth;
  $("#diceAnimationDie").textContent = `D${sides}`;
  $("#diceAnimationActor").textContent = `${entry.actor || "旅人"}掷骰`;
  $("#diceAnimationLabel").textContent = entry.label || entry.expression || "检定";
  $("#diceAnimationResult").textContent = entry.total;
  $("#diceAnimationDetail").textContent = entry.detail || entry.expression || "";
  overlay.classList.add("active");
  overlay.setAttribute("aria-hidden", "false");
  diceAnimationTimer = setTimeout(() => {
    overlay.classList.remove("active");
    overlay.setAttribute("aria-hidden", "true");
  }, 1900);
}

function animateNewestRoll() {
  const newest = state.log.findLast((entry) => entry.type === "roll");
  if (!newest) return;
  if (lastAnimatedRollId === null) {
    lastAnimatedRollId = newest.id;
    return;
  }
  if (newest.id === lastAnimatedRollId) return;
  lastAnimatedRollId = newest.id;
  playDiceAnimation(newest);
}

function renderParty() {
  const party = state.characters.map((character) => {
    const token = state.tokens.find((item) => item.name === character.name) || { color: "#9d8150" };
    const active = selectedCharacter === character.id ? "active" : "";
    return `<button class="party-member ${active}" data-character="${character.id}" style="--member-color:${token.color}">
      <span class="party-avatar">${escapeHtml(character.name.slice(0,1))}</span>
      <span><strong>${escapeHtml(character.name)}</strong><small>${escapeHtml(character.className)}</small></span>
      <span class="hp-mini">${character.hp}/${character.maxHp}<i style="--hp:${percent(character.hp, character.maxHp)}"></i></span>
    </button>`;
  }).join("");
  $("#partyList").innerHTML = party;
  $$("[data-character]").forEach((button) => button.addEventListener("click", () => { selectedCharacter = button.dataset.character; renderParty(); renderCharacter(); }));
  $("#onlineCount").textContent = state.characters.length;
}

function renderCharacter() {
  if (editingWithin($("#characterPanel"))) return;
  const own = state.characters.find((item) => item.player === actor);
  const character = state.characters.find((item) => item.id === selectedCharacter) || own || state.characters[0];
  if (!character) { $("#characterPanel").innerHTML = `<div class="empty-state"><b>尚无角色</b><p>DM 可以在左侧添加一名角色。</p></div>`; return; }
  selectedCharacter = character.id;
  const editable = role === "dm" || character.player === actor;
  const characterToken = state.tokens.find((item) => item.name === character.name);
  const portraitStyle = character.portraitUrl ? `style="background-image:url('${escapeHtml(character.portraitUrl)}')"` : "";
  const abilities = [["力量","str"],["敏捷","dex"],["体质","con"],["智力","int"],["感知","wis"],["魅力","cha"]];
  const archiveRoster = state.characters.map((entry) => {
    const token = state.tokens.find((item) => item.name === entry.name) || { color:"#8f7550" };
    const portrait = entry.portraitUrl ? `style="background-image:url('${escapeHtml(entry.portraitUrl)}')"` : `style="--roster-color:${token.color}"`;
    return `<button class="archive-roster-card ${entry.id === character.id ? "active" : ""}" data-archive-character="${entry.id}">
      <span class="archive-roster-portrait ${entry.portraitUrl ? "has-portrait" : ""}" ${portrait}>${entry.portraitUrl ? "" : escapeHtml(entry.name.slice(0,1))}</span>
      <span class="archive-roster-name"><strong>${escapeHtml(entry.name)}</strong><small>${escapeHtml(entry.className)}</small></span>
      <span class="archive-roster-stat hp"><small>HP</small><b>${entry.hp}/${entry.maxHp}</b></span>
      <span class="archive-roster-stat"><small>AC</small><b>${entry.ac}</b></span>
      <span class="archive-roster-stat"><small>INIT</small><b>${entry.initiative >= 0 ? "+" : ""}${entry.initiative}</b></span>
    </button>`;
  }).join("");
  $("#characterPanel").innerHTML = `
    <div class="archive-roster"><div class="archive-roster-heading"><span>冒险者档案</span><small>${state.characters.length} 份在册</small></div>${archiveRoster}</div>
    <div class="character-hero"><div class="portrait ${character.portraitUrl ? "has-portrait" : ""}" ${portraitStyle}>${character.portraitUrl ? "" : escapeHtml(character.name.slice(0,1))}</div><span class="level-rune">LV ${editable ? `<input data-character-quick="level" type="number" min="1" max="20" value="${character.level}" aria-label="等级" />` : character.level}</span><h2>${escapeHtml(character.name)}</h2><p>${escapeHtml(character.className)} · ${escapeHtml(character.player)}</p>${editable ? `<button id="editCharacterButton" class="edit-character-button">完整档案</button>` : ""}</div>
    <div class="hp-block">
      <div class="hp-label"><span>生命值${editable ? `<small>直接输入</small>` : ""}</span><strong class="hp-inline-values">${editable ? `<input data-character-quick="hp" type="number" min="0" max="999" value="${character.hp}" aria-label="当前生命值" /><i>/</i><input data-character-quick="maxHp" type="number" min="1" max="999" value="${character.maxHp}" aria-label="最大生命值" />` : `${character.hp} / ${character.maxHp}`}</strong></div>
      <div class="hp-bar"><i style="--hp:${percent(character.hp, character.maxHp)}"></i></div>
      <div class="hp-controls"><button data-hp="-1" ${editable ? "" : "disabled"}>−</button><span>${character.hp === 0 ? "倒地" : character.hp <= character.maxHp / 3 ? "负伤" : "状态稳定"}</span><button data-hp="1" ${editable ? "" : "disabled"}>＋</button></div>
    </div>
    <div class="quick-stats editable-stats"><div class="quick-stat">${editable ? `<input data-character-quick="ac" type="number" min="0" max="99" value="${character.ac}" aria-label="护甲等级" />` : `<strong>${character.ac}</strong>`}<small>护甲等级</small></div><div class="quick-stat">${editable ? `<input data-character-quick="initiative" type="number" min="-20" max="30" value="${character.initiative}" aria-label="先攻加值" />` : `<strong>${character.initiative >= 0 ? "+" : ""}${character.initiative}</strong>`}<small>先攻</small></div><div class="quick-stat">${editable ? `<input data-character-quick="speed" type="number" min="0" max="300" value="${character.speed}" aria-label="速度" />` : `<strong>${character.speed}</strong>`}<small>速度</small></div><div class="quick-stat">${editable ? `<input data-character-quick="tempHp" type="number" min="0" max="999" value="${character.tempHp || 0}" aria-label="临时生命值" />` : `<strong>${character.tempHp || 0}</strong>`}<small>临时 HP</small></div></div>
    <div class="ability-grid">${abilities.map(([label,key]) => `<div class="ability"><small>${label}</small><strong>${modifier(character.attributes[key])}</strong><span>${character.attributes[key]}</span></div>`).join("")}</div>
    <div class="section-title"><span>状态</span><span>${editable ? "直接添加或移除" : "当前效果"}</span></div>
    <div class="condition-list">${character.conditions.map((item) => editable ? `<button class="condition" data-condition="${escapeHtml(item)}">${escapeHtml(item)} ×</button>` : `<span class="condition">${escapeHtml(item)}</span>`).join("")}${editable ? `<form id="conditionForm" class="condition-inline-form"><input id="conditionInput" maxlength="20" placeholder="添加状态" aria-label="添加状态" /><button>＋</button></form>` : ""}</div>
    ${character.resources?.length ? `<div class="resource-list"><div class="section-title"><span>职业资源</span><span>${editable ? "直接调整" : "当前 / 上限"}</span></div>${character.resources.map((resource, index) => `<div class="resource-row"><span>${escapeHtml(resource.name)}</span><span class="resource-controls">${editable ? `<button data-resource-delta="-1" data-index="${index}" aria-label="减少${escapeHtml(resource.name)}">−</button>` : ""}<b>${resource.current} / ${resource.max}</b>${editable ? `<button data-resource-delta="1" data-index="${index}" aria-label="增加${escapeHtml(resource.name)}">＋</button>` : ""}</span><i style="--resource:${percent(resource.current, resource.max || 1)}"></i></div>`).join("")}</div>` : ""}
    ${characterToken ? `<div class="token-editor"><div class="token-editor-head"><div class="token-preview" style="${characterToken.imageUrl ? `background-image:url('${characterToken.imageUrl}');background-size:cover;background-position:center` : ""}">${characterToken.imageUrl ? "" : escapeHtml(characterToken.initials)}</div><div><strong>地图棋子</strong><small>${state.scene.snapToGrid ? "拖动后自动吸附" : "当前为自由移动"}</small></div><label class="token-image-label">${characterToken.imageUrl ? "更换" : "导入"}<input id="characterTokenUpload" type="file" accept="image/png,image/jpeg,image/webp" ${editable ? "" : "disabled"} /></label></div><div class="token-scale-row"><span>图像</span><input id="tokenScaleInput" type="range" min="0.55" max="1.25" step="0.05" value="${Math.min(1.25, characterToken.size || 1)}" ${editable ? "" : "disabled"}/><strong>${Math.round(Math.min(1.25, characterToken.size || 1) * 100)}%</strong></div><label class="footprint-row"><span>占格</span><select id="tokenFootprintInput" ${editable ? "" : "disabled"}><option value="1" ${(characterToken.footprint || 1) === 1 ? "selected" : ""}>1 × 1</option><option value="2" ${characterToken.footprint === 2 ? "selected" : ""}>2 × 2</option><option value="3" ${characterToken.footprint === 3 ? "selected" : ""}>3 × 3</option></select></label></div>` : ""}
    <div class="action-section"><div class="section-title"><span>常用动作</span><span>点击掷骰</span></div>${character.actions.map((item) => `<button class="action-item" data-action="${escapeHtml(item)}">${escapeHtml(item)}<span>◇</span></button>`).join("")}</div>`;
  $$('[data-archive-character]', $("#characterPanel")).forEach((button) => button.addEventListener("click", () => { selectedCharacter = button.dataset.archiveCharacter; renderParty(); renderCharacter(); }));
  $("#editCharacterButton")?.addEventListener("click", () => openCharacterEditor(character));
  $$('[data-character-quick]', $("#characterPanel")).forEach((input) => {
    input.addEventListener("change", () => action("characterQuickUpdate", { id:character.id, [input.dataset.characterQuick]:Number(input.value) }));
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); input.blur(); } });
    input.addEventListener("wheel", () => input.blur(), { passive:true });
  });
  $$('[data-hp]', $("#characterPanel")).forEach((button) => button.addEventListener("click", () => action("hp", { id: character.id, delta: Number(button.dataset.hp) })));
  $$('[data-condition]', $("#characterPanel")).forEach((button) => button.addEventListener("click", () => action("removeCondition", { id: character.id, value: button.dataset.condition })));
  $("#conditionForm")?.addEventListener("submit", (event) => { event.preventDefault(); const value = $("#conditionInput").value.trim(); if (value) action("condition", { id: character.id, value }); });
  $$('[data-resource-delta]', $("#characterPanel")).forEach((button) => button.addEventListener("click", () => action("resourceUpdate", { id:character.id, index:Number(button.dataset.index), delta:Number(button.dataset.resourceDelta) })));
  $("#characterTokenUpload")?.addEventListener("change", async (event) => {
    const file = event.target.files[0];
    try {
      toast("正在处理棋子图片……");
      const imageUrl = await uploadImage(file, "token");
      if (imageUrl) {
        const imageResponse = await fetch(imageUrl, { cache: "no-store" });
        if (!imageResponse.ok) throw new Error("图片已经上传，但无法读取");
        await action("tokenImage", { id: characterToken.id, imageUrl });
      }
      toast("棋子图片已经更新");
    } catch (error) { toast(error.message); }
  });
  $("#tokenScaleInput")?.addEventListener("change", (event) => action("tokenSize", { id: characterToken.id, size: Number(event.target.value) }));
  $("#tokenFootprintInput")?.addEventListener("change", (event) => action("tokenFootprint", { id: characterToken.id, footprint: Number(event.target.value) }));
  $$('[data-action]', $("#characterPanel")).forEach((button) => button.addEventListener("click", () => {
    const match = button.dataset.action.match(/([+-]\d+)/);
    action("roll", { expression: `1d20${match?.[1] || ""}`, mode: rollMode, label: button.dataset.action.split("·")[0].trim() });
  }));
}

function openCharacterEditor(character) {
  const fields = $("#characterEditorFields");
  const attributes = [["力量","str"],["敏捷","dex"],["体质","con"],["智力","int"],["感知","wis"],["魅力","cha"]];
  fields.dataset.characterId = character.id;
  fields.dataset.portraitUrl = character.portraitUrl || "";
  fields.innerHTML = `<div class="editor-identity">
      <label class="portrait-upload"><span class="editor-portrait" style="${character.portraitUrl ? `background-image:url('${escapeHtml(character.portraitUrl)}')` : ""}">${character.portraitUrl ? "" : escapeHtml(character.name.slice(0,1))}</span><b>更换头像</b><input id="portraitUploadInput" type="file" accept="image/png,image/jpeg,image/webp" /></label>
      <div><label>角色名<input name="name" maxlength="30" value="${escapeHtml(character.name)}" required /></label><label>玩家称呼<input name="player" maxlength="20" value="${escapeHtml(character.player)}" ${role === "dm" ? "" : "disabled"}/></label></div>
    </div>
    <div class="editor-grid"><label>职业<input name="className" maxlength="40" value="${escapeHtml(character.className)}" /></label><label>等级<input name="level" type="number" min="1" max="20" value="${character.level}" /></label><label>当前 HP<input name="hp" type="number" min="0" max="999" value="${character.hp}" /></label><label>最大 HP<input name="maxHp" type="number" min="1" max="999" value="${character.maxHp}" /></label><label>临时 HP<input name="tempHp" type="number" min="0" max="999" value="${character.tempHp || 0}" /></label><label>AC<input name="ac" type="number" min="0" max="99" value="${character.ac}" /></label><label>先攻<input name="initiative" type="number" min="-20" max="30" value="${character.initiative}" /></label><label>速度<input name="speed" type="number" min="0" max="300" value="${character.speed}" /></label><label>熟练加值<input name="proficiency" type="number" min="0" max="12" value="${character.proficiency || 2}" /></label></div>
    <div class="editor-section-title">六项属性</div><div class="attribute-editor">${attributes.map(([label,key]) => `<label>${label}<input name="attr-${key}" type="number" min="1" max="30" value="${character.attributes[key]}" /></label>`).join("")}</div>
    <div class="editor-textareas"><label>常用动作<small>每行一个，例如：长剑 +5 · 1d8+3</small><textarea name="actions">${escapeHtml(character.actions.join("\n"))}</textarea></label><label>职业资源<small>每行使用“名称 | 当前 | 上限”</small><textarea name="resources">${escapeHtml((character.resources || []).map((item) => `${item.name} | ${item.current} | ${item.max}`).join("\n"))}</textarea></label></div>`;
  $("#removeCharacterButton").classList.toggle("hidden", role !== "dm");
  $("#characterEditorDialog").showModal();
}

function renderMap() {
  const sceneTitle = $("#sceneName");
  const campaignTitle = $("#campaignName");
  if (document.activeElement !== sceneTitle) sceneTitle.textContent = state.scene.name;
  if (document.activeElement !== campaignTitle) campaignTitle.textContent = state.name;
  for (const title of [sceneTitle, campaignTitle]) {
    title.contentEditable = role === "dm" ? "true" : "false";
    title.classList.toggle("editable", role === "dm");
    title.setAttribute("aria-readonly", String(role !== "dm"));
  }
  $("#gridStatus").textContent = state.scene.grid ? "已经开启" : "已经关闭";
  $("#gridLayer").classList.toggle("hidden", !state.scene.grid);
  mapCanvas.style.backgroundImage = "";
  mapImage.className = `map-image ${state.scene.mapUrl ? "" : "hidden"} fit-${state.scene.mapFit || "contain"}`;
  if (state.scene.mapUrl && mapImage.getAttribute("src") !== state.scene.mapUrl) mapImage.src = state.scene.mapUrl;
  mapImage.style.setProperty("--map-scale", state.scene.mapScale || 1);
  $(".terrain").style.display = state.scene.mapUrl ? "none" : "block";

  updateGridGeometry();
  applyMapView();
  renderDrawings();

  fogEditing = activeTool === "fog";
  const canDraw = role === "dm" || state.settings.allowPlayerDrawing;
  fogLayer.classList.toggle("editing", fogEditing && role === "dm");
  drawLayer.classList.toggle("active", ["brush", "measure", "ping"].includes(activeTool) && (activeTool !== "brush" || canDraw));
  $("#fogHint").classList.toggle("visible", fogEditing && role === "dm");
  $("#brushButton").disabled = !canDraw;
  $("#brushPermissionNote").textContent = canDraw ? (role === "dm" ? "共享画笔" : "只能撤销自己的笔迹") : "DM 尚未开放";
  const hints = { brush: canDraw ? "拖动画出共享标记" : "DM 尚未开放玩家画笔", measure: "拖动测量距离 · 每格 5 尺", ping: "点击地图发送信标", select: state.scene.snapToGrid ? "棋子会吸附方格 · 按住 Alt 自由移动" : "棋子自由移动" };
  $("#mapToolHint").textContent = hints[activeTool] || "";
  $("#mapToolHint").classList.toggle("visible", activeTool !== "select" || state.scene.snapToGrid);
  fogLayer.innerHTML = Array.from({ length: gridCols * gridRows }, (_, index) => `<span class="fog-cell ${state.fog.includes(index) ? "revealed" : ""}" data-fog="${index}"></span>`).join("");

  tokenLayer.innerHTML = state.tokens.map((token) => {
    const canMove = role === "dm" || token.owner === actor;
    const showHp = token.kind === "enemy" && (role === "dm" || token.showHp);
    const showAc = token.kind === "enemy" && (role === "dm" || token.showAc);
    const enemyData = showHp || showAc ? `<span class="enemy-data">${showHp ? `<i class="enemy-hp-track" style="--enemy-hp:${percent(token.hp, token.maxHp)}"><b></b></i>` : ""}<em>${showHp ? `HP ${token.hp}/${token.maxHp}` : ""}${showHp && showAc ? " · " : ""}${showAc ? `AC ${token.ac}` : ""}</em></span>` : "";
    const face = token.imageUrl ? `<img class="token-image" src="${escapeHtml(token.imageUrl)}" alt="" draggable="false" />` : `<span class="token-face">${escapeHtml(token.initials)}</span>`;
    return `<button class="token ${token.kind} ${canMove ? "can-move" : ""} ${token.imageUrl ? "has-image" : ""} ${selectedTokenId === token.id ? "selected" : ""}" data-token="${token.id}" data-name="${escapeHtml(token.name)}" style="left:${token.x}%;top:${token.y}%;--token:${token.color};--token-size:${token.size || 1};--footprint:${token.footprint || 1};--token-cell:${tokenCellPx}px" aria-label="${escapeHtml(token.name)}">${face}${enemyData}</button>`;
  }).join("");
  $$('[data-token]', tokenLayer).forEach((token) => token.addEventListener("pointerdown", startDrag));
  pingLayer.innerHTML = (state.pings || []).filter((ping) => Date.now() - ping.time < 8000).map((ping) => `<span class="map-ping" style="left:${ping.x}%;top:${ping.y}%;--ping:${ping.color};--ping-age:-${Date.now() - ping.time}ms"><i></i><b>${escapeHtml(ping.actor)}</b></span>`).join("");
}

function renderDrawings(preview = null) {
  const rect = mapCanvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width / view.scale));
  const height = Math.max(1, Math.round(rect.height / view.scale));
  if (drawLayer.width !== width || drawLayer.height !== height) { drawLayer.width = width; drawLayer.height = height; }
  drawContext.clearRect(0, 0, width, height);
  const strokes = preview ? [...state.drawings, preview] : state.drawings;
  for (const stroke of strokes) {
    if (!stroke.points?.length) continue;
    drawContext.beginPath();
    drawContext.strokeStyle = stroke.color;
    drawContext.lineWidth = stroke.width;
    drawContext.lineCap = "round";
    drawContext.lineJoin = "round";
    stroke.points.forEach((point, index) => {
      const x = point.x / 100 * width;
      const y = point.y / 100 * height;
      if (index === 0) drawContext.moveTo(x, y); else drawContext.lineTo(x, y);
    });
    drawContext.stroke();
  }
  if (measureDraft) {
    const start = measureDraft.start;
    const end = measureDraft.current;
    const sx = start.x / 100 * width, sy = start.y / 100 * height, ex = end.x / 100 * width, ey = end.y / 100 * height;
    const dx = (end.x - start.x) / 100 * gridCols;
    const dy = (end.y - start.y) / 100 * gridRows;
    const cells = Math.max(Math.abs(dx), Math.abs(dy));
    drawContext.save();
    drawContext.setLineDash([7, 5]);
    drawContext.strokeStyle = "#f0cf7e";
    drawContext.lineWidth = 2;
    drawContext.beginPath(); drawContext.moveTo(sx, sy); drawContext.lineTo(ex, ey); drawContext.stroke();
    drawContext.setLineDash([]);
    drawContext.fillStyle = "rgba(22,17,12,.94)";
    drawContext.strokeStyle = "#a27b40";
    const label = `${Math.max(0, Math.round(cells) * 5)} 尺`;
    const mx = (sx + ex) / 2, my = (sy + ey) / 2;
    drawContext.font = "600 13px 'Microsoft YaHei'";
    const labelWidth = drawContext.measureText(label).width + 18;
    drawContext.fillRect(mx - labelWidth / 2, my - 26, labelWidth, 24);
    drawContext.strokeRect(mx - labelWidth / 2, my - 26, labelWidth, 24);
    drawContext.fillStyle = "#f0d9a4";
    drawContext.fillText(label, mx - labelWidth / 2 + 9, my - 9);
    drawContext.restore();
  }
}

function updateGridGeometry() {
  gridCols = Number(state?.scene?.gridCols || 16);
  gridRows = Number(state?.scene?.gridRows || 10);
  const aspect = gridCols / gridRows;
  const boardStyle = getComputedStyle(mapBoard);
  const frameInset = Math.max(0, Number.parseFloat(boardStyle.getPropertyValue("--map-frame-inset")) || 0);
  const frameInsetX = Math.max(0, Number.parseFloat(boardStyle.getPropertyValue("--map-frame-inset-x")) || frameInset);
  const frameInsetY = Math.max(0, Number.parseFloat(boardStyle.getPropertyValue("--map-frame-inset-y")) || frameInset);
  const boardWidth = Math.max(1, mapBoard.clientWidth - frameInsetX * 2);
  const boardHeight = Math.max(1, mapBoard.clientHeight - frameInsetY * 2);
  let width = boardWidth;
  let height = width / aspect;
  if (height > boardHeight) { height = boardHeight; width = height * aspect; }
  mapCanvas.style.width = `${width}px`;
  mapCanvas.style.height = `${height}px`;
  mapCanvas.style.left = `${frameInsetX + (boardWidth - width) / 2}px`;
  mapCanvas.style.top = `${frameInsetY + (boardHeight - height) / 2}px`;
  tokenCellPx = width / gridCols;
  mapCanvas.style.setProperty("--grid-cell-x", `${100 / gridCols}%`);
  mapCanvas.style.setProperty("--grid-cell-y", `${100 / gridRows}%`);
  mapCanvas.style.setProperty("--fog-cols", gridCols);
  mapCanvas.style.setProperty("--fog-rows", gridRows);
}

function applyMapView() {
  mapCanvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  $("#zoomLabel").textContent = `${Math.round(view.scale * 100)}%`;
  $("#lockMapButton").classList.toggle("active", view.locked);
  $("#lockMapButton").textContent = view.locked ? "锁定" : "可移动";
  mapBoard.classList.toggle("pannable", !view.locked);
}

function setZoom(next) {
  view.scale = Math.max(.6, Math.min(2.4, Number(next.toFixed(2))));
  applyMapView();
}

function resetMapView() {
  view = { ...view, scale: 1, x: 0, y: 0 };
  applyMapView();
}

function startDrag(event) {
  const id = event.currentTarget.dataset.token;
  const token = state.tokens.find((item) => item.id === id);
  selectedTokenId = id;
  $$('[data-token]', tokenLayer).forEach((item) => item.classList.toggle("selected", item.dataset.token === id));
  const character = state.characters.find((item) => item.name === token.name);
  if (character) { selectedCharacter = character.id; renderParty(); renderCharacter(); }
  if (!(role === "dm" || token.owner === actor) || activeTool !== "select") return;
  dragToken = { id, element: event.currentTarget };
  dragToken.element.classList.add("dragging");
  dragToken.element.setPointerCapture?.(event.pointerId);
  moveDrag(event);
}
function moveDrag(event) {
  if (!dragToken) return;
  const rect = mapCanvas.getBoundingClientRect();
  let x = Math.max(1, Math.min(99, ((event.clientX - rect.left) / rect.width) * 100));
  let y = Math.max(1, Math.min(99, ((event.clientY - rect.top) / rect.height) * 100));
  const token = state.tokens.find((item) => item.id === dragToken.id);
  const free = event.altKey || !state.scene.snapToGrid;
  if (!free) ({ x, y } = snapPoint(x, y, token?.footprint || 1));
  dragToken.x = x; dragToken.y = y;
  dragToken.free = free;
  dragToken.element.style.left = `${x}%`; dragToken.element.style.top = `${y}%`;
  dragToken.element.classList.toggle("snap-preview", !free);
}
function endDrag() {
  if (!dragToken) return;
  dragToken.element.classList.remove("dragging", "snap-preview");
  action("moveToken", { id: dragToken.id, x: dragToken.x, y: dragToken.y, free: dragToken.free });
  dragToken = null;
}
function snapPoint(x, y, footprint = 1) {
  const size = Math.max(1, Math.min(3, Number(footprint || 1)));
  const cellWidth = 100 / gridCols, cellHeight = 100 / gridRows;
  const col = Math.max(0, Math.min(gridCols - size, Math.floor(x / cellWidth - size / 2 + .5)));
  const row = Math.max(0, Math.min(gridRows - size, Math.floor(y / cellHeight - size / 2 + .5)));
  return { x: (col + size / 2) * cellWidth, y: (row + size / 2) * cellHeight };
}
function startMapPan(event) {
  if (view.locked || activeTool !== "select" || event.target.closest(".token, .map-controls, .fog-cell")) return;
  mapPan = { startX: event.clientX, startY: event.clientY, originX: view.x, originY: view.y };
  mapBoard.classList.add("panning");
}
function moveMapPan(event) {
  if (!mapPan) return;
  view.x = mapPan.originX + event.clientX - mapPan.startX;
  view.y = mapPan.originY + event.clientY - mapPan.startY;
  applyMapView();
}
function endMapPan() {
  mapPan = null;
  mapBoard.classList.remove("panning");
}
window.addEventListener("pointermove", (event) => { moveDrag(event); moveMapPan(event); });
window.addEventListener("pointerup", () => { endDrag(); endMapPan(); });
mapBoard.addEventListener("pointerdown", startMapPan);
mapBoard.addEventListener("wheel", (event) => {
  if (view.locked || event.target.closest(".map-controls")) return;
  event.preventDefault();
  setZoom(view.scale + (event.deltaY < 0 ? .1 : -.1));
}, { passive: false });

function pointOnCanvas(event) {
  const rect = mapCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(100, (event.clientX - rect.left) / rect.width * 100)),
    y: Math.max(0, Math.min(100, (event.clientY - rect.top) / rect.height * 100))
  };
}

drawLayer.addEventListener("pointerdown", (event) => {
  const point = pointOnCanvas(event);
  if (activeTool === "brush") {
    if (role !== "dm" && !state.settings.allowPlayerDrawing) return toast("DM 尚未开放玩家画笔");
    drawingDraft = { points: [point], color: drawColor, width: 3 };
  }
  if (activeTool === "measure") measureDraft = { start: point, current: point };
  if (activeTool === "ping") { action("ping", point); return; }
  drawLayer.setPointerCapture?.(event.pointerId);
});
drawLayer.addEventListener("pointermove", (event) => {
  const point = pointOnCanvas(event);
  if (drawingDraft) {
    const last = drawingDraft.points.at(-1);
    if (Math.hypot(point.x - last.x, point.y - last.y) > .25) drawingDraft.points.push(point);
    renderDrawings(drawingDraft);
  }
  if (measureDraft) { measureDraft.current = point; renderDrawings(); }
});
drawLayer.addEventListener("pointerup", async () => {
  if (drawingDraft) {
    const stroke = drawingDraft;
    drawingDraft = null;
    if (stroke.points.length > 1) await action("drawing", stroke);
    else renderDrawings();
  }
  if (measureDraft) {
    clearTimeout(measureTimer);
    measureTimer = setTimeout(() => { measureDraft = null; renderDrawings(); }, 1800);
  }
});

fogLayer.addEventListener("pointerdown", (event) => {
  if (activeTool !== "fog" || role !== "dm") return;
  const point = pointOnCanvas(event);
  fogSelection = { start: point, current: point };
  fogLayer.setPointerCapture?.(event.pointerId);
  updateSelectionRect();
});
fogLayer.addEventListener("pointermove", (event) => {
  if (!fogSelection) return;
  fogSelection.current = pointOnCanvas(event);
  updateSelectionRect();
});
fogLayer.addEventListener("pointerup", async () => {
  if (!fogSelection) return;
  const cellWidth = 100 / gridCols;
  const cellHeight = 100 / gridRows;
  const startCol = Math.max(0, Math.min(gridCols - 1, Math.floor(Math.min(fogSelection.start.x, fogSelection.current.x) / cellWidth)));
  const endCol = Math.max(0, Math.min(gridCols - 1, Math.floor(Math.max(fogSelection.start.x, fogSelection.current.x) / cellWidth)));
  const startRow = Math.max(0, Math.min(gridRows - 1, Math.floor(Math.min(fogSelection.start.y, fogSelection.current.y) / cellHeight)));
  const endRow = Math.max(0, Math.min(gridRows - 1, Math.floor(Math.max(fogSelection.start.y, fogSelection.current.y) / cellHeight)));
  const indexes = [];
  for (let row = startRow; row <= endRow; row += 1) for (let col = startCol; col <= endCol; col += 1) indexes.push(row * gridCols + col);
  const origin = Math.floor(fogSelection.start.y / cellHeight) * gridCols + Math.floor(fogSelection.start.x / cellWidth);
  const reveal = !state.fog.includes(origin);
  fogSelection = null;
  selectionRect.classList.add("hidden");
  await action("fogBatch", { indexes, reveal });
});

function updateSelectionRect() {
  if (!fogSelection) return;
  const left = Math.min(fogSelection.start.x, fogSelection.current.x);
  const top = Math.min(fogSelection.start.y, fogSelection.current.y);
  selectionRect.style.left = `${left}%`;
  selectionRect.style.top = `${top}%`;
  selectionRect.style.width = `${Math.abs(fogSelection.current.x - fogSelection.start.x)}%`;
  selectionRect.style.height = `${Math.abs(fogSelection.current.y - fogSelection.start.y)}%`;
  selectionRect.classList.remove("hidden");
}

function renderTurnOrder() {
  const combat = state.combat;
  const participants = combat.order.map((item) => {
    const character = item.kind === "character" ? state.characters.find((entry) => entry.id === item.id) : null;
    const token = item.kind === "enemy" ? state.tokens.find((entry) => entry.id === item.id) : state.tokens.find((entry) => entry.name === character?.name);
    return { ...item, name: character?.name || token?.name || item.name, color: token?.color || "#8b7650" };
  });
  $("#turnOrder").innerHTML = participants.map((item, index) => `<div class="turn-card ${index === combat.turnIndex ? "active" : ""}" style="--turn-color:${item.color}"><b>${escapeHtml(item.name.slice(0,1))}</b><span>${escapeHtml(item.name)}</span><em>${item.score}</em></div>`).join("");
  $("#roundPill").textContent = `第 ${combat.round} 轮`;
  $("#roundPill").classList.toggle("active", combat.active);
  const current = combat.order[combat.turnIndex];
  const currentCharacter = current?.kind === "character" ? state.characters.find((item) => item.id === current.id) : null;
  const canEnd = role === "dm" || currentCharacter?.player === actor;
  const endButton = $("#endTurnButton");
  endButton.disabled = !combat.active || !canEnd;
  endButton.classList.toggle("ready", combat.active && canEnd);
  endButton.textContent = !combat.active ? "战斗未开始" : canEnd ? (role === "dm" ? "推进到下一位" : "结束我的回合") : `等待 ${current?.name || "行动"}`;
}

function renderEnemies() {
  const panel = $("#enemiesPanel");
  if (!panel || role !== "dm") return;
  if (editingWithin(panel)) return;
  const enemies = state.tokens.filter((token) => token.kind === "enemy");
  const currentHp = enemies.reduce((sum, token) => sum + token.hp, 0);
  const maxHp = enemies.reduce((sum, token) => sum + token.maxHp, 0);
  const averageAc = enemies.length ? Math.round(enemies.reduce((sum, token) => sum + token.ac, 0) / enemies.length) : 0;
  const down = enemies.filter((token) => token.hp === 0).length;
  panel.innerHTML = `
    <div class="enemy-summary"><div><strong>${enemies.length}</strong><small>敌人数量</small></div><div><strong>${currentHp}/${maxHp}</strong><small>合计生命</small></div><div><strong>${averageAc}</strong><small>平均 AC</small></div></div>
    <div class="section-title"><span>战场统计</span><span>${down} 名倒地</span></div>
    ${enemies.map((token) => `<article class="enemy-card" data-enemy-card="${token.id}">
      <div class="enemy-card-head"><div class="enemy-mini" style="${token.imageUrl ? `background-image:url('${token.imageUrl}')` : ""}">${token.imageUrl ? "" : escapeHtml(token.initials)}</div><div><strong>${escapeHtml(token.name)}</strong><small>${token.hp === 0 ? "已经倒地" : token.hp <= token.maxHp / 3 ? "重伤" : "仍在战斗"}</small></div><button class="enemy-remove" data-remove-enemy="${token.id}" aria-label="移除 ${escapeHtml(token.name)}">×</button></div>
      <div class="enemy-stat-row"><span>HP</span><button data-enemy-hp="-1" data-id="${token.id}">−</button><strong>${token.hp} / ${token.maxHp}</strong><button data-enemy-hp="1" data-id="${token.id}">＋</button></div>
      <div class="enemy-stat-row"><span>AC</span><button data-enemy-ac="-1" data-id="${token.id}">−</button><strong>${token.ac}</strong><button data-enemy-ac="1" data-id="${token.id}">＋</button></div>
      <div class="enemy-edit-grid"><label>名称<input data-enemy-name="${token.id}" value="${escapeHtml(token.name)}" maxlength="40" /></label><label>当前 HP<input data-enemy-current-hp="${token.id}" type="number" min="0" max="9999" value="${token.hp}" /></label><label>上限 HP<input data-enemy-max-hp="${token.id}" type="number" min="1" max="9999" value="${token.maxHp}" /></label><label>AC<input data-enemy-ac-value="${token.id}" type="number" min="0" max="99" value="${token.ac}" /></label></div>
      <label class="enemy-attacks-edit">快捷攻击<textarea data-enemy-attacks="${token.id}" maxlength="1500" placeholder="每行一个：撕咬 +4 · 1d6+2">${escapeHtml((token.attacks || []).join("\n"))}</textarea></label>
      <button class="save-enemy-data" data-save-enemy="${token.id}">保存怪物数据</button>
      <div class="monster-attacks">${(token.attacks || []).map((attack, index) => `<div><span>${escapeHtml(attack)}</span><button data-enemy-attack="${token.id}" data-index="${index}">命中</button><button data-enemy-damage="${token.id}" data-index="${index}">伤害</button></div>`).join("") || "<small>尚未设置快捷攻击</small>"}</div>
      <div class="token-scale-row"><span>大小</span><input data-enemy-scale="${token.id}" type="range" min="0.55" max="2.5" step="0.05" value="${token.size || 1}"/><strong>${Math.round((token.size || 1) * 100)}%</strong></div>
      <label class="footprint-row"><span>占格</span><select data-enemy-footprint="${token.id}"><option value="1" ${(token.footprint || 1) === 1 ? "selected" : ""}>1 × 1</option><option value="2" ${token.footprint === 2 ? "selected" : ""}>2 × 2</option><option value="3" ${token.footprint === 3 ? "selected" : ""}>3 × 3</option></select></label>
      <div class="enemy-visibility"><button class="visibility-toggle ${token.showHp ? "on" : ""}" data-visibility="showHp" data-id="${token.id}">公开血量<i></i></button><button class="visibility-toggle ${token.showAc ? "on" : ""}" data-visibility="showAc" data-id="${token.id}">公开 AC<i></i></button></div>
      <label class="enemy-token-label">${token.imageUrl ? "更换棋子图片" : "导入棋子图片"}<input data-enemy-upload="${token.id}" type="file" accept="image/png,image/jpeg,image/webp" /></label>
    </article>`).join("") || `<div class="journal-card muted"><p>当前场景没有敌人。使用左侧的“添加敌人”创建一个。</p></div>`}`;

  $$('[data-enemy-hp]', panel).forEach((button) => button.addEventListener("click", () => action("enemyHp", { id: button.dataset.id, delta: Number(button.dataset.enemyHp) })));
  $$('[data-enemy-ac]', panel).forEach((button) => button.addEventListener("click", () => {
    const token = enemies.find((item) => item.id === button.dataset.id);
    action("enemyAc", { id: token.id, value: token.ac + Number(button.dataset.enemyAc) });
  }));
  $$('[data-visibility]', panel).forEach((button) => button.addEventListener("click", () => {
    const token = enemies.find((item) => item.id === button.dataset.id);
    action("enemyVisibility", { id: token.id, field: button.dataset.visibility, value: !token[button.dataset.visibility] });
  }));
  $$('[data-enemy-scale]', panel).forEach((input) => input.addEventListener("change", () => action("tokenSize", { id: input.dataset.enemyScale, size: Number(input.value) })));
  $$('[data-enemy-footprint]', panel).forEach((input) => input.addEventListener("change", () => action("tokenFootprint", { id: input.dataset.enemyFootprint, footprint: Number(input.value) })));
  $$('[data-save-enemy]', panel).forEach((button) => button.addEventListener("click", () => {
    const id = button.dataset.saveEnemy;
    action("enemyUpdate", { id, name:$(`[data-enemy-name="${id}"]`, panel).value, hp:Number($(`[data-enemy-current-hp="${id}"]`, panel).value), maxHp:Number($(`[data-enemy-max-hp="${id}"]`, panel).value), ac:Number($(`[data-enemy-ac-value="${id}"]`, panel).value), attacks:$(`[data-enemy-attacks="${id}"]`, panel).value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) });
    toast("怪物数据已保存");
  }));
  $$('[data-enemy-attack]', panel).forEach((button) => button.addEventListener("click", () => {
    const token = enemies.find((item) => item.id === button.dataset.enemyAttack);
    const attack = token.attacks?.[Number(button.dataset.index)] || "攻击 +0";
    const bonus = attack.match(/([+-]\d+)/)?.[1] || "+0";
    action("roll", { expression:`1d20${bonus}`, mode:rollMode, label:`${token.name} · ${attack.split("·")[0].trim()}` });
  }));
  $$('[data-enemy-damage]', panel).forEach((button) => button.addEventListener("click", () => {
    const token = enemies.find((item) => item.id === button.dataset.enemyDamage);
    const attack = token.attacks?.[Number(button.dataset.index)] || "";
    const damage = attack.match(/·\s*(\d{0,2}d(?:4|6|8|10|12|20|100)(?:[+-]\d{1,3})?)/i)?.[1];
    if (damage) action("roll", { expression:damage, mode:"normal", label:`${token.name} · 伤害` }); else toast("这项攻击没有可识别的伤害骰");
  }));
  $$('[data-enemy-upload]', panel).forEach((input) => input.addEventListener("change", async () => {
    try {
      toast("正在处理敌人棋子图片……");
      const imageUrl = await uploadImage(input.files[0], "token");
      if (imageUrl) {
        const imageResponse = await fetch(imageUrl, { cache: "no-store" });
        if (!imageResponse.ok) throw new Error("图片已经上传，但无法读取");
        await action("tokenImage", { id: input.dataset.enemyUpload, imageUrl });
      }
      toast("敌人棋子图片已经更新");
    } catch (error) { toast(error.message); }
  }));
  $$('[data-remove-enemy]', panel).forEach((button) => button.addEventListener("click", () => {
    if (confirm("从场景中移除这个敌人？")) action("removeToken", { id: button.dataset.removeEnemy });
  }));
}

function renderJournal() {
  const panel = $("#journalPanel");
  if (editingWithin(panel)) return;
  const journal = state.journal;
  if (role === "dm") {
    panel.innerHTML = `<div class="journal-edit">
      <div class="section-title"><span>DM 战役记录</span><span>玩家将同步看到</span></div>
      <label>当前目标<textarea id="objectiveInput" maxlength="300">${escapeHtml(journal.objective)}</textarea></label>
      <label>已知线索<div id="clueEditor" class="clue-editor">${journal.clues.map((clue, index) => `<div class="clue-row"><input value="${escapeHtml(clue)}" maxlength="200" aria-label="线索 ${index + 1}"/><button data-remove-clue aria-label="删除线索">×</button></div>`).join("")}</div></label>
      <button id="addClueButton" class="add-clue-button">＋ 添加线索</button>
      <div class="journal-edit-actions"><button id="saveJournalButton">保存目标与线索</button></div>
      <label class="party-notes">队伍共享笔记<textarea id="partyNotesInput" maxlength="3000">${escapeHtml(journal.partyNotes)}</textarea></label>
      <div class="journal-edit-actions"><button id="savePartyNotesButton">保存共享笔记</button></div>
      <div class="save-state">修改后立即同步给全桌</div>
    </div>`;
  } else {
    panel.innerHTML = `<div class="journal-card"><span class="eyebrow">当前目标</span><h3>${escapeHtml(journal.objective)}</h3></div>
      <div class="journal-card muted"><span class="eyebrow">已知线索</span><ul>${journal.clues.map((clue) => `<li>${escapeHtml(clue)}</li>`).join("") || "<li>尚未发现线索</li>"}</ul></div>
      <label class="party-notes"><span class="eyebrow">队伍共享笔记</span><textarea id="partyNotesInput" maxlength="3000" placeholder="记录需要全队记住的名字、地点和约定……">${escapeHtml(journal.partyNotes)}</textarea></label>
      <div class="journal-edit-actions"><button id="savePartyNotesButton">保存队伍笔记</button></div>`;
  }
  $$('[data-remove-clue]', panel).forEach((button) => button.addEventListener("click", () => button.closest(".clue-row").remove()));
  $("#addClueButton")?.addEventListener("click", () => {
    $("#clueEditor").insertAdjacentHTML("beforeend", `<div class="clue-row"><input maxlength="200" placeholder="输入新线索"/><button data-remove-clue aria-label="删除线索">×</button></div>`);
    const rows = $$(".clue-row", $("#clueEditor"));
    rows.at(-1).querySelector("button").addEventListener("click", () => rows.at(-1).remove());
    rows.at(-1).querySelector("input").focus();
  });
  $("#saveJournalButton")?.addEventListener("click", () => {
    const clues = $$(".clue-row input", panel).map((input) => input.value.trim()).filter(Boolean);
    action("journalUpdate", { objective: $("#objectiveInput").value, clues });
    toast("目标与线索已保存");
  });
  $("#savePartyNotesButton")?.addEventListener("click", () => {
    action("partyNotes", { text: $("#partyNotesInput").value });
    toast("共享笔记已保存");
  });
}

function renderRoleChrome() {
  document.body.classList.toggle("player-mode", role !== "dm");
  document.body.classList.toggle("dm-mode", role === "dm");
  $("#roleBanner").innerHTML = role === "dm" ? `<span>DM</span><div><small>权限已经验证</small><strong>地下城主持</strong></div>` : `<span>PL</span><div><small>当前身份</small><strong>${escapeHtml(actor)}的桌边</strong></div>`;
  $("#accountInitial").textContent = actor.slice(0, 1) || "旅";
  $("#accountName").textContent = actor;
  const journalTab = $('[data-tab="journal"]');
  const characterTab = $('[data-tab="character"]');
  journalTab.textContent = role === "dm" ? "战役记录" : "目标线索";
  characterTab.textContent = role === "dm" ? "角色查看" : "我的角色";
}

function renderLog() {
  const nearBottom = gameLog.scrollHeight - gameLog.scrollTop - gameLog.clientHeight < 70;
  gameLog.innerHTML = state.log.map((entry) => {
    if (entry.type === "roll") return `<div class="log-entry roll"><span class="actor">${escapeHtml(entry.actor)}</span><span class="message"><span>${escapeHtml(entry.label)}：${escapeHtml(entry.detail)}</span><b class="roll-result">${entry.total}</b></span></div>`;
    return `<div class="log-entry ${entry.type}"><span class="actor">${entry.type === "system" ? time(entry.time) : escapeHtml(entry.actor)}</span><span class="message">${escapeHtml(entry.text)}</span></div>`;
  }).join("");
  if (nearBottom) gameLog.scrollTop = gameLog.scrollHeight;
}

function render() {
  if (!state) return;
  renderRoleChrome();
  renderParty(); renderCharacter(); renderMap(); renderTurnOrder(); renderEnemies(); renderJournal(); renderLog();
  animateNewestRoll();
  $("#connectionBadge").classList.remove("offline");
  $("#connectionBadge").innerHTML = "<i></i> 已同步";
}

function connect() {
  eventStream?.close();
  const url = new URL(api("/api/events"), location.origin);
  url.searchParams.set("session", sessionToken);
  if (realtimeTransport === "websocket") url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  eventStream = realtimeTransport === "websocket" ? new WebSocket(url) : new EventSource(url);
  eventStream.onmessage = (event) => { state = JSON.parse(event.data); render(); };
  eventStream.onerror = () => {
    $("#connectionBadge").classList.add("offline");
    $("#connectionBadge").innerHTML = "<i></i> 正在重连";
    clearTimeout(reconnectCheckTimer);
    reconnectCheckTimer = setTimeout(async () => {
      try { await request("/api/session"); } catch (error) { if (!sessionToken) toast("服务已重启，请重新验证身份"); }
    }, 1200);
  };
}

function setActiveTool(tool) {
  if (tool === "fog" && role !== "dm") return;
  if (tool === "brush" && role !== "dm" && !state.settings.allowPlayerDrawing) return toast("DM 尚未开放玩家画笔");
  activeTool = tool;
  $("#selectToolButton")?.classList.toggle("active", tool === "select");
  $("#brushButton")?.classList.toggle("active", tool === "brush");
  $("#measureButton")?.classList.toggle("active", tool === "measure");
  $("#pingButton")?.classList.toggle("active", tool === "ping");
  $("#fogButton")?.classList.toggle("active", tool === "fog");
  $("#drawOptions")?.classList.toggle("hidden", tool !== "brush");
  if (tool !== "select") endMapPan();
  renderMap();
}

function openQuickCreate(kind, anchor) {
  $(".quick-create-row")?.remove();
  const form = document.createElement("form");
  const enemy = kind === "enemy";
  form.className = "quick-create-row";
  form.innerHTML = `<input maxlength="30" required placeholder="${enemy ? "敌人名称，例如：腐狼" : "角色名称，例如：艾琳"}" aria-label="${enemy ? "敌人名称" : "角色名称"}" /><button type="submit">添加</button><button type="button" data-cancel aria-label="取消">×</button>`;
  anchor.insertAdjacentElement("afterend", form);
  const input = $("input", form);
  input.focus();
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    form.remove();
    action(enemy ? "addToken" : "addCharacter", enemy ? { name } : { name, player:name });
  });
  $("[data-cancel]", form).addEventListener("click", () => form.remove());
  input.addEventListener("keydown", (event) => { if (event.key === "Escape") form.remove(); });
}

function bindInlineTitle(element, field) {
  const currentValue = () => field === "campaignName" ? state.name : state.scene.name;
  element.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); element.blur(); }
    if (event.key === "Escape") { element.textContent = currentValue(); element.blur(); }
  });
  element.addEventListener("input", () => {
    if (element.textContent.length > 80) element.textContent = element.textContent.slice(0, 80);
  });
  element.addEventListener("blur", () => {
    if (role !== "dm" || !state) return;
    const value = element.textContent.replace(/\s+/g, " ").trim();
    if (!value) { element.textContent = currentValue(); return; }
    if (value !== currentValue()) action("scene", field === "campaignName" ? { campaignName:value } : { name:value });
  });
}

$$('[data-role]').forEach((button) => button.addEventListener("click", () => {
  role = button.dataset.role;
  $$('[data-role]').forEach((item) => item.classList.toggle("active", item === button));
  dmKeyField.classList.toggle("hidden", role !== "dm");
  createRoomField.classList.toggle("hidden", role !== "dm");
  dmKeyInput.required = role === "dm";
}));
joinForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const requestedActor = nameInput.value.trim() || "旅人";
  const requestedRoom = joinRoomInput.value.replace(/[^a-z0-9_-]/gi, "").toLowerCase() || "emberfall";
  try {
    const response = await fetch(`/api/session?campaign=${encodeURIComponent(requestedRoom)}`, { method:"POST", headers:{ "content-type":"application/json" }, body:JSON.stringify({ actor:requestedActor, role, roomPassword:roomPasswordInput.value, dmKey:role === "dm" ? dmKeyInput.value : "", playerKey:role === "player" ? playerKeyFor(requestedRoom, requestedActor) : "", createRoom:role === "dm" && createRoomInput.checked }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "身份验证失败");
    room = result.campaign;
    actor = result.actor;
    role = result.role;
    sessionToken = result.token;
    history.replaceState(null, "", `?room=${encodeURIComponent(room)}`);
    $("#roomCode").textContent = room.toUpperCase();
    localStorage.setItem(`lantern:${room}:actor`, actor);
    localStorage.setItem(`lantern:${room}:role`, role);
    sessionStorage.setItem(`lantern:${room}:session`, sessionToken);
    dmKeyInput.value = "";
    state = await request("/api/state");
    lastAnimatedRollId = null;
    joinDialog.close();
    render();
    connect();
  } catch (error) { toast(error.message); }
});

async function restoreSession() {
  if (!sessionToken) return;
  try {
    const session = await request("/api/session");
    actor = session.actor;
    role = session.role;
    state = await request("/api/state");
    lastAnimatedRollId = null;
    if (joinDialog.open) joinDialog.close();
    render();
    connect();
  } catch (error) {
    sessionToken = "";
    sessionStorage.removeItem(`lantern:${room}:session`);
  }
}

$("#chatForm").addEventListener("submit", (event) => { event.preventDefault(); const input = $("#chatInput"); if (input.value.trim()) action("message", { text: input.value }); input.value = ""; });
$("#diceForm").addEventListener("submit", (event) => { event.preventDefault(); action("roll", { expression: $("#diceInput").value, mode: rollMode, label: $("#diceInput").value }); });
$$('[data-die]').forEach((button) => button.addEventListener("click", () => action("roll", { expression: button.dataset.die, mode: rollMode, label: button.dataset.die.toUpperCase() })));
$$('[data-mode]').forEach((button) => button.addEventListener("click", () => { rollMode = button.dataset.mode; $$('[data-mode]').forEach((item) => item.classList.toggle("active", item === button)); $("#rollModeLabel").textContent = { normal:"普通", advantage:"优势", disadvantage:"劣势" }[rollMode]; }));

$$('.tab').forEach((button) => button.addEventListener("click", () => { $$('.tab').forEach((item) => item.classList.toggle("active", item === button)); $$('.tab-panel').forEach((panel) => panel.classList.remove("active")); $(`#${button.dataset.tab}Panel`).classList.add("active"); }));
$("#selectToolButton").addEventListener("click", () => setActiveTool("select"));
$("#brushButton").addEventListener("click", () => setActiveTool("brush"));
$("#measureButton").addEventListener("click", () => setActiveTool("measure"));
$("#pingButton").addEventListener("click", () => setActiveTool("ping"));
$("#fogButton").addEventListener("click", () => setActiveTool("fog"));
$$('[data-draw-color]').forEach((button) => button.addEventListener("click", () => { drawColor = button.dataset.drawColor; $$('[data-draw-color]').forEach((item) => item.classList.toggle("active", item === button)); }));
$("#undoDrawingButton").addEventListener("click", () => action("undoDrawing"));
$("#clearDrawingsButton").addEventListener("click", () => { if (confirm("清空当前场景的全部画笔标记？")) action("clearDrawings"); });
$("#gridButton").addEventListener("click", () => action("scene", { grid: !state.scene.grid }));
$("#addEnemyButton").addEventListener("click", (event) => openQuickCreate("enemy", event.currentTarget));
$("#addCharacterButton").addEventListener("click", (event) => openQuickCreate("character", event.currentTarget));
$("#editCombatButton").addEventListener("click", openCombatEditor);
$("#resetCombatButton").addEventListener("click", () => { if (confirm("把战斗重置到第 1 轮第 1 位？")) action("resetCombat"); });
$("#endTurnButton").addEventListener("click", () => { $("#endTurnButton").disabled = true; action("endTurn"); });
$$('[data-player-roll]').forEach((button) => button.addEventListener("click", () => action("roll", { expression:button.dataset.playerRoll, mode:rollMode, label:"快捷检定" })));
$("#focusCharacterButton").addEventListener("click", () => $('[data-tab="character"]').click());
bindInlineTitle($("#campaignName"), "campaignName");
bindInlineTitle($("#sceneName"), "sceneName");
$("#toggleLeftRailButton").addEventListener("click", () => {
  leftRailHidden = !leftRailHidden;
  localStorage.setItem("lantern:layout:left", leftRailHidden ? "hidden" : "visible");
  applyRailLayout();
});
$("#toggleRightRailButton").addEventListener("click", () => {
  rightRailHidden = !rightRailHidden;
  localStorage.setItem("lantern:layout:right", rightRailHidden ? "hidden" : "visible");
  applyRailLayout();
});
$("#centerMapButton").addEventListener("click", () => {
  const partyTokens = state.tokens.filter((token) => token.kind === "player");
  if (!partyTokens.length) return toast("地图上还没有玩家棋子");
  const xs = partyTokens.map((token) => token.x);
  const ys = partyTokens.map((token) => token.y);
  const centerX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
  const centerY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
  const spreadX = Math.max(...xs) - Math.min(...xs);
  const spreadY = Math.max(...ys) - Math.min(...ys);
  view.scale = Math.max(.75, Math.min(1.6, 72 / Math.max(45, spreadX + 14, spreadY + 14)));
  view.x = (50 - centerX) / 100 * mapCanvas.clientWidth * view.scale;
  view.y = (50 - centerY) / 100 * mapCanvas.clientHeight * view.scale;
  applyMapView();
  mapBoard.animate([{ filter:"brightness(1.25)" }, { filter:"brightness(1)" }], { duration:360 });
  toast(`已定位 ${partyTokens.length} 枚玩家棋子`);
});
$("#zoomOutButton").addEventListener("click", () => setZoom(view.scale - .2));
$("#zoomInButton").addEventListener("click", () => setZoom(view.scale + .2));
$("#resetViewButton").addEventListener("click", resetMapView);
$("#lockMapButton").addEventListener("click", () => { view.locked = !view.locked; applyMapView(); toast(view.locked ? "地图视图已锁定" : "地图可拖动与滚轮缩放"); });
$("#clearUnread").addEventListener("click", () => gameLog.scrollTo({ top:gameLog.scrollHeight, behavior:"smooth" }));

$("#mapUpload").addEventListener("change", async (event) => {
  const file = event.target.files[0]; if (!file) return;
  try {
    toast("正在装裱地图……");
    const mapUrl = await uploadImage(file, "map");
    await action("scene", { mapUrl, mapFit:"contain", mapScale:1 });
    toast("新地图已经铺好");
  } catch (error) { toast(error.message); }
  event.target.value = "";
});

function openCombatEditor() {
  const editor = $("#combatOrderEditor");
  editor.innerHTML = state.combat.order.map((item, index) => `<div class="combat-editor-row" data-combat-id="${item.id}">
    <span>${index + 1}</span><b>${escapeHtml(item.name)}</b><label>先攻<input type="number" min="-20" max="99" value="${item.score}" /></label><div><button type="button" data-move="up" aria-label="上移">↑</button><button type="button" data-move="down" aria-label="下移">↓</button></div>
  </div>`).join("");
  $$('[data-move]', editor).forEach((button) => button.addEventListener("click", () => {
    const row = button.closest(".combat-editor-row");
    if (button.dataset.move === "up" && row.previousElementSibling) editor.insertBefore(row, row.previousElementSibling);
    if (button.dataset.move === "down" && row.nextElementSibling) editor.insertBefore(row.nextElementSibling, row);
    $$(".combat-editor-row", editor).forEach((item, index) => { item.firstElementChild.textContent = index + 1; });
  }));
  $("#combatDialog").showModal();
}

$("#combatForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const order = $$(".combat-editor-row", $("#combatOrderEditor")).map((row) => ({ id: row.dataset.combatId, score: Number($("input", row).value) }));
  await action("combatOrder", { order });
  $("#combatDialog").close();
  toast("先攻顺序已保存");
});
$("#rollInitiativeButton").addEventListener("click", async () => { await action("rollInitiative"); openCombatEditor(); });

$("#characterEditorForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = $("#characterEditorFields");
  const form = new FormData(event.currentTarget);
  let portraitUrl = fields.dataset.portraitUrl || "";
  const portraitFile = $("#portraitUploadInput")?.files[0];
  try {
    if (portraitFile) portraitUrl = await uploadImage(portraitFile, "token");
    const resources = String(form.get("resources") || "").split(/\r?\n/).map((line) => {
      const [name, current, max] = line.split("|").map((part) => part.trim());
      return { name, current: Number(current), max: Number(max) };
    }).filter((item) => item.name);
    await action("characterUpdate", {
      id: fields.dataset.characterId,
      name: form.get("name"), player: form.get("player") || undefined, className: form.get("className"), portraitUrl,
      level: Number(form.get("level")), hp: Number(form.get("hp")), maxHp: Number(form.get("maxHp")), tempHp: Number(form.get("tempHp")), ac: Number(form.get("ac")), initiative: Number(form.get("initiative")), speed: Number(form.get("speed")), proficiency: Number(form.get("proficiency")),
      attributes: Object.fromEntries(["str","dex","con","int","wis","cha"].map((key) => [key, Number(form.get(`attr-${key}`))])),
      actions: String(form.get("actions") || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean), resources
    });
    $("#characterEditorDialog").close();
    toast("角色档案已保存");
  } catch (error) { toast(error.message); }
});
$("#removeCharacterButton").addEventListener("click", async () => {
  const id = $("#characterEditorFields").dataset.characterId;
  if (!confirm("删除这名角色及其地图棋子？")) return;
  await action("removeCharacter", { id });
  selectedCharacter = null;
  $("#characterEditorDialog").close();
});

function inviteLink() { const url = new URL(location.href); url.searchParams.set("room", room); return url.toString(); }
$("#inviteButton").addEventListener("click", async () => { await navigator.clipboard.writeText(inviteLink()); toast("邀请地址已复制"); });
$("#themeButton").addEventListener("click", () => {
  const names = Object.keys(themeOptions);
  applyTheme(names[(names.indexOf(activeTheme) + 1) % names.length], true);
});
$$('[data-theme-choice]').forEach((button) => button.addEventListener("click", () => applyTheme(button.dataset.themeChoice, true)));
$("#settingsButton").addEventListener("click", () => {
  applyTheme(activeTheme);
  $("#inviteUrl").textContent = inviteLink();
  $("#allowPlayerDrawingInput").checked = state.settings.allowPlayerDrawing;
  $("#snapToGridInput").checked = state.scene.snapToGrid;
  $("#mapFitInput").value = state.scene.mapFit || "contain";
  $("#mapScaleInput").value = state.scene.mapScale || 1;
  $("#mapScaleValue").textContent = `${Math.round((state.scene.mapScale || 1) * 100)}%`;
  $("#gridColsInput").value = state.scene.gridCols;
  $("#gridRowsInput").value = state.scene.gridRows;
  $("#settingsDialog").showModal();
  if (role === "dm") refreshPlayerClaims();
});

async function refreshPlayerClaims() {
  try {
    const result = await request("/api/player-claims");
    const select = $("#playerClaimSelect");
    select.innerHTML = result.claims.length
      ? result.claims.map((claim) => `<option value="${escapeHtml(claim.actor)}">${escapeHtml(claim.actor)}</option>`).join("")
      : '<option value="">暂无已绑定玩家</option>';
    $("#resetPlayerClaimButton").disabled = !result.claims.length;
  } catch (error) { toast(error.message); }
}

$("#resetPlayerClaimButton").addEventListener("click", async () => {
  const claimActor = $("#playerClaimSelect").value;
  if (!claimActor || !confirm(`解除 ${claimActor} 的设备绑定？该玩家需要重新进入房间。`)) return;
  try {
    await request("/api/player-claims", { method:"DELETE", headers:{ "content-type":"application/json" }, body:JSON.stringify({ actor:claimActor }) });
    await refreshPlayerClaims();
    toast(`已解除 ${claimActor} 的设备绑定`);
  } catch (error) { toast(error.message); }
});
$("#saveMapSettingsButton").addEventListener("click", async () => {
  await action("campaignSettings", { allowPlayerDrawing: $("#allowPlayerDrawingInput").checked });
  await action("scene", { snapToGrid: $("#snapToGridInput").checked, mapFit: $("#mapFitInput").value, mapScale: Number($("#mapScaleInput").value), gridCols: Number($("#gridColsInput").value), gridRows: Number($("#gridRowsInput").value) });
  toast("地图协作设置已保存");
});
$("#mapScaleInput").addEventListener("input", (event) => {
  $("#mapScaleValue").textContent = `${Math.round(Number(event.target.value) * 100)}%`;
  $("#mapFitInput").value = "custom";
});
$("#exportButton").addEventListener("click", async () => {
  try {
    const response = await fetch(api("/api/export"), { headers:{ "x-session-token":sessionToken } });
    if (!response.ok) { const result = await response.json(); throw new Error(result.error || "导出失败"); }
    const blob = await response.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${room}-full-backup.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) { toast(error.message); }
});
$("#importInput").addEventListener("change", async (event) => {
  const file = event.target.files[0]; if (!file) return;
  try { state = await request("/api/import", { method:"POST", headers:{ "content-type":"application/json" }, body:await file.text() }); render(); toast("战役备份已恢复"); } catch(error) { toast(error.message); }
});

function openAccountDialog() {
  $("#accountDialogName").textContent = actor || "未加入";
  $("#accountRoom").textContent = room.toUpperCase();
  $("#accountRole").textContent = role === "dm" ? "DM · 地下城主持" : "PL · 玩家";
  $("#accountDialog").showModal();
}

async function closeCurrentSession({ clearActor = false } = {}) {
  try { await request("/api/session", { method:"DELETE" }); } catch {}
  sessionToken = "";
  sessionStorage.removeItem(`lantern:${room}:session`);
  eventStream?.close();
  $("#accountDialog").close();
  state = null;
  lastAnimatedRollId = null;
  if (clearActor) {
    localStorage.removeItem(`lantern:${room}:actor`);
    localStorage.removeItem(`lantern:${room}:role`);
    actor = "旅人";
    role = "player";
    nameInput.value = "";
    roomPasswordInput.value = "";
  } else {
    nameInput.value = actor;
  }
  joinRoomInput.value = room;
  $$('[data-role]').forEach((button) => button.classList.toggle("active", button.dataset.role === role));
  dmKeyField.classList.toggle("hidden", role !== "dm");
  createRoomField.classList.toggle("hidden", role !== "dm");
  dmKeyInput.required = role === "dm";
  if (!joinDialog.open) joinDialog.showModal();
}

$("#accountButton").addEventListener("click", openAccountDialog);
$("#switchIdentityButton").addEventListener("click", () => closeCurrentSession());
$("#leaveRoomButton").addEventListener("click", () => closeCurrentSession({ clearActor:true }));

window.addEventListener("keydown", (event) => {
  if (event.key === "/" && document.activeElement?.tagName !== "INPUT") { event.preventDefault(); $("#chatInput").focus(); }
  if (event.key.toLowerCase() === "r" && !event.ctrlKey && document.activeElement?.tagName !== "INPUT") action("roll", { expression:"1d20", mode:rollMode, label:"快捷 D20" });
  if (event.key.toLowerCase() === "e" && !$("#endTurnButton").disabled && !["INPUT","TEXTAREA"].includes(document.activeElement?.tagName)) action("endTurn");
  if (event.key.toLowerCase() === "b" && !["INPUT","TEXTAREA"].includes(document.activeElement?.tagName)) setActiveTool("brush");
  if (event.key.toLowerCase() === "m" && !["INPUT","TEXTAREA"].includes(document.activeElement?.tagName)) setActiveTool("measure");
  if (event.key.toLowerCase() === "p" && !["INPUT","TEXTAREA"].includes(document.activeElement?.tagName)) setActiveTool("ping");
  if (role === "dm" && event.key.toLowerCase() === "f" && !["INPUT","TEXTAREA"].includes(document.activeElement?.tagName)) setActiveTool("fog");
  if (event.key === "Escape") setActiveTool("select");
});

new ResizeObserver(() => {
  if (!state) return;
  updateGridGeometry();
  renderMap();
}).observe(mapBoard);

loadReleaseMeta().finally(restoreSession);
