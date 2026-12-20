// Register Offline-First Service Worker + Seamless Auto-Refresh on Version Bump
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then(reg => {
      reg.update().catch(() => {});
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") reg.update().catch(() => {});
      });
    }).catch(err => console.warn("SW reg warning:", err));
  });
  const hadController = Boolean(navigator.serviceWorker.controller);
  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !refreshing) {
      refreshing = true;
      window.location.reload();
    }
  });
}

const RTDB_BASE = "https://jersey-all-stars-default-rtdb.firebaseio.com";
const PUBLIC_CLIPS_BASE = "https://optiplex.tail985e99.ts.net:8443/jas-clips";

// Safe localStorage + HTML escaping helpers
function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (_) {} }
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}
function pubAssetUrl(rel) {
  return `${PUBLIC_CLIPS_BASE}/${String(rel || "").replace(/^\.\//, "")}`;
}

// Local Storage Keys
const LS_STARRED = "jas2027_starred_teams";
const LS_TIER = "jas2027_focus_tier";
const LS_VIEW_MODE = "jas2027_view_mode";
const LS_SETUP_DONE = "jas2027_setup_seen";
const LS_LAST_LIVE = "jas2027_last_live_cache";
const LS_PRO = "jas2027_pro_mode";
const LS_PRO_UNLOCKED = "jas2027_pro_unlocked";

const TIER_DESCRIPTIONS = {
  1: "Showing: Only My Kid's Team(s)",
  2: "Showing: All 9 JAS Teams",
  3: "Showing: My Kid + Division Rivals",
  4: "Showing: All JAS Teams & All Rivals"
};

function getTodayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function loadCachedLive() {
  try {
    const raw = lsGet(LS_LAST_LIVE);
    if (!raw) return { byHall: {}, legacy: null };
    const parsed = JSON.parse(raw);
    if (parsed && parsed.byHall && typeof parsed.byHall === "object") {
      return { byHall: parsed.byHall, legacy: null };
    }
    return { byHall: {}, legacy: parsed };
  } catch (_) {
    return { byHall: {}, legacy: null };
  }
}
function persistLiveByHall() {
  try {
    if (Object.keys(cloudLiveByHall).length) {
      lsSet(LS_LAST_LIVE, JSON.stringify({ byHall: cloudLiveByHall }));
    } else {
      lsDel(LS_LAST_LIVE);
    }
  } catch (_) {}
}

let APP_DATA = null;
let EVENT = null;
let ENTRIES = [];
let DAY1_DATE = "2027-01-23";
let DAY2_DATE = "2027-01-24";
let EVENT_DATES = [DAY1_DATE, DAY2_DATE];
let currentDay = DAY1_DATE;
let currentViewMode = (() => {
  const m = lsGet(LS_VIEW_MODE);
  return (m === "full" || m === "clips") ? m : "hub";
})();
let currentTier = Number(lsGet(LS_TIER) || 3);
let currentQuickFilter = "all"; // 'all' | 'jas' | 'rivals'
let fullHallFilter = "all"; // 'all' | hallSlug
let starredTeams = (() => { try { return JSON.parse(lsGet(LS_STARRED) || "[]"); } catch (_) { return []; } })();

// Live State per hall (flat depth-2 RTDB keys compatible with database.rules.json)
const _cachedLive = loadCachedLive();
let activeHall = "";
let cloudLiveState = _cachedLive.legacy;
let cloudLiveByHall = _cachedLive.byHall; // { hallSlug: { active, order, date, driftMin, updatedAt } }
let ocrStateByHall = {};  // { hallSlug: payload }
let clipsByKey = {};      // { `${date}_${hallSlug}_${order}`: clipMeta } (Pro only)
let publicClipsData = null; // { events: [], clips: [] } (720p only from Funnel)
let publicClipsError = "";
let publicClipsPromise = null;
let pubActiveEv = null;
let pubActiveDay = null;
let pubActiveHall = "all";
let pubActiveKey = null;
let pubSearch = "";
let pollTimer = null;

function hallSlug(h) {
  const s = String(h || (EVENT && EVENT.hall_label) || "hall_c")
    .trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "hall_c";
}

function getDayHalls(dayStr = currentDay) {
  const set = [];
  const seen = new Set();
  for (const e of ENTRIES) {
    if (e.date !== dayStr || !e.hall) continue;
    const sl = hallSlug(e.hall);
    if (!seen.has(sl)) { seen.add(sl); set.push({ slug: sl, label: e.hall }); }
  }
  if (!set.length) {
    const def = (EVENT && EVENT.hall_label) || "Hall C";
    set.push({ slug: hallSlug(def), label: def });
  }
  return set;
}

function pickDefaultHall(dayStr = currentDay) {
  const halls = getDayHalls(dayStr);
  if (halls.length <= 1) return halls[0].slug;
  // Auto-default to the hall of the user's first starred team on this day
  const mine = ENTRIES.filter(e => e.date === dayStr && e.is_jas && starredTeams.includes(e.team))
    .sort((a, b) => (parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999));
  if (mine.length && mine[0].hall) {
    const sl = hallSlug(mine[0].hall);
    if (halls.some(h => h.slug === sl)) return sl;
  }
  return halls[0].slug;
}

function getActiveHallSlug() {
  const halls = getDayHalls(currentDay);
  if (!activeHall || !halls.some(h => h.slug === activeHall)) {
    activeHall = pickDefaultHall(currentDay);
  }
  return activeHall;
}

function getActiveHallLabel() {
  const sl = getActiveHallSlug();
  const h = getDayHalls(currentDay).find(x => x.slug === sl);
  return h ? h.label : ((EVENT && EVENT.hall_label) || "Arena");
}

function getHallEntries(dayStr = currentDay, hSlug = getActiveHallSlug()) {
  const hasMulti = getDayHalls(dayStr).length > 1;
  return ENTRIES.filter(e => e.date === dayStr && (!hasMulti || hallSlug(e.hall) === hSlug));
}

function getLiveForHall(hSlug = getActiveHallSlug(), dayStr = currentDay) {
  const v = cloudLiveByHall[hSlug];
  if (isLiveActive(v, dayStr)) return v;
  // Fallback legacy cached state only for single-hall events
  if (getDayHalls(dayStr).length <= 1 && isLiveActive(cloudLiveState, dayStr)) return cloudLiveState;
  return null;
}

function getClipForEntry(e) {
  if (!e || !e.date || !e.order) return null;
  const k = `${e.date}_${hallSlug(e.hall)}_${e.order}`;
  return clipsByKey[k] || null;
}

function hasBreakBetween(dateStr, hSlug, fromOrder, toOrder) {
  if (!fromOrder || !toOrder || toOrder <= fromOrder) return false;
  return getHallEntries(dateStr, hSlug).some(x => x.is_break && x.order > fromOrder && x.order < toOrder);
}

function renderHallSwitcher() {
  const box = $("hall-switcher");
  if (!box) return;
  const halls = getDayHalls(currentDay);
  if (halls.length <= 1) { box.style.display = "none"; return; }
  const cur = getActiveHallSlug();
  box.style.display = "flex";
  box.innerHTML = halls.map(h => {
    const lv = getLiveForHall(h.slug, currentDay);
    const dTxt = lv && lv.driftMin ? ` ${lv.driftMin > 0 ? "+" + lv.driftMin : lv.driftMin}m` : "";
    return `<button type="button" class="hall-pill ${h.slug === cur ? "active" : ""}" data-hall-slug="${h.slug}">${h.label}${dTxt}</button>`;
  }).join("");
  box.querySelectorAll(".hall-pill").forEach(btn => {
    btn.addEventListener("click", () => {
      activeHall = btn.dataset.hallSlug;
      browseOrder = null;
      renderAll();
      connectRtdbStreams();
      if (IS_PRO) fetchOcrState();
    });
  });
}

const $ = id => document.getElementById(id);

function parseMinutes(tStr) {
  if (!tStr) return null;
  const m = tStr.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)$/i);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = Number(m[2]);
  const ap = m[3].toUpperCase();
  if (ap === "PM" && hh !== 12) hh += 12;
  if (ap === "AM" && hh === 12) hh = 0;
  return hh * 60 + mm;
}

function formatMinutes(totalMin) {
  if (totalMin === null || totalMin === undefined) return "—";
  let m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  let hh = Math.floor(m / 60);
  const mm = m % 60;
  const ap = hh >= 12 ? "PM" : "AM";
  hh = hh % 12;
  if (hh === 0) hh = 12;
  return `${hh}:${String(mm).padStart(2, "0")} ${ap}`;
}

function isLiveActive(val, dayStr) {
  if (!val || val.date !== dayStr || val.active === false) return false;
  return val.active === true || Number(val.order) > 0 || Number(val.driftMin) !== 0;
}

function getActiveLive() {
  return getLiveForHall(getActiveHallSlug(), currentDay);
}

function getAdjustedTime(schedStr, live) {
  if (!live || !live.driftMin) return null;
  const base = parseMinutes(schedStr);
  if (base === null) return null;
  return formatMinutes(base + live.driftMin);
}

function formatDuration(mins) {
  if (mins === null || mins === undefined) return "";
  const m = Math.round(mins);
  if (m <= 0) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

function formatAge(updatedAt) {
  if (!updatedAt) return "just now";
  const ageMin = Math.max(0, Math.round((Date.now() - updatedAt) / 60000));
  return ageMin === 0 ? "just now" : `${ageMin}m ago`;
}

function countTeamsBefore(dateStr, targetOrder, hSlug = getActiveHallSlug()) {
  return getHallEntries(dateStr, hSlug).filter(x => !x.is_break && x.order < targetOrder).length;
}

function countTeamsUntil(dateStr, liveOrder, targetOrder, hSlug = getActiveHallSlug()) {
  return getHallEntries(dateStr, hSlug).filter(x => !x.is_break && x.order > liveOrder && x.order <= targetOrder).length;
}

function countClockTeamsUntil(dateStr, effectiveSchedMins, targetOrder, hSlug = getActiveHallSlug()) {
  return getHallEntries(dateStr, hSlug).filter(x => !x.is_break && (parseMinutes(x.compete) ?? 0) >= effectiveSchedMins && x.order <= targetOrder).length;
}

function getRemainingMinutesToEntry(targetEntry, live) {
  const targetMin = parseMinutes(targetEntry.compete);
  if (targetMin === null) return null;
  const isToday = getTodayIso() === targetEntry.date;
  if (live) {
    if (isToday) {
      const estTarget = targetMin + (live.driftMin || 0);
      const now = new Date();
      const nowMins = now.getHours() * 60 + now.getMinutes();
      return Math.max(0, estTarget - nowMins);
    }
    if (live.order > 0) {
      const curEntry = getHallEntries(targetEntry.date, hallSlug(targetEntry.hall)).find(x => x.order === live.order);
      if (curEntry) {
        const curMin = parseMinutes(curEntry.compete);
        if (curMin !== null) return Math.max(0, targetMin - curMin);
      }
    }
  } else if (isToday) {
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    return targetMin > nowMins ? (targetMin - nowMins) : null;
  }
  return null;
}

function getHallLabel(entry) {
  return (entry && entry.hall) || (EVENT && EVENT.hall_label) || "Arena";
}

function fmtDayShort(iso) {
  try {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }).replace(",", "");
  } catch (_) {
    return iso;
  }
}

function getDayName(iso) {
  try {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "long" });
  } catch (_) {
    return iso;
  }
}

function renderDayTabs() {
  const uniq = [...new Set(ENTRIES.map(e => e.date).filter(Boolean))].sort();
  EVENT_DATES = uniq.length ? uniq : [DAY1_DATE, DAY2_DATE].filter(Boolean);
  if (!EVENT_DATES.includes(currentDay)) {
    const today = getTodayIso();
    currentDay = EVENT_DATES.includes(today) ? today : EVENT_DATES[0];
  }
  const hubBox = document.querySelector("#view-my-hub .day-tabs");
  const fullBox = document.querySelector("#view-full-sched .day-tabs");
  if (hubBox) {
    hubBox.innerHTML = EVENT_DATES.map((dt, i) =>
      `<button class="day-tab${dt === currentDay ? " active" : ""}" data-date="${esc(dt)}" type="button">${esc(fmtDayShort(dt).toUpperCase())} (Day ${i + 1})</button>`
    ).join("");
  }
  if (fullBox) {
    fullBox.innerHTML = EVENT_DATES.map(dt => {
      const cnt = ENTRIES.filter(e => e.date === dt).length;
      return `<button class="day-tab${dt === currentDay ? " active" : ""}" data-date="${esc(dt)}" type="button">${esc(fmtDayShort(dt).toUpperCase())} <span class="tab-cnt">(${cnt})</span></button>`;
    }).join("");
  }
  document.querySelectorAll(".day-tab").forEach(btn => {
    btn.addEventListener("click", () => {
      currentDay = btn.dataset.date;
      browseOrder = null;
      fullHallFilter = "all";
      syncDayTabsUI();
      renderAll();
      connectRtdbStreams();
    });
  });
}

