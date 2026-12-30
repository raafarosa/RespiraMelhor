const STORAGE_KEY = "respira_livre_amoled_v1";
const API_URL =
  "https://script.google.com/macros/s/AKfycbxjIILVX9-BGt8j9CKVxqeDPFiLHZrr4gqgPupZWV3KF0gv0YOWgXNKL7ghS9Ob-Z_y9Q/exec";

const DEFAULT_STATE = {
  goal: 10,
  baseline: 14,
  day1Mode: true,
  reduceStep: 1,
  reduceEveryDays: 3,
  gramsPerCig: 0.65,
  trackPrices: false,
  priceTobacco: 45,
  pricePapers: 8,
  priceFilters: 12,
  lastSmokeAt: Date.now(),
  sessionEpoch: 0, // evita puxar histórico antigo após resetar apenas o ciclo local
  highestMilestoneIndex: -1,
  updatedAt: 0,
  history: {},
  stock: {
    tobaccoGrams: 35,
    papers: 150,
    filters: 120,
  },
  stockUndoStack: [],
  dismissedSuggestionDate: "",
  pendingQueue: [],
};

const HEALTH_MILESTONES = [
  { minutes: 20, label: "20 min", title: "Pulso e pressão", desc: "Frequência cardíaca e pressão começam a cair.", petLine: "Coração já desacelerando!" },
  { minutes: 720, label: "12 h", title: "Monóxido de carbono", desc: "CO no sangue tende a normalizar.", petLine: "Mais oxigênio circulando!" },
  { minutes: 2880, label: "48 h", title: "Olfato e paladar", desc: "Terminações nervosas começam a recuperar.", petLine: "Sentidos voltando ao normal!" },
  { minutes: 4320, label: "72 h", title: "Brônquios mais livres", desc: "Respiração tende a ficar menos pesada.", petLine: "Ar entrando mais limpo!" },
  { minutes: 10080, label: "7 dias", title: "Primeira semana", desc: "Rotina de redução consolidada.", petLine: "Uma semana de fôlego!" },
  { minutes: 20160, label: "2–12 sem.", title: "Circulação e pulmão", desc: "Circulação melhora e o pulmão ganha fôlego.", petLine: "Modo atleta ativado!" },
];

const IDLE_POKES = [
  { eyeL: "M 32 25 L 48 29", eyeR: "M 88 25 L 72 29", mouth: "M 44 52 Q 60 56 76 52", text: "Ei! Tô de olho." },
  { eyeL: "M 33 27 Q 40 20 47 27", eyeR: "M 74 26 L 86 26", mouth: "M 40 49 Q 60 60 80 49", text: "Opa, piscadinha!" },
  { eyeL: "M 34 26 Q 40 32 46 26", eyeR: "M 74 26 Q 80 32 86 26", mouth: "M 44 52 Q 60 62 76 52", text: "Fez cócegas." },
];

function todayKey(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_STATE);
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_STATE),
      ...parsed,
      stock: { ...DEFAULT_STATE.stock, ...(parsed.stock || {}) },
      history: { ...(parsed.history || {}) },
      stockUndoStack: Array.isArray(parsed.stockUndoStack) ? parsed.stockUndoStack : [],
      pendingQueue: Array.isArray(parsed.pendingQueue) ? parsed.pendingQueue : [],
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

let state = loadState();
let isSyncing = false;
let pokeOverrideTimer = null;
let toastTimer = null;
let pokeIndex = 0;
let dbResetArmed = false;
let dbResetTimer = null;