function renderInfoDocs() {
  const box = $("doc-links");
  if (!box || !APP_DATA || !EVENT) return;
  const evId = APP_DATA.active_event_id;
  const comp = ((APP_DATA.season && APP_DATA.season.competitions) || []).find(c => c.event_id === evId) || {};
  const links = [];
  if (evId === "2027-01-23_su_boardwalk" && !ENTRIES.length) {
    links.push(`<a class="doc-link" href="./downloads/SU_BATB_2027_Block_Schedule.pdf" target="_blank" rel="noopener">🗓️ <span>Block Schedule (PDF)<small>Varsity Tentative • Ballroom &amp; Arena (as of 11/20)</small></span></a>`);
  }
  if (ENTRIES.length > 0) {
    links.push(`<a class="doc-link" href="./downloads/Performance_Order_LATEST.pdf" target="_blank" rel="noopener">📄 <span>Performance Order (PDF)<small>${esc(EVENT.event_name || "Latest Official Schedule")}</small></span></a>`);
    links.push(`<a class="doc-link" href="./downloads/Awards_Schedule_LATEST.pdf" target="_blank" rel="noopener">🏅 <span>Awards Schedule (PDF)<small>Official ceremony times &amp; locations</small></span></a>`);
  }
  if (comp.official_url) {
    links.push(`<a class="doc-link" href="${esc(comp.official_url)}" target="_blank" rel="noopener">🌐 <span>Official Producer Page<small>${esc(comp.name || EVENT.event_name)}${comp.dates_display ? " (" + esc(comp.dates_display) + ")" : ""}</small></span></a>`);
  }
  links.push(`<a class="doc-link" href="./coach-sheet.html">📋 <span>Live Team Times<small>Arrival, warm-up, mat &amp; awards (auto-updates)</small></span></a>`);
  box.innerHTML = links.join("");
}

async function loadData() {
  const resp = await fetch("./data/app_data.json", { cache: "no-cache" });
  APP_DATA = await resp.json();
  const evId = APP_DATA.active_event_id;
  EVENT = APP_DATA.events[evId];
  ENTRIES = EVENT.entries || [];
  DAY1_DATE = EVENT.start_date || "2027-01-23";
  DAY2_DATE = EVENT.end_date || "2027-01-24";
  const uniqDates = [...new Set(ENTRIES.map(e => e.date).filter(Boolean))].sort();
  EVENT_DATES = uniqDates.length ? uniqDates : [DAY1_DATE, DAY2_DATE].filter(Boolean);
  const today = getTodayIso();
  currentDay = EVENT_DATES.includes(today) ? today : EVENT_DATES[0];

  if ($("ev-name")) $("ev-name").textContent = EVENT.event_name;
  if ($("ev-venue") && EVENT.venue) {
    $("ev-venue").textContent = EVENT.dates_display ? `${EVENT.venue} • ${EVENT.dates_display}` : EVENT.venue;
  }
  if ($("doc-version") && EVENT.version) {
    $("doc-version").textContent = `📄 ${EVENT.version}`;
  }

  // Keep picker collapsed on first visit so parents see the schedule immediately above the fold
  if (!lsGet(LS_SETUP_DONE)) {
    lsSet(LS_SETUP_DONE, "1");
  }

  renderTeamChips();
  syncTeamsButtonLabel();
  renderSeasonModal();
  renderDayTabs();
  renderInfoDocs();
  syncViewModeUI();
  syncTierButtons();
  syncDayTabsUI();
  renderAll();
  startLivePolling();
  // Preload public 720p clips index in background so tab badge & Watch buttons light up
  ensurePublicClipsLoaded().then(() => {
    renderAll();
    handleClipsHash();
  });
  if ((location.hash || "").startsWith("#clips")) {
    handleClipsHash();
  }
}

function setViewMode(mode, scrollTop = true, { skipHistory = false } = {}) {
  const next = (mode === "full" || mode === "clips") ? mode : "hub";
  if (currentViewMode === "clips" && next !== "clips") {
    const vid = $("clips-video");
    if (vid) { try { vid.pause(); } catch (_) {} }
  }
  currentViewMode = next;
  lsSet(LS_VIEW_MODE, currentViewMode);
  if (!skipHistory && (next === "full" || next === "clips")) {
    pushNavStep();
  }
  syncViewModeUI();
  if (currentViewMode === "clips") {
    ensurePublicClipsLoaded().then(() => renderPublicClips());
    renderPublicClips();
  } else {
    renderAll();
  }
  if (scrollTop) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

function syncViewModeUI() {
  const isHub = currentViewMode === "hub";
  const isFull = currentViewMode === "full";
  const isClips = currentViewMode === "clips";
  $("btn-mode-hub").classList.toggle("active", isHub);
  $("btn-mode-full").classList.toggle("active", isFull);
  if ($("btn-mode-clips")) $("btn-mode-clips").classList.toggle("active", isClips);
  if ($("live-strip")) $("live-strip").style.display = isClips ? "none" : "block";
  $("view-my-hub").style.display = isHub ? "block" : "none";
  $("view-full-sched").style.display = isFull ? "block" : "none";
  if ($("view-clips")) $("view-clips").style.display = isClips ? "block" : "none";
}

function syncDayTabsUI() {
  document.querySelectorAll(".day-tab").forEach(b => {
    b.classList.toggle("active", b.dataset.date === currentDay);
  });
}

function syncTeamsButtonLabel() {
  const btn = $("btn-teams-toggle");
  if (!btn) return;
  btn.textContent = starredTeams.length ? `⭐ Teams (${starredTeams.length})` : "⭐ My Teams";
}

function syncTierBarVisibility() {
  const wrap = document.querySelector(".tier-bar-wrap");
  if (!wrap) return;
  wrap.style.display = (starredTeams.length > 0 && ENTRIES.length > 0) ? "block" : "none";
}

function renderTeamChips() {
  const roster = APP_DATA.season.jas_roster;
  $("team-chips").innerHTML = roster.map(r => {
    const sel = starredTeams.includes(r.team) ? "selected" : "";
    return `<button type="button" class="team-chip ${sel}" data-team="${esc(r.team)}">${esc(r.team)}</button>`;
  }).join("");

  document.querySelectorAll(".team-chip").forEach(btn => {
    btn.addEventListener("click", () => {
      const t = btn.dataset.team;
      if (starredTeams.includes(t)) {
        starredTeams = starredTeams.filter(x => x !== t);
      } else {
        starredTeams.push(t);
      }
      lsSet(LS_STARRED, JSON.stringify(starredTeams));
      syncTeamsButtonLabel();
      renderTeamChips();
      renderAll();
    });
  });
}

function syncTierButtons() {
  document.querySelectorAll(".tier-btn").forEach(b => {
    b.classList.toggle("active", Number(b.dataset.tier) === currentTier);
  });
  $("tier-desc").textContent = TIER_DESCRIPTIONS[currentTier] || "";
}

function getEffectiveStageState(dayStr, live, hSlug = getActiveHallSlug()) {
  const driftMin = live ? Number(live.driftMin || 0) : 0;
  const exactOrder = live && Number(live.order) > 0 ? Number(live.order) : 0;
  const hallRowsAll = getHallEntries(dayStr, hSlug);
  if (exactOrder > 0) {
    let order = exactOrder;
    if (getTodayIso() === dayStr) {
      const now = new Date();
      const eff = now.getHours() * 60 + now.getMinutes() - driftMin;
      const rows = hallRowsAll.filter(e => !e.is_break).sort((a, b) => a.order - b.order);
      for (const e of rows) {
        const m = parseMinutes(e.compete);
        if (m !== null && m <= eff && e.order > order) order = e.order;
      }
    }
    const entry = hallRowsAll.find(e => e.order === order) || null;
    const nextEntry = hallRowsAll.find(e => !e.is_break && e.order > order) || null;
    return { order, entry, isExact: order === exactOrder, isBeforeStart: false, isAfterEnd: false, nextEntry, driftMin };
  }
  if (getTodayIso() === dayStr) {
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const effectiveSchedMins = nowMins - driftMin;
    const dayEntries = [...hallRowsAll].sort((a, b) => a.order - b.order);
    let cur = null;
    for (const e of dayEntries) {
      const m = parseMinutes(e.compete);
      if (m !== null && m <= effectiveSchedMins) cur = e;
    }
    if (!cur) {
      return { order: 0, entry: null, isExact: false, isBeforeStart: dayEntries.length > 0, isAfterEnd: false, nextEntry: dayEntries[0] || null, driftMin };
    }
    const last = dayEntries[dayEntries.length - 1];
    const lastMin = last ? parseMinutes(last.compete) : null;
    if (last && cur.order === last.order && lastMin !== null && effectiveSchedMins > lastMin + 10) {
      return { order: 0, entry: null, isExact: false, isBeforeStart: false, isAfterEnd: true, nextEntry: null, driftMin };
    }
    const nextEntry = dayEntries.find(e => e.order > cur.order) || null;
    return { order: cur.order, entry: cur, isExact: false, isBeforeStart: false, isAfterEnd: false, nextEntry, driftMin };
  }
  return { order: 0, entry: null, isExact: false, isBeforeStart: false, isAfterEnd: false, nextEntry: null, driftMin };
}

// ── Swipeable On-Stage Card: browse upcoming teams (+1, +2, +3…) ──
let browseOrder = null; // hall order being previewed; null = live "On Stage"

function getBrowseList() {
  return getHallEntries(currentDay, getActiveHallSlug())
    .filter(e => !e.is_break)
    .sort((a, b) => a.order - b.order);
}

// Signed distance (in real teams, breaks skipped) between the live stage and an order: +N ahead, -N behind
function browseOffsetOf(stage, order) {
  const list = getBrowseList();
  const posOf = o => list.filter(e => e.order <= o).length;
  const stagePos = posOf(stage.order);
  let off = posOf(order) - stagePos;
  if (stage.entry && stage.entry.is_break && order < stage.order) off -= 1;
  return off;
}

function fmtOffset(n) {
  return n > 0 ? `+${n}` : `${n}`;
}

function stepBrowse(dir) {
  const live = getActiveLive();
  const stage = getEffectiveStageState(currentDay, live);
  const list = getBrowseList();
  const cur = browseOrder === null ? stage.order : browseOrder;
  const target = dir > 0
    ? list.find(e => e.order > cur)
    : [...list].reverse().find(e => e.order < cur);
  if (!target) return;
  const liveIsTeam = stage.entry && !stage.entry.is_break;
  browseOrder = (liveIsTeam && target.order === stage.order) ? null : target.order;
  renderLiveStrip(dir);
}

function goLiveStage() {
  if (browseOrder === null) return;
  browseOrder = null;
  renderLiveStrip(-1);
}

function renderLiveStripCore(animDir = 0) {
  const live = getActiveLive();
  const stage = getEffectiveStageState(currentDay, live);
  const strip = $("live-strip");
  const pill = $("drift-pill");
  const nextBar = $("next-jas-bar");
  const mainEl = $("live-stage-main");
  const badge = $("stage-badge");
  const goLive = $("btn-go-live");
  strip.classList.remove("is-live", "is-jas-stage", "is-preview");
  pill.classList.remove("late", "early");
  nextBar.className = "next-jas-bar";
  mainEl.classList.remove("msg");

  const browseList = getBrowseList();
  if (browseOrder !== null && !browseList.some(e => e.order === browseOrder)) browseOrder = null;
  const liveIsTeam = Boolean(stage.entry && !stage.entry.is_break);
  if (browseOrder !== null && liveIsTeam && browseOrder === stage.order) browseOrder = null;
  const browsing = browseOrder !== null;
  const offsetN = browsing ? browseOffsetOf(stage, browseOrder) : 0;
  const cursor = browsing ? browseOrder : stage.order;
  const hasNext = browseList.some(e => e.order > cursor);
  const hasPrev = browseList.some(e => e.order < cursor);

  $("btn-stage-next").disabled = !hasNext;
  $("btn-stage-prev").disabled = !hasPrev;
  const hideArrows = !hasNext && !hasPrev;
  $("btn-stage-next").classList.toggle("hidden-arrow", hideArrows);
  $("btn-stage-prev").classList.toggle("hidden-arrow", hideArrows);
  goLive.style.display = browsing ? "inline-flex" : "none";

  renderHallSwitcher();
  const hSlug = getActiveHallSlug();
  const hLabel = getActiveHallLabel();
  const dayJas = getHallEntries(currentDay, hSlug).filter(e => e.is_jas)
    .sort((a, b) => a.order - b.order);

  const d = stage.driftMin;
  $("live-strip-label").textContent = hLabel;
  if (!live) {
    pill.textContent = "On Schedule";
  } else {
    const driftTxt = d > 0 ? `+${d}m behind` : (d < 0 ? `${Math.abs(d)}m ahead` : "On time");
    if (d > 2) pill.classList.add("late");
    else if (d < -2) pill.classList.add("early");
    pill.textContent = driftTxt;
  }

  const shown = browsing
    ? getHallEntries(currentDay, hSlug).find(e => e.order === browseOrder)
    : stage.entry;

  badge.className = "stage-badge";
  if (shown) {
    strip.classList.add(shown.is_jas ? "is-jas-stage" : (browsing ? "is-preview" : "is-live"));
    if (browsing) strip.classList.add("is-preview");
    const est = d !== 0 ? getAdjustedTime(shown.compete, { driftMin: d }) : null;
    const timeNote = est ? `Sched ${shown.compete} (Est ${est})` : `Sched ${shown.compete}`;
    if (browsing) {
      badge.textContent = fmtOffset(offsetN);
      badge.classList.add("preview");
    } else {
      badge.textContent = stage.isExact ? "ON STAGE" : "ON STAGE (EST)";
      badge.classList.add("live");
    }
    $("stage-order").textContent = `#${shown.order}`;
    if (shown.is_break) {
      mainEl.textContent = shown.program;
      $("live-stage-sub").textContent = timeNote;
    } else {
      mainEl.textContent = shown.team || shown.program;
      const prog = shown.team ? `${shown.program} • ` : "";
      $("live-stage-sub").textContent = `${prog}${shown.division} • Panel ${shown.panel || "—"} • ${timeNote}`;
    }
  } else {
    mainEl.classList.add("msg");
    $("stage-order").textContent = "";
    badge.textContent = !ENTRIES.length ? "UPCOMING" : (stage.isAfterEnd ? "COMPLETE" : "SCHEDULE");
    badge.classList.add("live");
    if (stage.isBeforeStart && stage.nextEntry) {
      if (live) strip.classList.add("is-live");
      const first = stage.nextEntry;
      const est = d !== 0 ? getAdjustedTime(first.compete, { driftMin: d }) : null;
      mainEl.textContent = `${getActiveHallLabel()} Opens Soon — #1 ${first.team || first.program}`;
      $("live-stage-sub").textContent = `First routine at ${est ? `Est ${est} (Sched ${first.compete})` : first.compete} • ${first.division}`;
    } else if (stage.isAfterEnd) {
      mainEl.textContent = `${getActiveHallLabel()} Scheduled Routines Complete`;
      $("live-stage-sub").textContent = `All ${getHallEntries(currentDay, hSlug).length} routines in this hall have finished.`;
    } else if (live) {
      strip.classList.add("is-live");
      mainEl.textContent = d > 0 ? `${getActiveHallLabel()} Running +${d}m Behind Schedule`
        : d < 0 ? `${getActiveHallLabel()} Running ${Math.abs(d)}m Ahead of Schedule`
        : `${getActiveHallLabel()} Confirmed On Schedule (±0m)`;
      $("live-stage-sub").textContent = d !== 0
        ? "All upcoming warm-up, full floor & mat times adjusted automatically."
        : "All teams running on printed FINAL schedule times.";
    } else if (!ENTRIES.length) {
      mainEl.textContent = `Up Next: ${EVENT.event_name}`;
      $("live-stage-sub").textContent = "Performance order usually posts 1–2 weeks before comp. Tap below for the tentative Block Schedule.";
    } else {
      mainEl.textContent = "Running on printed FINAL schedule";
      $("live-stage-sub").textContent = `All ${ENTRIES.length} routines & JAS coach times cached offline on your phone.`;
    }
  }

  // Jersey relevance tag: is this routine a JAS team, or competing in a JAS division?
  const tagEl = $("stage-tag");
  tagEl.className = "stage-tag";
  tagEl.textContent = "";
  if (shown && !shown.is_break) {
    if (shown.is_jas) {
      tagEl.textContent = "★ JERSEY ALL STARS";
      tagEl.classList.add("jas");
    } else {
      const rivalJas = ENTRIES.filter(e => e.date === currentDay && e.is_jas && e.division === shown.division);
      if (rivalJas.length) {
        tagEl.textContent = `🏆 COMPETES vs ${rivalJas.map(j => j.team).join(" & ")}`;
        tagEl.classList.add("rival");
      } else {
        tagEl.textContent = "Not in a Jersey division";
        tagEl.classList.add("none");
      }
    }
  }

  if (animDir !== 0) {
    const body = $("stage-body");
    body.classList.remove("slide-left", "slide-right");
    void body.offsetWidth;
    body.classList.add(animDir > 0 ? "slide-left" : "slide-right");
  }

  // ── Next JAS bar (counts down relative to the card being shown) ──
  const refOrder = browsing ? browseOrder : stage.order;
  if (refOrder > 0) {
    const refJas = dayJas.find(j => j.order === refOrder);
    const nextJas = dayJas.find(j => j.order > refOrder);
    if (refJas) {
      nextBar.classList.add("urgent");
      const lead = browsing
        ? `⭐ <strong>${refJas.team}</strong> is ${fmtOffset(offsetN)}`
        : `🔥 <strong>JAS ON MAT NOW: ${refJas.team}!</strong>`;
      if (nextJas) {
        const tAway = countTeamsUntil(currentDay, refOrder, nextJas.order);
        const rem = getRemainingMinutesToEntry(nextJas, live);
        nextBar.innerHTML = `<span>${lead}</span><span>Next JAS: <strong>${nextJas.team}</strong> +${tAway}${rem !== null ? " (~" + formatDuration(rem) + ")" : ""}</span>`;
      } else {
        nextBar.innerHTML = `<span>${lead}</span><span>Final JAS routine of the day!</span>`;
      }
    } else if (nextJas) {
      const tAway = countTeamsUntil(currentDay, refOrder, nextJas.order);
      const rem = getRemainingMinutesToEntry(nextJas, live);
      const est = getAdjustedTime(nextJas.compete, live) || nextJas.compete;
      if (tAway <= 5) nextBar.classList.add("urgent");
      const leftHtml = tAway === 1
        ? `🚨 <strong>NEXT UP ON DECK: ${nextJas.team}</strong>`
        : `🐾 Next JAS: <strong>${nextJas.team}</strong>`;
      const timePart = rem !== null ? ` (~${formatDuration(rem)})` : "";
      const clockPart = d ? `Est ${est}` : nextJas.compete;
      nextBar.innerHTML = `<span>${leftHtml}</span><span>⏳ <strong>+${tAway}</strong> team${tAway === 1 ? "" : "s"}${timePart} • ${clockPart}</span>`;
    } else {
      nextBar.innerHTML = "<span>✅ All Jersey All Stars routines complete for this day.</span>";
    }
  } else if (getTodayIso() === currentDay) {
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const effectiveSchedMins = nowMins - d;
    const nextByEst = dayJas.find(j => ((parseMinutes(j.compete) ?? 0) + d) >= nowMins);
    if (nextByEst) {
      const rem = ((parseMinutes(nextByEst.compete) || 0) + d) - nowMins;
      const clockTeams = countClockTeamsUntil(currentDay, effectiveSchedMins, nextByEst.order);
      const est = getAdjustedTime(nextByEst.compete, live) || nextByEst.compete;
      if (clockTeams <= 5) nextBar.classList.add("urgent");
      const clockPart = d ? `Est ${est} (was ${nextByEst.compete})` : nextByEst.compete;
      nextBar.innerHTML = `<span>🐾 Next JAS: <strong>${nextByEst.team}</strong> (${clockPart})</span><span>⏳ ~${clockTeams} team${clockTeams === 1 ? "" : "s"} • in ${formatDuration(rem)}</span>`;
    } else {
      nextBar.innerHTML = "<span>✅ All Jersey All Stars routines complete for today.</span>";
    }
  } else if (dayJas.length) {
    const first = dayJas[0];
    const est = getAdjustedTime(first.compete, live);
    const timeTxt = est ? `Est ${est} (sched ${first.compete})` : first.compete;
    const prior = countTeamsBefore(currentDay, first.order);
    nextBar.innerHTML = `<span>🐾 First JAS Up: <strong>${first.team}</strong> at <strong>${timeTxt}</strong></span><span>Order #${first.order} (${prior === 0 ? "1st team on mat!" : prior + " teams prior"})</span>`;
  } else {
    nextBar.innerHTML = "";
  }
}


// ── Power-user mode (?pro=1 or bottom gear ⚙, persisted on device so installed PWA stays in Pro) ──
let HAS_PRO_ACCESS = false;
let IS_PRO = (() => {
  const params = new URLSearchParams(location.search);
  if (params.has("pro")) {
    const val = (params.get("pro") || "").toLowerCase();
    const on = val !== "0" && val !== "false" && val !== "off";
    HAS_PRO_ACCESS = on;
    try {
      if (on) {
        localStorage.setItem(LS_PRO, "1");
        localStorage.setItem(LS_PRO_UNLOCKED, "1");
      } else {
        localStorage.removeItem(LS_PRO);
        localStorage.removeItem(LS_PRO_UNLOCKED);
      }
    } catch (_) {}
    return on;
  }
  try {
    if (localStorage.getItem(LS_PRO) === "1") {
      HAS_PRO_ACCESS = true;
      localStorage.setItem(LS_PRO_UNLOCKED, "1");
      return true;
    }
    HAS_PRO_ACCESS = localStorage.getItem(LS_PRO_UNLOCKED) === "1";
    return false;
  } catch (_) {
    return false;
  }
})();
let proMsgText = "";
let ocrState = null; // observe-only: never used to shift the clock

let proMsgErr = false;

function renderLiveStrip(animDir = 0) {
  renderLiveStripCore(animDir);
  renderProBar();
  updateStageTimer();
}

// ── Pro: "on mat for M:SS" (OCR-observed start when we have it, else schedule + offset estimate) ──
function fmtClock(ms) {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

function estStartMs(entry) {
  const sched = parseMinutes(entry.compete);
  if (sched === null || getTodayIso() !== entry.date) return null;
  const live = getActiveLive();
  const d = live ? Number(live.driftMin || 0) : 0;
  const mid = new Date(); mid.setHours(0, 0, 0, 0);
  return mid.getTime() + (sched + d) * 60000;
}

function updateStageTimer() {
  const el = $("stage-timer");
  if (!el) return;
  if (!IS_PRO || getTodayIso() !== currentDay) { el.style.display = "none"; return; }
  const live = getActiveLive();
  const stage = getEffectiveStageState(currentDay, live);
  const browsing = browseOrder !== null;
  const shown = browsing ? getHallEntries(currentDay, getActiveHallSlug()).find(e => e.order === browseOrder) : stage.entry;
  if (!shown) { el.style.display = "none"; return; }
  const off = browsing ? browseOffsetOf(stage, browseOrder) : 0;
  const o = ocrState && ocrState.ocr;
  let startMs = null, src = "est";
  if (!browsing && o && o.date === currentDay && o.order === shown.order && o.startedAt) { startMs = Number(o.startedAt); src = "OCR"; }
  // A human On Mat / sync tap is the best "start": the timer restarts at the moment you tapped
  if (!browsing && live && Number(live.order) === shown.order && live.src !== "ocr" && live.updatedAt) { startMs = Number(live.updatedAt) - 800; src = "tap"; }
  if (startMs === null) startMs = estStartMs(shown);
  if (startMs === null || off < 0) { el.style.display = "none"; return; }
  const diff = Date.now() - startMs;
  el.style.display = "inline-block";
  el.className = "stage-timer";
  if (diff < 0) {
    el.classList.add("soon");
    el.innerHTML = `up in ${fmtClock(-diff)}<small>${src}</small>`;
  } else {
    if (!shown.is_break && diff > 210000) el.classList.add("long");
    el.innerHTML = `${shown.is_break ? "break" : "on mat"} ${fmtClock(diff)}<small>${src}</small>`;
  }
}
setInterval(() => { if (IS_PRO && APP_DATA) updateStageTimer(); }, 1000);

async function pushLiveFromApp(payload, okMsg) {
  const hSlug = getActiveHallSlug();
  const clean = {
    active: Boolean(payload.active),
    order: Math.max(0, Math.min(600, Math.round(Number(payload.order || 0)))),
    date: currentDay,
    driftMin: Math.max(-180, Math.min(240, Math.round(Number(payload.driftMin || 0)))),
    updatedAt: Date.now()
  };
  proMsgText = "Saving…"; proMsgErr = false; renderProBar();
  try {
    const resp = await fetch(`${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/${hSlug}.json`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(clean)
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const val = await resp.json();
    if (val && val.active !== false) {
      cloudLiveByHall[hSlug] = val;
      cloudLiveState = val;
      persistLiveByHall();
    } else {
      delete cloudLiveByHall[hSlug];
      cloudLiveState = null;
      persistLiveByHall();
    }
    browseOrder = null;
    proMsgText = okMsg; proMsgErr = false;
    renderAll();
  } catch (err) {
    proMsgText = `Save failed: ${err.message}`; proMsgErr = true;
    renderProBar();
  }
}

// fractional minutes, minus ~0.8s human reaction, so a tap rounds to the nearest minute instead of truncating
function proNowMins() {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes() + (n.getSeconds() + n.getMilliseconds() / 1000 - 0.8) / 60;
}

// Write ground-truth "on stage right now" tap so watcher.py auto-calibrates stream delay
function recordTruthTap(entry) {
  if (!entry || entry.is_break || getTodayIso() !== currentDay) return;
  const hSlug = getActiveHallSlug();
  fetch(`${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/${hSlug}_truth.json`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      date: currentDay,
      driftMin: 0,
      updatedAt: { ".sv": "timestamp" },
      order: entry.order,
      team: entry.team || entry.program
    })
  }).catch(() => {});
}

// Mark the shown team as on the mat right now (writes live hall offset + ground-truth calibration tap)
function proSetOnMat(entry, suffix = "") {
  if (getTodayIso() !== currentDay) { proMsgText = "Controls only work on the competition day."; proMsgErr = true; renderProBar(); return; }
  const sched = parseMinutes(entry.compete);
  if (sched === null) return;
  recordTruthTap(entry);
  if (!suffix) suffix = " • 🎯 delay sync";
  const drift = Math.round(proNowMins() - sched);
  const who = entry.team || entry.program;
  pushLiveFromApp(
    { active: true, order: entry.order, driftMin: drift },
    `📍 ${who} on mat • ${drift >= 0 ? "+" : ""}${drift}m${suffix}`
  );
}