function saveState(touchTimestamp = true) {
  if (touchTimestamp) state.updatedAt = Date.now();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function buildRecord(tipo, quantidade, deltas, observacao = "") {
  const now = new Date();
  const unitPrice = state.trackPrices
    ? Number(((state.priceTobacco / (35 / Math.max(state.gramsPerCig, 0.1))) + state.pricePapers / 150 + state.priceFilters / 120).toFixed(4))
    : 0;
  return {
    id: `${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp_iso: now.toISOString(),
    data: todayKey(0),
    hora: now.toTimeString().slice(0, 8),
    tipo,
    quantidade,
    delta_tabaco_g: deltas.tobaccoGrams ?? 0,
    delta_sedas: deltas.papers ?? 0,
    delta_filtros: deltas.filters ?? 0,
    custo_unitario: unitPrice,
    observacao,
  };
}

function buildConfigPayload() {
  return {
    goal: state.goal,
    baseline: state.baseline,
    day1Mode: state.day1Mode,
    reduceStep: state.reduceStep,
    reduceEveryDays: state.reduceEveryDays,
    gramsPerCig: state.gramsPerCig,
    trackPrices: state.trackPrices,
    priceTobacco: state.priceTobacco,
    pricePapers: state.pricePapers,
    priceFilters: state.priceFilters,
    stock_tobaccoGrams: state.stock.tobaccoGrams,
    stock_papers: state.stock.papers,
    stock_filters: state.stock.filters,
    lastSmokeAt: state.lastSmokeAt,
    dismissedSuggestionDate: state.dismissedSuggestionDate,
    updatedAt: state.updatedAt,
  };
}

function enqueueSync(action, payload) {
  if (!API_URL || API_URL.includes("COLE_AQUI")) return;
  state.pendingQueue.push({ action, payload, queuedAt: Date.now() });
  saveState(false);
  flushQueue();
}

async function postToSheets(body) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function flushQueue() {
  if (isSyncing || !API_URL || state.pendingQueue.length === 0) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  isSyncing = true;
  try {
    while (state.pendingQueue.length > 0) {
      const item = state.pendingQueue[0];
      await postToSheets({ action: item.action, payload: item.payload });
      state.pendingQueue.shift();
      saveState(false);
    }
  } catch (err) {
    console.warn("Sincronização pendente:", err);
  } finally {
    isSyncing = false;
  }
}

async function pullFromSheets() {
  if (state.sessionEpoch > 0) return; // ciclo local resetado: não sobrescreve com dados antigos
  if (!API_URL || API_URL.includes("COLE_AQUI")) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  try {
    const res = await fetch(`${API_URL}?action=sync`, { method: "GET", redirect: "follow" });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || typeof data !== "object") return;
    const remoteUpdatedAt = Number(data.updatedAt || 0);
    if (state.pendingQueue.length === 0 && remoteUpdatedAt > Number(state.updatedAt || 0)) {
      if (data.config) {
        state.goal = Number(data.config.goal ?? state.goal);
        state.baseline = Number(data.config.baseline ?? state.baseline);
        state.gramsPerCig = Number(data.config.gramsPerCig ?? state.gramsPerCig);
        state.lastSmokeAt = Number(data.config.lastSmokeAt ?? state.lastSmokeAt);
        state.dismissedSuggestionDate = String(data.config.dismissedSuggestionDate ?? "");
        state.stock = {
          tobaccoGrams: Number(data.config.stock_tobaccoGrams ?? state.stock.tobaccoGrams),
          papers: Number(data.config.stock_papers ?? state.stock.papers),
          filters: Number(data.config.stock_filters ?? state.stock.filters),
        };
      }
      if (data.history && typeof data.history === "object") state.history = { ...data.history };
      state.updatedAt = remoteUpdatedAt;
      saveState(false);
      render();
    }
  } catch (err) {
    console.warn("Falha ao puxar dados:", err);
  }
}

function consumeStock(count) {
  const dTobacco = -Number((count * state.gramsPerCig).toFixed(2));
  state.stock.tobaccoGrams = Math.max(0, +(state.stock.tobaccoGrams + dTobacco).toFixed(2));
  state.stock.papers = Math.max(0, state.stock.papers - count);
  state.stock.filters = Math.max(0, state.stock.filters - count);
  return { tobaccoGrams: dTobacco, papers: -count, filters: -count };
}

function restoreStock(count) {
  const dTobacco = +Number((count * state.gramsPerCig).toFixed(2));
  state.stock.tobaccoGrams = +(state.stock.tobaccoGrams + dTobacco).toFixed(2);
  state.stock.papers += count;
  state.stock.filters += count;
  return { tobaccoGrams: dTobacco, papers: count, filters: count };
}

function triggerPetReaction(animClass) {
  const box = document.getElementById("pet-box");
  if (!box) return;
  box.classList.remove("anim-poke", "anim-smoke", "anim-relief", "anim-celebrate");
  void box.offsetWidth;
  if (animClass) box.classList.add(animClass);
}

function showMilestoneToast(label) {
  const toast = document.getElementById("pet-milestone-toast");
  if (!toast) return;
  toast.textContent = `Marco ${label}!`;
  toast.classList.remove("hidden");
  triggerPetReaction("anim-celebrate");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 4500);
}

function pokePet() {
  const box = document.getElementById("pet-box");
  const eyeL = document.getElementById("pet-eye-l");
  const eyeR = document.getElementById("pet-eye-r");
  const mouth = document.getElementById("pet-mouth");
  const moodText = document.getElementById("pet-mood-text");
  if (!box || !eyeL || !eyeR || !mouth) return;

  const elapsedMin = Math.max(0, (Date.now() - state.lastSmokeAt) / 60000);
  let mIdx = 0;
  for (let i = 0; i < HEALTH_MILESTONES.length; i++) {
    if (elapsedMin >= HEALTH_MILESTONES[i].minutes) mIdx = i;
  }

  const reaction = IDLE_POKES[pokeIndex % IDLE_POKES.length];
  pokeIndex += 1;
  eyeL.setAttribute("d", reaction.eyeL);
  eyeR.setAttribute("d", reaction.eyeR);
  mouth.setAttribute("d", reaction.mouth);
  moodText.textContent = `${reaction.text} ${HEALTH_MILESTONES[mIdx].petLine}`;
  triggerPetReaction("anim-poke");

  clearTimeout(pokeOverrideTimer);
  pokeOverrideTimer = setTimeout(() => {
    pokeOverrideTimer = null;
    updatePet(state.history[todayKey(0)] || 0);
  }, 2200);
}

function blinkPet() {
  const box = document.getElementById("pet-box");
  if (!box || box.classList.contains("mood-sad")) return;
  box.classList.add("is-blinking");
  setTimeout(() => box.classList.remove("is-blinking"), 140);
}

function addSmoke() {
  const key = todayKey(0);
  state.history[key] = (state.history[key] || 0) + 1;
  state.lastSmokeAt = Date.now();
  state.highestMilestoneIndex = -1;
  const deltas = consumeStock(1);
  saveState(true);
  render();
  triggerPetReaction("anim-smoke");
  enqueueSync("log_and_sync", { record: buildRecord("cigarro", 1, deltas, "Registro +1"), config: buildConfigPayload() });
}

function undoSmoke() {
  const key = todayKey(0);
  const current = state.history[key] || 0;
  if (current <= 0) return;
  state.history[key] = current - 1;
  const deltas = restoreStock(1);
  saveState(true);
  render();
  triggerPetReaction("anim-relief");
  enqueueSync("log_and_sync", { record: buildRecord("ajuste", -1, deltas, "Desfazer -1"), config: buildConfigPayload() });
}

function restockPart(part) {
  const deltas = { tobaccoGrams: 0, papers: 0, filters: 0 };
  let label = "";
  if (part === "tobacco") { deltas.tobaccoGrams = 35; state.stock.tobaccoGrams = +(state.stock.tobaccoGrams + 35).toFixed(2); label = "Tabaco +35g"; }
  if (part === "papers") { deltas.papers = 150; state.stock.papers += 150; label = "Sedas +150"; }
  if (part === "filters") { deltas.filters = 120; state.stock.filters += 120; label = "Filtros +120"; }

  state.stockUndoStack.push({ part, deltas, label, at: Date.now() });
  if (state.stockUndoStack.length > 20) state.stockUndoStack.shift();

  saveState(true);
  document.getElementById("stock-feedback").textContent = `${label} adicionado.`;
  render();
  triggerPetReaction("anim-relief");
  enqueueSync("log_and_sync", { record: buildRecord("compra", 1, deltas, label), config: buildConfigPayload() });
}

function undoLastRestock() {
  const last = state.stockUndoStack.pop();
  if (!last) return;
  const rev = {
    tobaccoGrams: -Number(last.deltas.tobaccoGrams || 0),
    papers: -Number(last.deltas.papers || 0),
    filters: -Number(last.deltas.filters || 0),
  };
  state.stock.tobaccoGrams = Math.max(0, +(state.stock.tobaccoGrams + rev.tobaccoGrams).toFixed(2));
  state.stock.papers = Math.max(0, state.stock.papers + rev.papers);
  state.stock.filters = Math.max(0, state.stock.filters + rev.filters);
  saveState(true);
  document.getElementById("stock-feedback").textContent = `Desfeito: ${last.label}.`;
  render();
  enqueueSync("log_and_sync", { record: buildRecord("ajuste", 0, rev, `Desfeito ${last.label}`), config: buildConfigPayload() });
}

function updateHealthCard() {
  const elapsedMin = Math.max(0, (Date.now() - state.lastSmokeAt) / 60000);
  let idx = 0;
  for (let i = 0; i < HEALTH_MILESTONES.length; i++) {
    if (elapsedMin >= HEALTH_MILESTONES[i].minutes) idx = i;
  }

  if (idx > state.highestMilestoneIndex && elapsedMin >= HEALTH_MILESTONES[idx].minutes) {
    const firstLoad = state.highestMilestoneIndex === -1 && idx === 0;
    state.highestMilestoneIndex = idx;
    saveState(false);
    if (!firstLoad) showMilestoneToast(HEALTH_MILESTONES[idx].label);
  }

  const current = HEALTH_MILESTONES[idx];
  const next = HEALTH_MILESTONES[Math.min(idx + 1, HEALTH_MILESTONES.length - 1)];
  const pct = elapsedMin >= current.minutes
    ? Math.min(100, Math.round((elapsedMin / Math.max(next.minutes, 1)) * 100))
    : 0;

  document.getElementById("pet-health-pill").textContent = `${current.label} • ${current.title}`;
  document.getElementById("pet-subtext").textContent = current.desc;
  document.getElementById("health-stage-badge").textContent = current.label;
  document.getElementById("health-title").textContent = current.title;
  document.getElementById("health-desc").textContent = current.desc;
  document.getElementById("health-progress-fill").style.width = `${pct}%`;
  document.getElementById("health-eta").textContent =
    idx < HEALTH_MILESTONES.length - 1 ? `Próximo: ${next.label} (${next.title})` : "Ciclo inicial concluído";

  const listEl = document.getElementById("health-milestones-list");
  listEl.innerHTML = HEALTH_MILESTONES.map((m) =>
    `<li class="${elapsedMin >= m.minutes ? "done" : ""}"><strong>${m.label}</strong> — ${m.title}</li>`
  ).join("");
}

function updatePet(todayCount) {
  if (pokeOverrideTimer) return;
  const box = document.getElementById("pet-box");
  const eyeL = document.getElementById("pet-eye-l");
  const eyeR = document.getElementById("pet-eye-r");
  const mouth = document.getElementById("pet-mouth");
  const moodText = document.getElementById("pet-mood-text");
  if (!box || !eyeL || !eyeR || !mouth) return;

  const hoursClean = (Date.now() - state.lastSmokeAt) / 3600000;
  const ratio = state.goal > 0 ? todayCount / state.goal : todayCount > 0 ? 2 : 0;
  box.classList.remove("mood-happy", "mood-calm", "mood-warn", "mood-sad");

  if (state.day1Mode) {
    box.classList.add("mood-calm");
    eyeL.setAttribute("d", "M 36 26 Q 40 22 44 26");
    eyeR.setAttribute("d", "M 76 26 Q 80 22 84 26");
    mouth.setAttribute("d", "M 40 48 Q 60 58 80 48");
    moodText.textContent = "Dia 1: só anotando seu ritmo.";
    return;
  }

  if (todayCount > state.goal) {
    box.classList.add("mood-sad");
    eyeL.setAttribute("d", "M 32 22 L 48 30");
    eyeR.setAttribute("d", "M 88 22 L 72 30");
    mouth.setAttribute("d", "M 38 56 Q 60 38 82 56");
    moodText.textContent = "Tô meio sem ar hoje...";
  } else if (ratio >= 0.75 || (todayCount > 0 && hoursClean < 1)) {
    box.classList.add("mood-warn");
    eyeL.setAttribute("d", "M 34 26 L 46 26");
    eyeR.setAttribute("d", "M 74 26 L 86 26");
    mouth.setAttribute("d", "M 42 50 Q 60 48 78 50");
    moodText.textContent = "Cuidado, perto do limite.";
  } else if (todayCount === 0 || hoursClean >= 2) {
    box.classList.add("mood-happy");
    eyeL.setAttribute("d", "M 32 28 Q 40 18 48 28");
    eyeR.setAttribute("d", "M 72 28 Q 80 18 88 28");
    mouth.setAttribute("d", "M 36 46 Q 60 66 84 46");
    moodText.textContent = todayCount === 0 ? "Zero fumaça! Tô felizão!" : "Pulmão agradecendo!";
  } else {
    box.classList.add("mood-calm");
    eyeL.setAttribute("d", "M 36 26 Q 40 22 44 26");
    eyeR.setAttribute("d", "M 76 26 Q 80 22 84 26");
    mouth.setAttribute("d", "M 40 48 Q 60 58 80 48");
    moodText.textContent = "Tudo sob controle.";
  }
}

function updateTimer() {
  const diffSec = Math.max(0, Math.floor((Date.now() - state.lastSmokeAt) / 1000));
  const h = String(Math.floor(diffSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((diffSec % 3600) / 60)).padStart(2, "0");
  const s = String(diffSec % 60).padStart(2, "0");
  document.getElementById("timer-display").textContent = `${h}:${m}:${s}`;
  updateHealthCard();
  updatePet(state.history[todayKey(0)] || 0);
}

function renderChart7d() {
  const container = document.getElementById("chart-7d");
  container.innerHTML = "";
  let total = 0;
  const days = [];
  for (let i = -6; i <= 0; i++) {
    const key = todayKey(i);
    const val = state.history[key] || 0;
    total += val;
    const label = new Date(key + "T12:00:00").toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "");
    days.push({ key, val, label });
  }
  const maxVal = Math.max(state.day1Mode ? 1 : state.goal, ...days.map((d) => d.val), 1);
  days.forEach((d) => {
    const pct = Math.min(100, Math.round((d.val / maxVal) * 100));
    const over = !state.day1Mode && d.val > state.goal;
    const col = document.createElement("div");
    col.className = "bar-col";
    col.innerHTML = `
      <span class="bar-val">${d.val}</span>
      <div class="bar-wrap"><div class="bar ${over ? "over" : ""}" style="height:${pct}%"></div></div>
      <span class="bar-label">${d.label}</span>
    `;
    container.appendChild(col);
  });
  document.getElementById("week-total").textContent = `${total} cig.`;
}

function renderSuggestionBanner() {
  document.getElementById("day1-banner").classList.toggle("hidden", !state.day1Mode);
  const banner = document.getElementById("suggestion-banner");
  if (state.day1Mode) { banner.classList.add("hidden"); return; }
  const yesterdayVal = state.history[todayKey(-1)];
  const todayStr = todayKey(0);
  const qualified =
    typeof yesterdayVal === "number" && yesterdayVal > 0 && yesterdayVal <= state.goal &&
    state.goal > 0 && state.dismissedSuggestionDate !== todayStr;
  banner.classList.toggle("hidden", !qualified);
  if (qualified) {
    document.getElementById("suggestion-text").textContent =
      `Ontem você fez ${yesterdayVal}/${state.goal}. Quer cair para ${Math.max(0, state.goal - state.reduceStep)}/dia?`;
  }
}

function render() {
  const todayCount = state.history[todayKey(0)] || 0;
  document.getElementById("today-count").textContent = todayCount;
  document.getElementById("goal-display").textContent = state.goal;
  document.getElementById("goal-label-wrap").classList.toggle("hidden", state.day1Mode);

  const fill = document.getElementById("progress-fill");
  const status = document.getElementById("status-message");
  fill.classList.remove("warn", "danger");

  if (state.day1Mode) {
    fill.style.width = `${Math.min(100, todayCount * 10)}%`;
    status.textContent = "Modo Dia 1 ativo: registrando seu consumo real sem cobrança.";
  } else {
    const pct = state.goal > 0 ? Math.min(100, (todayCount / state.goal) * 100) : todayCount > 0 ? 100 : 0;
    fill.style.width = `${pct}%`;
    if (todayCount <= state.goal * 0.7) status.textContent = "Ótimo ritmo — folga na meta de hoje.";
    else if (todayCount <= state.goal) { fill.classList.add("warn"); status.textContent = "Atenção — perto do limite diário."; }
    else { fill.classList.add("danger"); status.textContent = "Meta ultrapassada hoje. Amanhã recomeça."; }
  }

  let savedCigs7d = 0;
  for (let i = -6; i <= 0; i++) {
    savedCigs7d += Math.max(0, state.baseline - (state.history[todayKey(i)] || 0));
  }
  document.getElementById("saved-tobacco").textContent = `${(savedCigs7d * state.gramsPerCig).toFixed(1)}g`;
  document.getElementById("saved-extras-info").textContent = `${savedCigs7d} sedas • ${savedCigs7d} filtros (7d)`;

  document.getElementById("step-plan-display").textContent = `-${state.reduceStep} / ${state.reduceEveryDays}d`;
  document.getElementById("next-step-info").textContent =
    state.day1Mode ? "Feche o Dia 1 para iniciar" : `Base: ${state.baseline}/dia`;

  document.getElementById("stock-tobacco-text").textContent = `${state.stock.tobaccoGrams.toFixed(1)}g restantes`;
  document.getElementById("stock-papers-text").textContent = `${state.stock.papers} folhas restantes`;
  document.getElementById("stock-filters-text").textContent = `${state.stock.filters} unidades restantes`;

  const undoStockBtn = document.getElementById("btn-undo-stock");
  const lastStock = state.stockUndoStack[state.stockUndoStack.length - 1];
  undoStockBtn.disabled = !lastStock;
  undoStockBtn.title = lastStock ? `Desfazer ${lastStock.label}` : "Nada para desfazer";

  renderSuggestionBanner();
  renderChart7d();
  updateTimer();
}

function disarmDbReset() {
  dbResetArmed = false;
  clearTimeout(dbResetTimer);
  const btn = document.getElementById("reset-db-btn");
  if (btn) {
    btn.textContent = "Zerar banco de dados";
    btn.classList.remove("armed");
  }
}

// Eventos
document.getElementById("pet-box").addEventListener("click", pokePet);
document.getElementById("btn-add").addEventListener("click", addSmoke);
document.getElementById("btn-undo").addEventListener("click", undoSmoke);
document.getElementById("btn-undo-stock").addEventListener("click", undoLastRestock);

document.getElementById("btn-next-milestone").addEventListener("click", () => {
  const list = document.getElementById("health-milestones-list");
  const hidden = list.classList.toggle("hidden");
  document.getElementById("btn-next-milestone").textContent = hidden ? "Ver lista" : "Ocultar";
});

document.querySelectorAll("[data-restock]").forEach((btn) => {
  btn.addEventListener("click", () => restockPart(btn.dataset.restock));
});

document.getElementById("finish-day1").addEventListener("click", () => {
  const todayCount = state.history[todayKey(0)] || 0;
  state.baseline = Math.max(1, todayCount || state.baseline);
  state.goal = Math.max(0, (todayCount || state.baseline) - state.reduceStep);
  state.day1Mode = false;
  saveState(true);
  render();
  enqueueSync("sync_config", { config: buildConfigPayload() });
});

document.getElementById("accept-reduction").addEventListener("click", () => {
  state.goal = Math.max(0, state.goal - state.reduceStep);
  state.dismissedSuggestionDate = todayKey(0);
  saveState(true);
  render();
  enqueueSync("sync_config", { config: buildConfigPayload() });
});

const dialog = document.getElementById("settings-dialog");
const trackPricesCheckbox = document.getElementById("input-track-prices");

trackPricesCheckbox.addEventListener("change", () => {
  document.getElementById("prices-fields").classList.toggle("hidden", !trackPricesCheckbox.checked);
});

document.getElementById("open-settings").addEventListener("click", () => {
  disarmDbReset();
  document.getElementById("switch-reset-local").checked = false;
  document.getElementById("input-day1-mode").checked = Boolean(state.day1Mode);
  document.getElementById("input-goal").value = state.goal;
  document.getElementById("input-baseline").value = state.baseline;
  document.getElementById("input-reduce-step").value = state.reduceStep;
  document.getElementById("input-reduce-every").value = state.reduceEveryDays;
  document.getElementById("input-grams-per-cig").value = state.gramsPerCig;
  trackPricesCheckbox.checked = Boolean(state.trackPrices);
  document.getElementById("prices-fields").classList.toggle("hidden", !state.trackPrices);
  document.getElementById("input-price-tobacco").value = state.priceTobacco;
  document.getElementById("input-price-papers").value = state.pricePapers;
  document.getElementById("input-price-filters").value = state.priceFilters;
  dialog.showModal();
});

document.getElementById("close-settings").addEventListener("click", () => { disarmDbReset(); dialog.close(); });
document.getElementById("cancel-settings").addEventListener("click", () => { disarmDbReset(); dialog.close(); });

document.getElementById("reset-db-btn").addEventListener("click", () => {
  const btn = document.getElementById("reset-db-btn");
  if (!dbResetArmed) {
    dbResetArmed = true;
    btn.textContent = "Confirmar: apagar planilha (2/2)";
    btn.classList.add("armed");
    dbResetTimer = setTimeout(disarmDbReset, 5000);
    return;
  }
  disarmDbReset();
  const prevEpoch = state.sessionEpoch;
  state = structuredClone(DEFAULT_STATE);
  state.sessionEpoch = prevEpoch;
  state.pendingQueue = [];
  saveState(true);
  dialog.close();
  render();
  // Envia reset explícito para o Apps Script (lembre de tratar action === "reset_database" no Código.gs)
  postToSheets({ action: "reset_database", payload: { config: buildConfigPayload() } }).catch((e) =>
    console.warn("Falha ao zerar banco:", e)
  );
});

document.getElementById("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const resetLocalSwitch = document.getElementById("switch-reset-local").checked;
  disarmDbReset();

  if (resetLocalSwitch) {
    const nextEpoch = (state.sessionEpoch || 0) + 1;
    state = structuredClone(DEFAULT_STATE);
    state.sessionEpoch = nextEpoch;
    state.pendingQueue = [];
    saveState(false); // não toca no banco remoto
    dialog.close();
    render();
    return;
  }

  state.day1Mode = document.getElementById("input-day1-mode").checked;
  state.goal = Math.max(0, Number(document.getElementById("input-goal").value) || 0);
  state.baseline = Math.max(1, Number(document.getElementById("input-baseline").value) || 1);
  state.reduceStep = Math.max(0, Number(document.getElementById("input-reduce-step").value) || 0);
  state.reduceEveryDays = Math.max(1, Number(document.getElementById("input-reduce-every").value) || 1);
  state.gramsPerCig = Math.max(0.1, Number(document.getElementById("input-grams-per-cig").value) || 0.65);
  state.trackPrices = trackPricesCheckbox.checked;
  state.priceTobacco = Math.max(0, Number(document.getElementById("input-price-tobacco").value) || 0);
  state.pricePapers = Math.max(0, Number(document.getElementById("input-price-papers").value) || 0);
  state.priceFilters = Math.max(0, Number(document.getElementById("input-price-filters").value) || 0);
  saveState(true);
  dialog.close();
  render();
  enqueueSync("sync_config", { config: buildConfigPayload() });
});

window.addEventListener("online", () => { flushQueue().then(pullFromSheets); });
setInterval(updateTimer, 1000);
setInterval(() => { if (Math.random() < 0.65) blinkPet(); }, 4200);
render();
flushQueue().then(pullFromSheets);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("Falha ao registrar Service Worker:", err);
    });
  });
}