function renderOcrClock(o) {
  const ctl = o.ctl || { push: true, delaySec: 0, mode: "pdt_auto" };
  const isPdtAuto = ctl.mode === "pdt_auto" || o.streamLagSec !== undefined || Boolean(o.hlsMode);
  const offSec = Number(ctl.delaySec ?? 0);
  const p = o.push;
  let last = "no clock push yet — waits for the next team change";
  if (p) {
    const t = new Date(p.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    last = p.status === "pushed" ? `last push #${p.order} → ${p.drift >= 0 ? "+" : ""}${p.drift}m at ${t}`
      : p.status === "held" ? `HELD #${p.order}: ${p.cur >= 0 ? "+" : ""}${p.cur}m → ${p.drift >= 0 ? "+" : ""}${p.drift}m is a big jump, needs a 2nd match`
      : p.status === "off" ? `push OFF (would be ${p.drift >= 0 ? "+" : ""}${p.drift}m)` : `push ${p.status}`;
  }
  const syncLine = isPdtAuto
    ? `⚡ Encoder PDT auto-sync${o.streamLagSec !== undefined ? ` (stream lag ${o.streamLagSec}s auto-removed` + (o.hlsMode ? ` • ${o.hlsMode}` : "") + `)` : ""}`
    : (o.calib ? `🎯 calibrated: banner lag ${o.calib.medianSec}s (n=${o.calib.n}, last ${o.calib.lastSec}s)` : `🎯 auto-calibrates on venue encoder timestamps`);
  const calibNote = isPdtAuto && o.calib
    ? `<div class="ocr-math">🎯 banner-to-mat fine-tune: ${o.calib.medianSec >= 0 ? "+" : ""}${o.calib.medianSec}s (n=${o.calib.n})</div>`
    : "";
  const chipLabel = isPdtAuto ? `Offset ${offSec >= 0 && offSec !== 0 ? "+" : ""}${offSec}s ✎` : `Delay ${offSec}s ✎`;
  return `<div class="ocr-clock">
    <div class="ocr-sub">⏱ ${last}</div>
    ${p && p.math ? `<div class="ocr-math">${p.math}</div>` : ""}
    <div class="ocr-math">${syncLine}</div>
    ${calibNote}
    <div class="ocr-ctl">
      <button class="pro-chip ${ctl.push ? "on" : ""}" data-pro="ocrpush">${ctl.push ? "OCR drives clock: ON" : "OCR drives clock: OFF"}</button>
      <button class="pro-chip" data-pro="ocrdelay">${chipLabel}</button>
    </div>
  </div>`;
}

async function writeOcrCtl(patch) {
  const hSlug = getActiveHallSlug();
  const cur = (ocrState && ocrState.ocr && ocrState.ocr.ctl) || { push: true, delaySec: 0, mode: "pdt_auto" };
  const next = { ...cur, ...patch, mode: "pdt_auto" };
  try {
    await fetch(`${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/${hSlug}_ocr_ctl.json`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: currentDay, driftMin: 0, updatedAt: Date.now(), push: Boolean(next.push), delaySec: Number(next.delaySec), mode: "pdt_auto" })
    });
    if (ocrState && ocrState.ocr) ocrState.ocr.ctl = next;
    proMsgText = `OCR clock push ${next.push ? "ON" : "OFF"} • offset ${next.delaySec >= 0 && next.delaySec !== 0 ? "+" : ""}${next.delaySec}s (watcher applies within ~6s)`;
    proMsgErr = false;
  } catch (e) { proMsgText = `Save failed: ${e.message}`; proMsgErr = true; }
  renderProBar();
}

function renderOcrCompare(stage) {
  const o = ocrState && ocrState.ocr;
  if (!o || o.date !== currentDay) {
    return `<div class="ocr-box none">👁 OCR: ${o ? "other day" : "no detection yet"}</div>`;
  }
  const ageS = Math.max(0, Math.round((Date.now() - Number(o.seenAt || 0)) / 1000));
  const age = ageS < 90 ? `${ageS}s ago` : `${Math.round(ageS / 60)}m ago`;
  const list = getBrowseList();
  const posOf = ord => list.filter(e => e.order <= ord).length;
  const stagePos = posOf(stage.order || 0);
  const diff = posOf(o.order) - stagePos;
  let cmp, cls;
  if (!stage.order) { cmp = "app has no stage yet"; cls = "warn"; }
  else if (diff === 0) { cmp = "✓ matches app"; cls = "ok"; }
  else if (diff > 0) { cmp = `OCR is ${diff} team${diff === 1 ? "" : "s"} AHEAD of app`; cls = "warn"; }
  else { cmp = `OCR is ${-diff} team${diff === -1 ? "" : "s"} BEHIND app`; cls = "warn"; }
  const d = Number(o.impliedDriftMin || 0);
  return `<div class="ocr-box ${cls}">
    <div class="ocr-top">👁 OCR sees <strong>#${o.order} ${o.team || o.program}</strong> <span class="ocr-age">${age}</span></div>
    <div class="ocr-sub">${cmp} • implied offset ${d >= 0 ? "+" : ""}${d}m • match ${o.score}%</div>
    ${o.reject ? `<div class="ocr-sub" style="color:#fcd34d;">⚠ ignored ${o.reject.team}: ${o.reject.reason}</div>` : ""}
    ${renderOcrClock(o)}
  </div>`;
}

function getStandardParentUrl() {
  const u = new URL(window.location.href);
  u.search = "";
  u.hash = "";
  u.pathname = u.pathname.replace(/\/index\.html$/i, "/");
  return u.toString();
}

function getParentShareMessage() {
  const evName = (EVENT && EVENT.event_name) ? EVENT.event_name : "Jersey All Stars";
  return `${evName} — Live Schedule & Scores: ${getStandardParentUrl()}`;
}

function buildParentSmsHref() {
  const body = encodeURIComponent(getParentShareMessage());
  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);
  return isIos ? `sms:&body=${body}` : `sms:?body=${body}`;
}

function syncBrandTitleUI() {
  const title = $("brand-title");
  if (!title) return;
  title.classList.toggle("pro-toggleable", HAS_PRO_ACCESS);
  title.classList.toggle("is-pro", IS_PRO);
  if (HAS_PRO_ACCESS) {
    title.setAttribute("role", "button");
    title.setAttribute("tabindex", "0");
    title.setAttribute("aria-pressed", String(IS_PRO));
    title.setAttribute("title", IS_PRO ? "Pro View ON — tap for Standard Parent View" : "Standard Parent View — tap for Pro View");
  } else {
    title.removeAttribute("role");
    title.removeAttribute("tabindex");
    title.removeAttribute("aria-pressed");
    title.removeAttribute("title");
  }
}

function setProMode(on, { keepUnlocked = true, scrollTop = false } = {}) {
  IS_PRO = Boolean(on);
  if (IS_PRO) {
    HAS_PRO_ACCESS = true;
    lsSet(LS_PRO, "1");
    lsSet(LS_PRO_UNLOCKED, "1");
    proMsgText = "";
    proMsgErr = false;
    history.replaceState(history.state, "", "./?pro=1");
    renderAll();
    connectRtdbStreams();
    fetchOcrState();
    fetchClipsState();
    if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
  } else {
    if (!keepUnlocked) {
      HAS_PRO_ACCESS = false;
      lsDel(LS_PRO_UNLOCKED);
    }
    lsDel(LS_PRO);
    ocrState = null;
    clipsByKey = {};
    proMsgText = "";
    proMsgErr = false;
    history.replaceState(history.state, "", getStandardParentUrl());
    connectRtdbStreams();
    renderAll();
  }
}

function renderProBar() {
  syncBrandTitleUI();
  const bar = $("pro-bar");
  if (!bar) return;
  if (!IS_PRO) { bar.style.display = "none"; bar.innerHTML = ""; return; }
  bar.style.display = "block";
  const live = getActiveLive();
  const stage = getEffectiveStageState(currentDay, live);
  const browsing = browseOrder !== null;
  const hSlug = getActiveHallSlug();
  const shown = browsing
    ? getHallEntries(currentDay, hSlug).find(e => e.order === browseOrder)
    : stage.entry;
  const name = shown ? esc(shown.team || shown.program) : "";
  let html = `<div class="pro-head">
    <span>⚡ PRO CONTROLS • ${esc(getActiveHallLabel())}</span>
    <span class="pro-head-actions">
      <a class="pro-share-btn" href="http://192.168.1.152:8795/live-feed" target="_blank" rel="noopener" title="Open live OCR, Firebase &amp; command play-by-play">📡 Live Feed</a>
      <a class="pro-share-btn scrubber-btn" href="http://192.168.1.152:8795/bid-scrubber" target="_blank" rel="noopener" title="Open Pro Bid Reveal Scrubber">🏆 Bid Scrubber</a>
      <a class="pro-share-btn" href="http://192.168.1.152:8795/" target="_blank" rel="noopener" title="Open private JAS clip player">📺 Clips</a>
      <a class="pro-share-btn" href="https://drive.google.com/drive/folders/1g8eFJOvUDOablCZhww_gC36jLmupV8t4" target="_blank" rel="noopener" title="Open JAS Share on Google Drive (26-27 Competitions > event > Day / Scores)">🎬 Drive</a>
      <a class="pro-share-btn" href="${buildParentSmsHref()}" data-pro="sms" title="Text standard parent link via Messages">💬 Text</a>
      <button class="pro-share-btn icon-only" type="button" data-pro="share" aria-label="Share or copy parent link" title="Share or copy parent link">↗</button>
    </span>
  </div>` + renderOcrCompare(stage);
  const behind = browsing && browseOffsetOf(stage, browseOrder) < 0;
  if (shown && !shown.is_break) {
    html += `<button class="pro-btn primary" data-pro="onmat">📍 On Mat Now: ${name}${behind ? " (move back)" : ""}</button>`;
  } else if (shown && shown.is_break) {
    html += `<div class="pro-lbl">Break in progress — swipe ◀ ▶ to a team to mark it on mat now.</div>`;
  } else {
    html += `<div class="pro-lbl">No team on stage — swipe ◀ ▶ to a team to mark it on mat now.</div>`;
  }
  html += `<button class="pro-btn clear" data-pro="clear">⏹ Clear offset (back to schedule)</button>`;
  if (proMsgText) html += `<div class="pro-msg${proMsgErr ? " err" : ""}">${proMsgText}</div>`;
  bar.innerHTML = html;
}

(function initProBar() {
  const bar = $("pro-bar");
  if (!bar) return;
  bar.addEventListener("click", ev => {
    const b = ev.target.closest("[data-pro]");
    if (!b || !IS_PRO) return;
    const live = getActiveLive();
    const stage = getEffectiveStageState(currentDay, live);
    const shown = browseOrder !== null
      ? getHallEntries(currentDay, getActiveHallSlug()).find(e => e.order === browseOrder)
      : stage.entry;
    const act = b.dataset.pro;
    if (act === "sms") {
      const url = getStandardParentUrl();
      navigator.clipboard?.writeText(url).catch(() => {});
      proMsgText = `💬 Opened Messages with parent link: ${url}`;
      proMsgErr = false;
      setTimeout(() => renderProBar(), 60);
      return;
    }
    if (act === "share") {
      const url = getStandardParentUrl();
      const text = getParentShareMessage();
      const title = (EVENT && EVENT.event_name) || "Jersey All Stars";
      const copyFallback = () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(() => {
            proMsgText = `📋 Copied parent link: ${url}`;
            proMsgErr = false;
            renderProBar();
          }).catch(() => {
            prompt("Copy standard parent link:", url);
          });
        } else {
          prompt("Copy standard parent link:", url);
        }
      };
      if (navigator.share) {
        navigator.share({ title, text, url }).then(() => {
          proMsgText = `✅ Shared parent link: ${url}`;
          proMsgErr = false;
          renderProBar();
        }).catch(err => {
          if (err && err.name === "AbortError") return;
          copyFallback();
        });
      } else {
        copyFallback();
      }
      return;
    }
    if (act === "ocrpush" || act === "ocrdelay") {
      const cur = (ocrState && ocrState.ocr && ocrState.ocr.ctl) || { push: true, delaySec: 0, mode: "pdt_auto" };
      if (act === "ocrpush") writeOcrCtl({ push: !cur.push });
      else {
        const v = prompt("Fine-tune banner-to-mat offset in seconds (0 = automatic encoder PDT; + if banner appears late, - if early):", String(cur.delaySec ?? 0));
        if (v !== null && v.trim() !== "" && !Number.isNaN(Number(v))) writeOcrCtl({ delaySec: Math.max(-25, Math.min(35, Number(v))), mode: "pdt_auto" });
      }
      return;
    }
    if (act === "clear") {
      pushLiveFromApp({ active: false, order: 0, driftMin: 0 }, "⏹ Cleared — back to printed schedule.");
    } else if (act === "onmat" && shown) {
      proSetOnMat(shown);
    }
  });
})();

// Swipe (touch + mouse drag): left = next team, right = back toward live
(function initStageSwipe() {
  const el = $("stage-body");
  if (!el) return;
  let sx = 0, sy = 0, tracking = false;
  el.addEventListener("pointerdown", ev => {
    tracking = true; sx = ev.clientX; sy = ev.clientY;
  });
  const end = ev => {
    if (!tracking) return;
    tracking = false;
    const dx = ev.clientX - sx, dy = ev.clientY - sy;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) stepBrowse(dx < 0 ? 1 : -1);
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", () => { tracking = false; });
  $("btn-stage-next").addEventListener("click", () => stepBrowse(1));
  $("btn-stage-prev").addEventListener("click", () => stepBrowse(-1));
  $("btn-go-live").addEventListener("click", goLiveStage);
})();

function buildClipButtonHtml(e) {
  if (IS_PRO) {
    const proClip = getClipForEntry(e);
    if (proClip) {
      return `<a class="clip-link-pill" href="${esc(proClip.watch_url || proClip.mobile_url)}" target="_blank" rel="noopener">🎬 Watch</a>`;
    }
  }
  const pubClip = findPublicClipForEntry(e);
  if (pubClip) {
    return `<button type="button" class="clip-link-pill" data-open-clip="${esc(pubClip.key)}">🎬 Watch</button>`;
  }
  return "";
}

function buildStagedScheduleCardHtml() {
  const isBatb = APP_DATA && APP_DATA.active_event_id === "2027-01-23_su_boardwalk";
  const ctaHtml = isBatb
    ? `<a class="staged-pdf-btn" href="./downloads/SU_BATB_2027_Block_Schedule.pdf" target="_blank" rel="noopener">📄 Open Tentative Block Schedule (PDF)</a>`
    : `<button type="button" class="staged-pdf-btn" id="btn-staged-open-info">📄 View Event Info &amp; Documents</button>`;
  return `
    <div class="my-team-card">
      <div class="mtc-div">Schedule not yet released for <strong>${esc(EVENT.event_name)}</strong>. Check the tentative Block Schedule while waiting for the official performance order.</div>
      ${ctaHtml}
    </div>`;
}

function renderTier1MyTeams() {
  const myEntries = ENTRIES.filter(e => e.date === currentDay && e.is_jas && starredTeams.includes(e.team))
    .sort((a, b) => (parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999) || a.order - b.order);

  if (!starredTeams.length) {
    $("my-teams-count").textContent = "";
    const cta = `
      <button type="button" id="btn-inline-pick-teams" class="pick-teams-cta">
        <span>⭐ Pick your athlete's team to highlight their times</span>
        <span style="color:#5eead4; white-space:nowrap;">Pick →</span>
      </button>`;
    $("my-teams-container").innerHTML = !ENTRIES.length ? (cta + buildStagedScheduleCardHtml()) : cta;
    const pickBtn = $("btn-inline-pick-teams");
    if (pickBtn) {
      pickBtn.addEventListener("click", () => {
        const el = $("picker-card");
        if (el) {
          el.style.display = "block";
          pushNavStep();
          el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    }
    const infoBtn = $("btn-staged-open-info");
    if (infoBtn) infoBtn.addEventListener("click", () => { $("update-modal").style.display = "flex"; pushNavStep(); });
    return;
  }

  $("my-teams-count").textContent = `${myEntries.length} competing ${getDayName(currentDay)}`;

  if (!ENTRIES.length) {
    $("my-teams-container").innerHTML = buildStagedScheduleCardHtml();
    const infoBtn = $("btn-staged-open-info");
    if (infoBtn) infoBtn.addEventListener("click", () => { $("update-modal").style.display = "flex"; pushNavStep(); });
    return;
  }

  if (!myEntries.length) {
    $("my-teams-container").innerHTML = `
      <div class="my-team-card">
        <div class="mtc-div">None of your selected teams compete on this day (1-day Novice/Prep teams compete Saturday only). Tap ⚙️ My Teams or switch days.</div>
      </div>`;
    return;
  }

  $("my-teams-container").innerHTML = myEntries.map(e => {
    const eHallSlug = hallSlug(e.hall);
    const eLive = getLiveForHall(eHallSlug, currentDay);
    const estComp = getAdjustedTime(e.compete, eLive);
    const estWu = getAdjustedTime(e.warmup_checkin, eLive);
    const estFf = getAdjustedTime(e.full_floor, eLive);
    const stage = getEffectiveStageState(currentDay, eLive, eHallSlug);
    const liveOrder = stage.order;
    const teamsAway = (liveOrder && e.order > liveOrder)
      ? countTeamsUntil(currentDay, liveOrder, e.order, eHallSlug)
      : null;
    const remMin = getRemainingMinutesToEntry(e, eLive);
    const multiHall = getDayHalls(currentDay).length > 1;
    const hallTag = multiHall && e.hall ? `<span class="hall-badge">${esc(e.hall)}</span>` : "";
    const brkNote = (liveOrder && hasBreakBetween(currentDay, eHallSlug, liveOrder, e.order)) ? ` • ⏸ break before` : "";
    const clipBtn = buildClipButtonHtml(e);

    let badgeTxt = `#${e.order} in ${esc(getHallLabel(e))}`;
    let badgeCls = "away-badge";
    let cardCls = "my-team-card";
    let countdownChipHtml = "";

    if (liveOrder) {
      if (e.order === liveOrder) {
        badgeTxt = "🔥 ON MAT NOW";
        badgeCls += " urgent";
        cardCls += " on-stage";
        countdownChipHtml = `<span class="cd-chip now">🔥 Performing Now</span>`;
      } else if (e.order > liveOrder) {
        badgeTxt = teamsAway === 1 ? "🚨 ON DECK NEXT" : `${teamsAway} teams away`;
        if (teamsAway <= 6) badgeCls += " urgent";
        if (teamsAway === 1) {
          countdownChipHtml = `<span class="cd-chip urgent">🚨 On Deck • 1 team${remMin !== null ? " (~" + formatDuration(remMin) + ")" : ""}</span>`;
        } else {
          countdownChipHtml = `<span class="cd-chip ${teamsAway <= 6 ? "urgent" : "active"}">⏳ ${teamsAway} teams${remMin !== null ? " (~" + formatDuration(remMin) + ")" : ""}</span>`;
        }
      } else {
        badgeTxt = "Completed ✓";
        cardCls += " done";
        countdownChipHtml = `<span class="cd-chip done">✓ Completed</span>`;
      }
    } else if (getTodayIso() === currentDay) {
      const now = new Date();
      const nowMins = now.getHours() * 60 + now.getMinutes();
      const d = eLive ? Number(eLive.driftMin || 0) : 0;
      const targetMin = parseMinutes(e.compete);
      if (targetMin !== null && (targetMin + d) >= nowMins) {
        const clockTeams = countClockTeamsUntil(currentDay, nowMins - d, e.order, eHallSlug);
        if (clockTeams <= 5) badgeCls += " urgent";
        countdownChipHtml = `<span class="cd-chip ${clockTeams <= 5 ? "urgent" : "active"}">⏳ ~${clockTeams} team${clockTeams === 1 ? "" : "s"} (${formatDuration(remMin)})</span>`;
      } else if (targetMin !== null) {
        badgeTxt = "Completed ✓";
        cardCls += " done";
        countdownChipHtml = `<span class="cd-chip done">✓ Completed</span>`;
      }
    } else {
      const prior = countTeamsBefore(currentDay, e.order, eHallSlug);
      countdownChipHtml = `<span class="cd-chip">⏳ ${prior === 0 ? "1st on mat" : prior + " teams prior"}</span>`;
    }

    const dismissalTxt = e.coach_checkin_notes ? ` • ${esc(e.coach_checkin_notes)}` : "";

    return `
      <div class="${cardCls}">
        <div class="mtc-top">
          <div>
            <div class="mtc-name">⭐ ${esc(e.team)}${hallTag} ${clipBtn}</div>
            <div class="mtc-div">${esc(e.division)} • #${e.division_seq} of ${e.division_total} in Div • Panel ${esc(e.panel || "—")} • Hall #${e.order}${brkNote}</div>
          </div>
          <span class="${badgeCls}">${badgeTxt}</span>
        </div>
        <div class="mtc-timeline">
          <div class="tl-box">
            <div class="tl-lbl">Arrival</div>
            <div class="tl-val" style="color:#fde68a;">${e.coach_meet_time && !e.coach_meet_time.startsWith("TBD") ? esc(e.coach_meet_time) : "TBD"}</div>
          </div>
          <div class="tl-box">
            <div class="tl-lbl">Warm-Up In</div>
            <div class="tl-val">${esc(e.warmup_checkin)}</div>
            ${estWu ? `<div class="tl-est">~${esc(estWu)}</div>` : ""}
          </div>
          <div class="tl-box">
            <div class="tl-lbl">Full Floor</div>
            <div class="tl-val">${esc(e.full_floor)}</div>
            ${estFf ? `<div class="tl-est">~${esc(estFf)}</div>` : ""}
          </div>
          <div class="tl-box highlight">
            <div class="tl-lbl">ON MAT</div>
            <div class="tl-val">${esc(e.compete)}</div>
            ${estComp ? `<div class="tl-est">Est ~${esc(estComp)}</div>` : ""}
          </div>
        </div>
        <div class="mtc-footer">
          <div class="mtc-footer-left">
            <span><strong>${esc(e.tp)}</strong> Athletes</span>
            ${countdownChipHtml}
          </div>
          <span>Awards: <strong>${esc(e.awards_time || "TBD")}</strong>${dismissalTxt}</span>
        </div>
      </div>
    `;
  }).join("");
}

function renderTier2JasFeed() {
  const sec = $("sec-tier2");
  if (!ENTRIES.length || (currentTier < 2 && starredTeams.length > 0)) {
    sec.style.display = "none";
    return;
  }
  sec.style.display = "block";
  const multiHall = getDayHalls(currentDay).length > 1;

  const jasRows = ENTRIES.filter(e =>
    e.date === currentDay && (e.is_jas || (e.is_break && (e.program || "").toUpperCase().includes("LUNCH")))
  ).sort((a, b) => (parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999) || a.order - b.order);

  $("jas-feed-container").innerHTML = jasRows.map(e => {
    const eHallSlug = hallSlug(e.hall);
    const hallTag = multiHall && e.hall ? `<span class="hall-badge">${esc(e.hall)}</span>` : "";
    if (e.is_break) {
      return `<div class="feed-row break-row">⏸️ #${e.order} — ${esc(e.program)} (${esc(e.compete)})${hallTag}</div>`;
    }
    const eLive = getLiveForHall(eHallSlug, currentDay);
    const liveOrder = getEffectiveStageState(currentDay, eLive, eHallSlug).order;
    const isStarred = starredTeams.includes(e.team);
    const isPast = liveOrder && e.order < liveOrder;
    const isNow = liveOrder && e.order === liveOrder;
    const est = getAdjustedTime(e.compete, eLive);
    const clipBtn = buildClipButtonHtml(e);

    let cls = "feed-row " + (isStarred ? "starred-row" : "jas-row");
    if (isPast) cls += " past-row";
    if (isNow) cls += " live-now-row";

    let away = "";
    if (liveOrder && e.order > liveOrder) {
      const tAway = countTeamsUntil(currentDay, liveOrder, e.order, eHallSlug);
      const rem = getRemainingMinutesToEntry(e, eLive);
      away = ` • ⏳ ${tAway === 1 ? "On Deck" : tAway + " teams"}${rem !== null ? " (~" + formatDuration(rem) + ")" : ""}`;
    }

    return `
      <div class="${cls}">
        <div class="fr-time">
          <div class="fr-sched">${esc(e.compete)}</div>
          ${est ? `<div class="fr-est">~${esc(est)}</div>` : ""}
          <div class="fr-order">#${e.order} • Pnl ${esc(e.panel || "—")}</div>
        </div>
        <div class="fr-body">
          <div class="fr-title">${isStarred ? "⭐ " : ""}${esc(e.team)}${hallTag} ${clipBtn}</div>
          <div class="fr-sub">${esc(e.division)} (#${e.division_seq} of ${e.division_total}) • Arr ${esc(e.coach_meet_time || "TBD")} • WU ${esc(e.warmup_checkin)}${away}</div>
        </div>
      </div>
    `;
  }).join("");
}

function renderRivalsSection() {
  const sec = $("sec-rivals");
  if (!ENTRIES.length || currentTier < 3 || (currentTier === 3 && !starredTeams.length)) {
    sec.style.display = "none";
    return;
  }
  sec.style.display = "block";
  const multiHall = getDayHalls(currentDay).length > 1;

  const targetJasEntries = ENTRIES.filter(e =>
    e.date === currentDay &&
    e.is_jas &&
    (currentTier === 4 || starredTeams.includes(e.team))
  ).sort((a, b) => (parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999) || a.order - b.order);

  $("rivals-hdr-title").textContent = currentTier === 3 ? "🏆 My Division Rivals" : "🏆 All JAS Divisions & Rivals";
  $("rivals-hdr-sub").textContent = `${targetJasEntries.length} division${targetJasEntries.length === 1 ? "" : "s"}`;

  $("rivals-container").innerHTML = targetJasEntries.map(jas => {
    const divTeams = ENTRIES.filter(e => e.date === currentDay && e.division === jas.division)
      .sort((a, b) => (parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999) || a.order - b.order);

    const rowsHtml = divTeams.map(t => {
      const tHallSlug = hallSlug(t.hall);
      const tLive = getLiveForHall(tHallSlug, currentDay);
      const tStageOrd = getEffectiveStageState(currentDay, tLive, tHallSlug).order;
      const isUs = t.is_jas;
      const isPast = tStageOrd && t.order < tStageOrd;
      const isNow = tStageOrd && t.order === tStageOrd;
      const est = getAdjustedTime(t.compete, tLive);
      const hallTag = multiHall && t.hall ? `<span class="hall-badge">${esc(t.hall)}</span>` : "";

      let cls = "feed-row " + (isUs ? "starred-row" : "rival-row");
      if (isPast) cls += " past-row";
      if (isNow) cls += " live-now-row";

      return `
        <div class="${cls}" style="border-radius:0; border-left-width:4px; border-right:none; border-top:none;">
          <div class="fr-time">
            <div class="fr-sched">${esc(t.compete)}</div>
            ${est ? `<div class="fr-est">~${esc(est)}</div>` : ""}
            <div class="fr-order">#${t.order}</div>
          </div>
          <div class="fr-body">
            <div class="fr-title">${isUs ? "⭐ " : ""}${esc(t.program)}${t.team ? " — " + esc(t.team) : ""}${hallTag}</div>
            <div class="fr-sub">Div #${t.division_seq}/${t.division_total} • ${esc(t.location)} • ${esc(t.tp || "—")} athletes</div>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="div-card">
        <div class="div-card-hdr">
          <div class="div-card-title">${esc(jas.team)} — ${esc(jas.division)}</div>
          <div class="div-card-meta">${divTeams.length} Team${divTeams.length === 1 ? " (Unopposed)" : "s"} • Panel ${esc(jas.panel || "—")}</div>
        </div>
        <div>${rowsHtml}</div>
      </div>
    `;
  }).join("");
}

function renderFullHallFilter() {
  const box = $("full-hall-filter");
  if (!box) return;
  const halls = getDayHalls(currentDay);
  if (halls.length <= 1) {
    fullHallFilter = "all";
    box.style.display = "none";
    return;
  }
  if (fullHallFilter !== "all" && !halls.some(h => h.slug === fullHallFilter)) {
    fullHallFilter = "all";
  }
  box.style.display = "flex";
  box.innerHTML = `<button type="button" class="hall-pill ${fullHallFilter === "all" ? "active" : ""}" data-full-hall="all">All Halls</button>` +
    halls.map(h => `<button type="button" class="hall-pill ${fullHallFilter === h.slug ? "active" : ""}" data-full-hall="${esc(h.slug)}">${esc(h.label)}</button>`).join("");
  box.querySelectorAll("[data-full-hall]").forEach(btn => {
    btn.addEventListener("click", () => {
      fullHallFilter = btn.dataset.fullHall;
      renderFullHallSection();
    });
  });
}

function renderFullHallSection() {
  if (currentViewMode !== "full") return;

  renderFullHallFilter();
  const live = getActiveLive();
  const liveOrder = getEffectiveStageState(currentDay, live).order;
  const rawSearch = $("hall-search").value || "";
  const q = rawSearch.trim().toLowerCase();
  $("btn-clear-search").style.display = rawSearch.length > 0 ? "flex" : "none";
  $("btn-jump-live").style.display = liveOrder ? "inline-block" : "none";

  const jasDivMap = new Map();
  ENTRIES.filter(e => e.date === currentDay && e.is_jas).forEach(j => jasDivMap.set(j.division, j.team));

  const dayEntries = ENTRIES.filter(e => e.date === currentDay);
  let rows = dayEntries;

  if (fullHallFilter !== "all") {
    rows = rows.filter(e => hallSlug(e.hall) === fullHallFilter);
  }
  if (currentQuickFilter === "jas") {
    rows = rows.filter(e => e.is_jas);
  } else if (currentQuickFilter === "rivals") {
    rows = rows.filter(e => e.is_jas || jasDivMap.has(e.division));
  }

  if (q) {
    const qDigits = q.replace(/^#/, "");
    rows = rows.filter(e =>
      String(e.order) === qDigits ||
      String(e.order).includes(q) ||
      (e.program && e.program.toLowerCase().includes(q)) ||
      (e.team && e.team.toLowerCase().includes(q)) ||
      (e.division && e.division.toLowerCase().includes(q)) ||
      (e.hall && e.hall.toLowerCase().includes(q)) ||
      (e.location && e.location.toLowerCase().includes(q)) ||
      (e.compete && e.compete.toLowerCase().includes(q)) ||
      (e.panel && ("panel " + e.panel.toLowerCase()).includes(q))
    );
  }

  rows = [...rows].sort((a, b) =>
    fullHallFilter === "all" && getDayHalls(currentDay).length > 1
      ? ((parseMinutes(a.compete) ?? 9999) - (parseMinutes(b.compete) ?? 9999) || a.order - b.order)
      : (a.order - b.order)
  );

  $("full-hall-count").textContent = rows.length === dayEntries.length
    ? `${rows.length} entries`
    : `${rows.length} of ${dayEntries.length}`;

  if (!ENTRIES.length) {
    $("full-hall-container").innerHTML = `
      <div class="my-team-card" style="text-align:center; padding:18px;">
        <div class="mtc-div">Performance Order not yet released for <strong>${esc(EVENT.event_name)}</strong> (${esc(EVENT.dates_display || "TBD")}). Tap <strong>ⓘ Info</strong> above for the tentative Block Schedule.</div>
      </div>`;
    return;
  }

  if (!rows.length) {
    $("full-hall-container").innerHTML = `
      <div class="my-team-card" style="text-align:center; padding:18px;">
        <div class="mtc-div">No routines match "<strong>${esc(rawSearch)}</strong>" on ${esc(getDayName(currentDay))}.</div>
      </div>`;
    return;
  }

  const multiHall = getDayHalls(currentDay).length > 1;
  $("full-hall-container").innerHTML = rows.map(e => {
    const eHallSlug = hallSlug(e.hall);
    const hallTag = multiHall && e.hall ? `<span class="hall-badge">${esc(e.hall)}</span>` : "";
    if (e.is_break) {
      return `<div id="routine-row-${esc(eHallSlug)}-${e.order}" class="feed-row break-row">⏸️ #${e.order} — ${esc(e.program)} (${esc(e.compete)})${hallTag}</div>`;
    }
    const isUs = e.is_jas;
    const rivalOf = !isUs ? jasDivMap.get(e.division) : null;
    const eLive = getLiveForHall(eHallSlug, currentDay);
    const eStageOrd = getEffectiveStageState(currentDay, eLive, eHallSlug).order;
    const isPast = eStageOrd && e.order < eStageOrd;
    const isNow = eStageOrd && e.order === eStageOrd;
    const est = getAdjustedTime(e.compete, eLive);

    let cls = "feed-row";
    if (isUs) cls += starredTeams.includes(e.team) ? " starred-row" : " jas-row";
    else if (rivalOf) cls += " rival-row";
    if (isPast) cls += " past-row";
    if (isNow) cls += " live-now-row";

    let badge = "";
    if (isNow) badge += `<span class="tag-badge" style="background:rgba(34,197,94,0.22); color:#86efac; margin-right:4px;">🔥 ON MAT</span>`;
    if (isUs) badge += `<span class="tag-badge tag-jas">★ JAS TOMS RIVER</span>`;
    else if (rivalOf) badge += `<span class="tag-badge tag-rival">🏆 ${esc(rivalOf)} Rival</span>`;

    const wuNote = e.warmup_checkin ? ` • WU ${esc(e.warmup_checkin)}` : "";

    return `
      <div id="routine-row-${esc(eHallSlug)}-${e.order}" class="${cls}">
        <div class="fr-time">
          <div class="fr-sched">${esc(e.compete)}</div>
          ${est ? `<div class="fr-est">~${esc(est)}</div>` : ""}
          <div class="fr-order">#${e.order} • Pnl ${esc(e.panel || "—")}</div>
        </div>
        <div class="fr-body">
          <div class="fr-title">${esc(e.program)}${e.team ? " — " + esc(e.team) : ""}${hallTag}</div>
          <div class="fr-sub">${esc(e.division)}${wuNote} • ${esc(e.location)}</div>
          ${badge}
        </div>
      </div>
    `;
  }).join("");
}

function renderSeasonModal() {
  const comps = APP_DATA.season.competitions;
  $("season-list").innerHTML = comps.map(c => {
    const activeBadge = c.event_id === APP_DATA.active_event_id
      ? `<span class="tag-badge tag-jas" style="margin-left:6px;">ACTIVE SCHEDULE LOADED</span>`
      : "";
    const scopeBadge = `<span style="color:#5eead4; font-weight:700;">${esc(c.teams_attending)}</span>`;
    const linkHtml = c.official_url
      ? `<a href="${esc(c.official_url)}" target="_blank" rel="noopener" class="link-btn" style="margin-left:6px;">Producer Page ↗</a>`
      : "";

    return `
      <div class="season-item">
        <div style="font-size:0.86rem; font-weight:800; color:#fff;">
          ${esc(c.seq)}. ${esc(c.name)} — <span style="color:var(--teal);">${esc(c.dates_display)}</span>${activeBadge}
        </div>
        <div style="font-size:0.74rem; color:var(--text-muted); margin-top:2px;">
          📍 ${esc(c.venue_detail || c.location)} • ${scopeBadge}
        </div>
        <div style="font-size:0.7rem; color:var(--text-dim); margin-top:3px;">
          📡 <strong>Schedule Radar:</strong> ${esc(c.schedule_radar || "TBD")} ${linkHtml}
        </div>
      </div>
    `;
  }).join("");
}

// ── Parent In-App 720p Clips Gallery (Isolated Read-Only Tailscale Funnel) ──
function fmtClipDur(s) {
  const n = Math.max(0, Math.round(Number(s || 0)));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}

function updateClipsTabCount() {
  const el = $("clips-tab-cnt");
  if (!el) return;
  const n = (publicClipsData && Array.isArray(publicClipsData.clips)) ? publicClipsData.clips.length : 0;
  el.textContent = n > 0 ? `(${n})` : "";
}

function isIOSDevice() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function showIosSaveTip() {
  if (!isIOSDevice()) return;
  const msg = $("clips-share-msg");
  if (msg) {
    msg.textContent = "iPhone tip: Tap Download → open Downloads (↓) → Share → Save Video to add to Photos.";
    msg.style.display = "block";
  }
}

async function ensurePublicClipsLoaded(force = false) {
  if (publicClipsData && !force) return publicClipsData;
  if (publicClipsPromise && !force) return publicClipsPromise;
  publicClipsPromise = (async () => {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
    try {
      const r = await fetch(`${PUBLIC_CLIPS_BASE}/api/clips`, {
        cache: "no-cache",
        ...(ctrl ? { signal: ctrl.signal } : {})
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (j && Array.isArray(j.clips)) {
        publicClipsData = { events: j.events || [], clips: j.clips || [] };
        publicClipsError = "";
        updateClipsTabCount();
        return publicClipsData;
      }
      throw new Error("Invalid clip index");
    } catch (_) {
      if (!publicClipsData) {
        publicClipsError = "Clips are taking a while to load — check your signal and tap Retry.";
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    updateClipsTabCount();
    return publicClipsData || { events: [], clips: [] };
  })().finally(() => { publicClipsPromise = null; });
  return publicClipsPromise;
}

function findPublicClipForEntry(e) {
  if (!publicClipsData || !Array.isArray(publicClipsData.clips) || !e || !e.is_jas) return null;
  const evId = APP_DATA && APP_DATA.active_event_id;
  const wantTeam = String(e.team || "").trim().toLowerCase();
  const wantDate = String(e.date || "").trim();
  const wantOrd = Number(e.order || 0);
  return publicClipsData.clips.find(c => {
    if (evId && c.event && c.event !== evId) return false;
    if (wantDate && !(c.day_key || "").includes(wantDate)) return false;
    if (wantOrd && Number(c.order) === wantOrd) return true;
    return wantTeam && String(c.team || "").trim().toLowerCase() === wantTeam;
  }) || null;
}

function getPubEventClips() {
  if (!publicClipsData) return [];
  return publicClipsData.clips.filter(c => c.event === pubActiveEv);
}
function getPubDayClips() {
  return getPubEventClips().filter(c => c.day_key === pubActiveDay);
}
function getPubVisibleClips() {
  const q = pubSearch.trim().toLowerCase();
  return getPubDayClips()
    .filter(c => (pubActiveHall === "all" || (c.hall || "") === pubActiveHall) &&
      (!q || `${c.team} ${c.division} ${c.hall || ""}`.toLowerCase().includes(q)))
    .sort((a, b) => (a.hall || "").localeCompare(b.hall || "") || (a.order || 999) - (b.order || 999));
}

function selectPublicClip(clip, autoPlay = false) {
  if (!clip) return;
  const card = $("clips-player-card");
  const vid = $("clips-video");
  const msg = $("clips-share-msg");
  const wasOpen = Boolean(pubActiveKey) || (card && card.style.display !== "none");
  pubActiveEv = clip.event;
  pubActiveDay = clip.day_key;
  pubActiveKey = clip.key;
  if (msg) msg.style.display = "none";
  if (!card || !vid) return;
  if (!wasOpen) pushNavStep();
  card.style.display = "block";
  const posterOv = $("clips-poster-overlay");
  if (clip.poster_url) {
    vid.poster = pubAssetUrl(clip.poster_url);
    if (posterOv) {
      posterOv.src = pubAssetUrl(clip.poster_url);
      posterOv.style.display = "block";
    }
  } else {
    vid.removeAttribute("poster");
    if (posterOv) {
      posterOv.removeAttribute("src");
      posterOv.style.display = "none";
    }
  }
  vid.src = pubAssetUrl(clip.media_url);
  vid.load();
  if (autoPlay) {
    vid.play().catch(() => {});
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  if ($("clips-player-title")) $("clips-player-title").textContent = `#${clip.order || "?"} ${clip.team}`;
  if ($("clips-player-sub")) {
    $("clips-player-sub").textContent = `${clip.division}${clip.hall ? " • " + clip.hall : ""} • ${clip.day_short}${clip.day_date ? " " + clip.day_date : ""} • ${fmtClipDur(clip.duration_s)} • ${clip.mobile_mb} MB`;
  }
  const dl = $("btn-clip-dl");
  if (dl) {
    dl.href = pubAssetUrl(clip.download_url);
    dl.setAttribute("download", clip.file || "clip_720p.mp4");
  }
  const list = getPubVisibleClips();
  const idx = list.findIndex(c => c.key === clip.key);
  if ($("btn-clip-prev")) $("btn-clip-prev").disabled = idx <= 0;
  if ($("btn-clip-next")) $("btn-clip-next").disabled = idx < 0 || idx >= list.length - 1;
  renderPublicClipRows();
}

function closePublicPlayer() {
  const vid = $("clips-video");
  const card = $("clips-player-card");
  const msg = $("clips-share-msg");
  if (vid) { try { vid.pause(); vid.removeAttribute("src"); vid.removeAttribute("poster"); vid.load(); } catch (_) {} }
  const posterOv = $("clips-poster-overlay");
  if (posterOv) { posterOv.style.display = "none"; posterOv.removeAttribute("src"); }
  if (card) card.style.display = "none";
  if (msg) msg.style.display = "none";
  pubActiveKey = null;
  renderPublicClipRows();
}

function stepPublicClip(delta) {
  const list = getPubVisibleClips();
  const idx = list.findIndex(c => c.key === pubActiveKey);
  const nxt = list[idx + delta];
  if (nxt) selectPublicClip(nxt, true);
}

function renderPublicClipRows() {
  const box = $("clips-rows");
  if (!box) return;
  const list = getPubVisibleClips();
  if (!list.length) {
    box.innerHTML = `<div class="clips-empty">${pubSearch ? "No team matches that search." : "No routine videos posted for this day yet."}</div>`;
    return;
  }
  box.innerHTML = list.map(c => {
    const isAct = c.key === pubActiveKey;
    return `<div class="clips-row${isAct ? " active" : ""}" data-pub-key="${esc(c.key)}">
      <div class="clips-row-left">
        <span class="clips-ord">#${c.order || "?"}</span>
        <div class="clips-row-info">
          <div class="clips-row-title">${esc(c.team)}</div>
          <div class="clips-row-sub">${esc(c.division)}${c.hall ? " • " + esc(c.hall) : ""} • ${fmtClipDur(c.duration_s)} • ${c.mobile_mb} MB</div>
        </div>
      </div>
      <div class="clips-row-actions">
        <span class="clips-play-ind">${isAct ? "● Playing" : "▶"}</span>
        <a class="clips-dl-icon" href="${esc(pubAssetUrl(c.download_url))}" download="${esc(c.file || "clip.mp4")}" onclick="event.stopPropagation()" aria-label="Save 720p clip">⬇</a>
      </div>
    </div>`;
  }).join("");
  box.querySelectorAll(".clips-row").forEach(row => {
    row.addEventListener("click", () => {
      const target = publicClipsData.clips.find(x => x.key === row.dataset.pubKey);
      if (target) selectPublicClip(target, true);
    });
  });
}

function renderPublicClips() {
  const crumbs = $("clips-crumbs");
  const content = $("clips-content");
  if (!crumbs || !content) return;
  if (publicClipsError && (!publicClipsData || !publicClipsData.clips.length)) {
    crumbs.innerHTML = "";
    content.innerHTML = `<div class="clips-empty"><div>${esc(publicClipsError)}</div><button type="button" class="clip-ctl-btn primary" id="btn-clips-retry" style="margin-top:10px;">↻ Retry</button></div>`;
    const rb = $("btn-clips-retry");
    if (rb) {
      rb.addEventListener("click", () => {
        publicClipsError = "";
        content.innerHTML = `<div class="clips-empty">Loading routine videos…</div>`;
        ensurePublicClipsLoaded(true).then(() => renderPublicClips());
      });
    }
    return;
  }
  if (!publicClipsData) {
    crumbs.innerHTML = "";
    content.innerHTML = `<div class="clips-empty">Loading routine videos…</div>`;
    return;
  }
  const events = publicClipsData.events || [];
  if (!events.length) {
    crumbs.innerHTML = "";
    content.innerHTML = `<div class="clips-empty">No routine videos available yet. Check back after performances air!</div>`;
    return;
  }
  const evObj = events.find(e => e.key === pubActiveEv && e.has_clips);
  if (!pubActiveEv || !evObj) {
    crumbs.innerHTML = `<span>2026–2027 Routine Videos</span>`;
    content.innerHTML = events.map(e => `
      <div class="clips-ev-row${e.has_clips ? "" : " empty-ev"}"${e.has_clips ? ` data-pub-ev="${esc(e.key)}"` : ""}>
        <div>
          <div class="clips-ev-name">${esc(e.name)}</div>
          <div class="clips-ev-meta">${esc(e.dates)}${e.location ? " • " + esc(e.location) : ""}</div>
        </div>
        <span class="clips-ev-count">${e.has_clips ? e.clip_count + " clip" + (e.clip_count === 1 ? "" : "s") : "No clips yet"}</span>
      </div>`).join("");
    content.querySelectorAll("[data-pub-ev]").forEach(el => {
      el.addEventListener("click", () => {
        pubActiveEv = el.dataset.pubEv;
        pubActiveDay = null;
        pubActiveHall = "all";
        pubSearch = "";
        pushNavStep();
        renderPublicClips();
      });
    });
    return;
  }

  crumbs.innerHTML = `<button type="button" id="pub-crumb-back">‹ Competitions</button><span>/</span><span>${esc(evObj.name)}</span>`;
  const backBtn = $("pub-crumb-back");
  if (backBtn) {
    backBtn.addEventListener("click", () => {
      pubActiveEv = null;
      pubActiveDay = null;
      pubActiveHall = "all";
      pubSearch = "";
      renderPublicClips();
    });
  }

  const evClips = getPubEventClips();
  const days = [...new Map(evClips.slice().sort((a, b) => a.day_num - b.day_num).map(c => [c.day_key, c])).values()];
  if (!pubActiveDay || !days.find(d => d.day_key === pubActiveDay)) {
    pubActiveDay = days.length ? days[0].day_key : null;
  }
  const halls = [...new Set(getPubDayClips().map(c => c.hall || "").filter(Boolean))].sort();
  if (pubActiveHall !== "all" && !halls.includes(pubActiveHall)) pubActiveHall = "all";

  content.innerHTML = `
    <div class="clips-ev-title">${esc(evObj.name)} <span style="font-size:0.72rem;font-weight:700;color:var(--text-muted);">${esc(evObj.dates)}</span></div>
    <div class="clips-day-tabs" id="pub-day-tabs">
      ${days.map(d => {
        const cnt = evClips.filter(c => c.day_key === d.day_key).length;
        return `<button type="button" class="clips-pill${d.day_key === pubActiveDay ? " active" : ""}" data-pub-day="${esc(d.day_key)}">${esc(d.day_short)}${d.day_date ? " • " + esc(d.day_date) : ""} (${cnt})</button>`;
      }).join("")}
    </div>
    ${halls.length > 1 ? `<div class="clips-day-tabs" id="pub-hall-tabs">
      <button type="button" class="clips-pill${pubActiveHall === "all" ? " active" : ""}" data-pub-hall="all">All Halls</button>
      ${halls.map(h => `<button type="button" class="clips-pill${pubActiveHall === h ? " active" : ""}" data-pub-hall="${esc(h)}">${esc(h)}</button>`).join("")}
    </div>` : ""}
    <input id="pub-search" class="clips-search" type="search" placeholder="Search team or division..." value="${esc(pubSearch)}" autocomplete="off" />
    <div id="clips-rows" class="clips-list"></div>
  `;
  content.querySelectorAll("[data-pub-day]").forEach(btn => {
    btn.addEventListener("click", () => {
      pubActiveDay = btn.dataset.pubDay;
      pubActiveHall = "all";
      renderPublicClips();
    });
  });
  content.querySelectorAll("[data-pub-hall]").forEach(btn => {
    btn.addEventListener("click", () => {
      pubActiveHall = btn.dataset.pubHall;
      renderPublicClips();
    });
  });
  const srch = $("pub-search");
  if (srch) {
    srch.addEventListener("input", e => {
      pubSearch = e.target.value;
      renderPublicClipRows();
    });
  }
  renderPublicClipRows();
}

function handleClipsHash() {
  const h = location.hash || "";
  lastKnownHash = h;
  if (!h.startsWith("#clips")) return;
  const rawKey = h.startsWith("#clips=") ? decodeURIComponent(h.slice("#clips=".length)) : "";
  setViewMode("clips", false);
  ensurePublicClipsLoaded().then(data => {
    if (rawKey) {
      const target = (data.clips || []).find(c => c.key === rawKey);
      if (target) {
        pubActiveEv = target.event;
        pubActiveDay = target.day_key;
        renderPublicClips();
        selectPublicClip(target, false);
        return;
      }
    }
    renderPublicClips();
  });
}

function renderAll() {
  if (currentViewMode === "clips") {
    renderPublicClips();
    return;
  }
  renderLiveStrip();
  syncTierBarVisibility();
  if (currentViewMode === "full") {
    renderFullHallSection();
  } else {
    renderTier1MyTeams();
    renderTier2JasFeed();
    renderRivalsSection();
  }
}

// ── Firebase REST Polling (Zero WebSocket Cap, Multi-Hall Flat Depth-2) ───────────────
async function fetchOcrState() {
  if (!IS_PRO || !APP_DATA) return;
  const hSlug = getActiveHallSlug();
  try {
    const r = await fetch(`${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/${hSlug}_ocr.json`, { cache: "no-store" });
    if (!IS_PRO) return;
    const val = r.ok ? await r.json() : null;
    ocrStateByHall[hSlug] = val;
    ocrState = val;
  } catch (e) { /* keep last */ }
  if (!IS_PRO) return;
  renderProBar();
}

async function fetchClipsState() {
  if (!IS_PRO || !APP_DATA) return;
  try {
    const r = await fetch(`${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/clips.json`, { cache: "no-store" });
    if (r.ok) {
      const val = await r.json();
      if (val && val.items && typeof val.items === "object") clipsByKey = val.items;
    }
  } catch (_) {}
}

async function fetchLivePulse() {
  if (!APP_DATA) return;
  fetchOcrState();
  fetchClipsState();
  const halls = getDayHalls(currentDay);
  try {
    await Promise.all(halls.map(async h => {
      const url = `${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/${h.slug}.json`;
      const resp = await fetch(url, { cache: "no-store" });
      if (!resp.ok) return;
      const val = await resp.json();
      if (val && val.active !== false && (val.active === true || Number(val.order) > 0 || Number(val.driftMin) !== 0)) {
        cloudLiveByHall[h.slug] = val;
      } else {
        delete cloudLiveByHall[h.slug];
      }
    }));
    const curVal = cloudLiveByHall[getActiveHallSlug()] || null;
    if (curVal) {
      cloudLiveState = curVal;
    } else {
      cloudLiveState = null;
    }
    persistLiveByHall();
    renderAll();
  } catch (err) {
    /* offline fallback */
  }
}

let rtdbSources = [];
let rtdbSubKey = "";

function closeRtdbStreams() {
  for (const es of rtdbSources) {
    try { es.close(); } catch (_) {}
  }
  rtdbSources = [];
  rtdbSubKey = "";
}

function applyHallLiveValue(slug, val) {
  if (val && val.active !== false && (val.active === true || Number(val.order) > 0 || Number(val.driftMin) !== 0)) {
    cloudLiveByHall[slug] = val;
  } else {
    delete cloudLiveByHall[slug];
  }
  const curVal = cloudLiveByHall[getActiveHallSlug()] || null;
  if (curVal) {
    cloudLiveState = curVal;
  } else {
    cloudLiveState = null;
  }
  persistLiveByHall();
  renderAll();
}

function connectRtdbStreams() {
  if (!APP_DATA || typeof EventSource === "undefined" || document.hidden) return;
  const evId = APP_DATA.active_event_id;
  const halls = getDayHalls(currentDay);
  const activeSlug = getActiveHallSlug();
  const key = `${evId}|${currentDay}|${halls.map(h => h.slug).join(",")}|${IS_PRO ? activeSlug : "pub"}`;
  if (key === rtdbSubKey && rtdbSources.length > 0) return;
  closeRtdbStreams();
  rtdbSubKey = key;

  for (const h of halls) {
    const slug = h.slug;
    const url = `${RTDB_BASE}/jas2027_live/${evId}/${slug}.json`;
    try {
      const es = new EventSource(url);
      es.addEventListener("put", ev => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.path === "/") applyHallLiveValue(slug, msg.data);
          else if (msg && msg.path && msg.data !== undefined) {
            const k = msg.path.replace(/^\//, "");
            const merged = { ...(cloudLiveByHall[slug] || {}), [k]: msg.data };
            applyHallLiveValue(slug, merged);
          }
        } catch (_) {}
      });
      es.addEventListener("patch", ev => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.data && typeof msg.data === "object") {
            applyHallLiveValue(slug, { ...(cloudLiveByHall[slug] || {}), ...msg.data });
          }
        } catch (_) {}
      });
      rtdbSources.push(es);
    } catch (_) {}
  }

  if (IS_PRO && activeSlug) {
    const ocrUrl = `${RTDB_BASE}/jas2027_live/${evId}/${activeSlug}_ocr.json`;
    try {
      const esOcr = new EventSource(ocrUrl);
      esOcr.addEventListener("put", ev => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg && msg.path === "/") {
            ocrStateByHall[activeSlug] = msg.data;
            ocrState = msg.data;
            renderProBar();
          }
        } catch (_) {}
      });
      rtdbSources.push(esOcr);
    } catch (_) {}
  }
}

function startLivePolling() {
  fetchLivePulse();
  connectRtdbStreams();
  if (pollTimer) clearInterval(pollTimer);
  // Instant updates arrive via Firebase SSE (<0.5s); 45s poll is safety fallback
  pollTimer = setInterval(() => {
    if (!document.hidden) {
      connectRtdbStreams();
      fetchLivePulse();
    }
  }, 45000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && APP_DATA) {
    fetchLivePulse();
    connectRtdbStreams();
  } else {
    closeRtdbStreams();
  }
});
window.addEventListener("online", () => {
  if (APP_DATA) {
    fetchLivePulse();
    connectRtdbStreams();
  }
});

// ── UI Wire-Up ───────────────────────────────────────────────
syncBrandTitleUI();
const brandTitle = $("brand-title");
if (brandTitle) {
  brandTitle.addEventListener("click", () => {
    if (!HAS_PRO_ACCESS) return;
    setProMode(!IS_PRO, { keepUnlocked: true });
  });
  brandTitle.addEventListener("keydown", ev => {
    if (!HAS_PRO_ACCESS) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      setProMode(!IS_PRO, { keepUnlocked: true });
    }
  });
}
$("btn-mode-hub").addEventListener("click", () => setViewMode("hub"));
$("btn-mode-full").addEventListener("click", () => setViewMode("full"));
if ($("btn-mode-clips")) {
  $("btn-mode-clips").addEventListener("click", () => {
    if (currentViewMode === "clips" && pubActiveEv !== null) {
      pubActiveEv = null;
      pubActiveDay = null;
      pubActiveHall = "all";
      pubSearch = "";
      renderPublicClips();
      window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    setViewMode("clips");
  });
}

// Clips player controls
if ($("btn-clip-prev")) $("btn-clip-prev").addEventListener("click", () => stepPublicClip(-1));
if ($("btn-clip-next")) $("btn-clip-next").addEventListener("click", () => stepPublicClip(1));
if ($("btn-clip-close")) $("btn-clip-close").addEventListener("click", closePublicPlayer);
if ($("btn-clip-dl")) $("btn-clip-dl").addEventListener("click", showIosSaveTip);
{
  const cv = $("clips-video");
  const po = $("clips-poster-overlay");
  const hidePo = () => { if (po) po.style.display = "none"; };
  if (cv && po) {
    cv.addEventListener("playing", () => { if (cv.readyState >= 2) hidePo(); });
    cv.addEventListener("timeupdate", () => { if (cv.currentTime > 0) hidePo(); });
    po.addEventListener("error", hidePo);
  }
}
if ($("btn-clip-share")) {
  $("btn-clip-share").addEventListener("click", async () => {
    if (!pubActiveKey || !publicClipsData) return;
    const clip = publicClipsData.clips.find(c => c.key === pubActiveKey);
    const shareUrl = `${getStandardParentUrl()}#clips=${encodeURIComponent(pubActiveKey)}`;
    const title = clip ? `${clip.team} — Jersey All Stars` : "Jersey All Stars Clip";
    const msg = $("clips-share-msg");
    const showMsg = t => { if (msg) { msg.textContent = t; msg.style.display = "block"; } };
    if (navigator.share) {
      try {
        await navigator.share({ title, text: `${title} (720p)`, url: shareUrl });
        showMsg("Shared clip link!");
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      showMsg("Copied share link to clipboard!");
    } catch (_) {
      prompt("Copy share link:", shareUrl);
    }
  });
}

// Delegated click for inline 🎬 Watch buttons on schedule cards & iOS Save tip
document.addEventListener("click", ev => {
  if (ev.target.closest(".clips-dl-icon")) {
    showIosSaveTip();
    return;
  }
  const btn = ev.target.closest("[data-open-clip]");
  if (!btn) return;
  const key = btn.dataset.openClip;
  if (!key) return;
  setViewMode("clips");
  ensurePublicClipsLoaded().then(data => {
    const target = (data.clips || []).find(c => c.key === key);
    if (target) {
      pubActiveEv = target.event;
      pubActiveDay = target.day_key;
      renderPublicClips();
      selectPublicClip(target, true);
    }
  });
});

window.addEventListener("hashchange", handleClipsHash);

$("btn-teams-toggle").addEventListener("click", () => {
  const el = $("picker-card");
  const nextOpen = el.style.display === "none";
  el.style.display = nextOpen ? "block" : "none";
  if (nextOpen) pushNavStep();
});
$("btn-picker-done").addEventListener("click", () => {
  $("picker-card").style.display = "none";
});
$("btn-select-all").addEventListener("click", () => {
  starredTeams = APP_DATA.season.jas_roster.map(r => r.team);
  lsSet(LS_STARRED, JSON.stringify(starredTeams));
  syncTeamsButtonLabel();
  renderTeamChips();
  renderAll();
});
$("btn-clear-teams").addEventListener("click", () => {
  starredTeams = [];
  lsSet(LS_STARRED, JSON.stringify(starredTeams));
  syncTeamsButtonLabel();
  renderTeamChips();
  renderAll();
});

document.querySelectorAll(".tier-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    currentTier = Number(btn.dataset.tier);
    lsSet(LS_TIER, String(currentTier));
    syncTierButtons();
    renderAll();
  });
});

document.querySelectorAll("[data-qfilter]").forEach(btn => {
  btn.addEventListener("click", () => {
    currentQuickFilter = btn.dataset.qfilter;
    document.querySelectorAll("[data-qfilter]").forEach(b =>
      b.classList.toggle("active", b.dataset.qfilter === currentQuickFilter)
    );
    renderFullHallSection();
  });
});

$("hall-search").addEventListener("input", () => renderFullHallSection());
$("btn-clear-search").addEventListener("click", () => {
  $("hall-search").value = "";
  $("hall-search").focus();
  renderFullHallSection();
});

$("btn-jump-live").addEventListener("click", () => {
  const live = getActiveLive();
  const liveOrder = getEffectiveStageState(currentDay, live).order;
  if (!liveOrder) return;
  if (currentQuickFilter !== "all" || $("hall-search").value) {
    currentQuickFilter = "all";
    $("hall-search").value = "";
    document.querySelectorAll("[data-qfilter]").forEach(b =>
      b.classList.toggle("active", b.dataset.qfilter === "all")
    );
    renderFullHallSection();
  }
  const row = document.getElementById(`routine-row-${getActiveHallSlug()}-${liveOrder}`);
  if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
});

$("btn-season").addEventListener("click", () => { $("season-modal").style.display = "flex"; pushNavStep(); });
$("btn-close-season").addEventListener("click", () => { $("season-modal").style.display = "none"; });
$("season-modal").addEventListener("click", e => { if (e.target === $("season-modal")) $("season-modal").style.display = "none"; });

$("btn-share-update").addEventListener("click", () => { $("update-modal").style.display = "flex"; pushNavStep(); });
$("btn-close-update").addEventListener("click", () => { $("update-modal").style.display = "none"; });
$("update-modal").addEventListener("click", e => { if (e.target === $("update-modal")) $("update-modal").style.display = "none"; });

// ── Smart Back Navigation & Exit Confirmation Guard ─────────────────────────
let allowBrowserExit = false;
let lastNavPushAt = 0;
let lastKnownHash = location.hash || "";
let exitFallbackTimer = null;

function getNavDepth() {
  return (history.state && history.state.jasApp && typeof history.state.depth === "number")
    ? history.state.depth
    : 0;
}

function canPushNavState() {
  return !navigator.userActivation || navigator.userActivation.hasBeenActive;
}

function isExitModalOpen() {
  const modal = $("exit-modal");
  return Boolean(modal && modal.style.display !== "none");
}

function armNavGuard() {
  if (allowBrowserExit || isExitModalOpen() || !canPushNavState()) return;
  if (getNavDepth() === 0) {
    history.pushState({ jasApp: 1, role: "guard", depth: 1 }, "", location.href);
    lastNavPushAt = Date.now();
  }
}

function pushNavStep(maxDepth = 4) {
  if (allowBrowserExit || isExitModalOpen() || !canPushNavState()) return;
  if (Date.now() - lastNavPushAt < 250 && getNavDepth() >= 1) return;
  if (getNavDepth() < maxDepth) {
    history.pushState({ jasApp: 1, role: "guard", depth: getNavDepth() + 1 }, "", location.href);
    lastNavPushAt = Date.now();
  }
}

function openExitModal() {
  if (exitFallbackTimer) { clearTimeout(exitFallbackTimer); exitFallbackTimer = null; }
  const hint = $("exit-modal-hint");
  if (hint) { hint.textContent = ""; hint.style.display = "none"; }
  const modal = $("exit-modal");
  if (modal) modal.style.display = "flex";
  const stayBtn = $("btn-exit-stay");
  if (stayBtn) stayBtn.focus();
}

function closeExitModalStay() {
  if (exitFallbackTimer) { clearTimeout(exitFallbackTimer); exitFallbackTimer = null; }
  allowBrowserExit = false;
  const modal = $("exit-modal");
  const hint = $("exit-modal-hint");
  if (modal) modal.style.display = "none";
  if (hint) { hint.textContent = ""; hint.style.display = "none"; }
  if (getNavDepth() === 0) {
    history.pushState({ jasApp: 1, role: "guard", depth: 1 }, "", location.href);
    lastNavPushAt = Date.now();
  }
}

function confirmBrowserExit() {
  allowBrowserExit = true;
  const modal = $("exit-modal");
  if (modal) modal.style.display = "none";
  if (exitFallbackTimer) { clearTimeout(exitFallbackTimer); exitFallbackTimer = null; }
  const stepsBack = getNavDepth() + 1;
  history.go(-stepsBack);
  exitFallbackTimer = setTimeout(() => {
    try { window.close(); } catch (_) {}
    exitFallbackTimer = setTimeout(() => {
      exitFallbackTimer = null;
      allowBrowserExit = false;
      if (getNavDepth() === 0 && canPushNavState()) {
        history.pushState({ jasApp: 1, role: "guard", depth: 1 }, "", location.href);
        lastNavPushAt = Date.now();
      }
      const m = $("exit-modal");
      const h = $("exit-modal-hint");
      if (h) {
        h.textContent = "No previous page in this tab — close this tab or switch apps to exit.";
        h.style.display = "block";
      }
      if (m) m.style.display = "flex";
      const stayBtn = $("btn-exit-stay");
      if (stayBtn) stayBtn.focus();
    }, 150);
  }, 350);
}

function initBackNavigationGuard() {
  if (!history.state || !history.state.jasApp) {
    history.replaceState({ jasApp: 1, role: "base", depth: 0 }, "", location.href);
  }
  ["pointerup", "click", "keydown", "touchend"].forEach(evt => {
    window.addEventListener(evt, armNavGuard, { capture: true, passive: true });
  });

  window.addEventListener("popstate", () => {
    if (allowBrowserExit) return;
    const curHash = location.hash || "";
    if (curHash !== lastKnownHash) {
      lastKnownHash = curHash;
      return;
    }
    if (isExitModalOpen()) {
      confirmBrowserExit();
      return;
    }

    let handled = false;
    const seasonModal = $("season-modal");
    const updateModal = $("update-modal");
    const pickerCard = $("picker-card");
    const playerCard = $("clips-player-card");

    if (seasonModal && seasonModal.style.display !== "none") {
      seasonModal.style.display = "none";
      handled = true;
    } else if (updateModal && updateModal.style.display !== "none") {
      updateModal.style.display = "none";
      handled = true;
    } else if (pickerCard && pickerCard.style.display !== "none") {
      pickerCard.style.display = "none";
      handled = true;
    } else if (currentViewMode === "clips" && (pubActiveKey || (playerCard && playerCard.style.display !== "none"))) {
      closePublicPlayer();
      handled = true;
    } else if (currentViewMode === "clips" && pubActiveEv !== null) {
      pubActiveEv = null;
      pubActiveDay = null;
      pubActiveHall = "all";
      pubSearch = "";
      renderPublicClips();
      window.scrollTo({ top: 0, behavior: "instant" });
      handled = true;
    } else if (currentViewMode !== "hub") {
      setViewMode("hub", true, { skipHistory: true });
      handled = true;
    } else if (window.scrollY > 180) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      handled = true;
    }

    if (handled) {
      if (getNavDepth() === 0) {
        history.pushState({ jasApp: 1, role: "guard", depth: 1 }, "", location.href);
        lastNavPushAt = Date.now();
      }
      return;
    }

    openExitModal();
  });

  window.addEventListener("pageshow", e => {
    if (e.persisted) {
      allowBrowserExit = false;
      if (exitFallbackTimer) { clearTimeout(exitFallbackTimer); exitFallbackTimer = null; }
      const modal = $("exit-modal");
      const hint = $("exit-modal-hint");
      if (modal) modal.style.display = "none";
      if (hint) { hint.textContent = ""; hint.style.display = "none"; }
    }
  });

  const stayBtn = $("btn-exit-stay");
  const leaveBtn = $("btn-exit-leave");
  const exitModal = $("exit-modal");
  if (stayBtn) stayBtn.addEventListener("click", closeExitModalStay);
  if (leaveBtn) leaveBtn.addEventListener("click", confirmBrowserExit);
  if (exitModal) {
    exitModal.addEventListener("click", e => {
      if (e.target === exitModal) closeExitModalStay();
    });
  }

  window.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    if (isExitModalOpen()) {
      closeExitModalStay();
    } else if ($("season-modal") && $("season-modal").style.display !== "none") {
      $("season-modal").style.display = "none";
    } else if ($("update-modal") && $("update-modal").style.display !== "none") {
      $("update-modal").style.display = "none";
    }
  });
}

initBackNavigationGuard();

setInterval(() => {
  if (APP_DATA) renderAll();
}, 30000);

loadData();
