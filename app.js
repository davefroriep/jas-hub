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

// Local Storage Keys
const LS_STARRED = "jas2027_starred_teams";
const LS_TIER = "jas2027_focus_tier";
const LS_VIEW_MODE = "jas2027_view_mode";
const LS_SETUP_DONE = "jas2027_setup_seen";
const LS_LAST_LIVE = "jas2027_last_live_cache";
const LS_PRO = "jas2027_pro_mode";
const LS_PRO_UNLOCKED = "jas2027_pro_unlocked";

const TIER_DESCRIPTIONS = {
  1: "1 • My Kid's Team(s) Only",
  2: "2 • My Teams + All 9 JAS Teams",
  3: "3 • My Teams + JAS + My Division Rivals",
  4: "4 • My Teams + JAS + All JAS Divisions' Rivals"
};

function getTodayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

let APP_DATA = null;
let EVENT = null;
let ENTRIES = [];
let DAY1_DATE = "2027-01-23";
let DAY2_DATE = "2027-01-24";
let currentDay = DAY1_DATE;
let currentViewMode = localStorage.getItem(LS_VIEW_MODE) === "full" ? "full" : "hub";
let currentTier = Number(localStorage.getItem(LS_TIER) || 3);
let currentQuickFilter = "all"; // 'all' | 'jas' | 'rivals'
let starredTeams = JSON.parse(localStorage.getItem(LS_STARRED) || "[]");

// Live State per hall (flat depth-2 RTDB keys compatible with database.rules.json)
let activeHall = "";
let cloudLiveState = JSON.parse(localStorage.getItem(LS_LAST_LIVE) || "null");
let cloudLiveByHall = {}; // { hallSlug: { active, order, date, driftMin, updatedAt } }
let ocrStateByHall = {};  // { hallSlug: payload }
let clipsByKey = {};      // { `${date}_${hallSlug}_${order}`: clipMeta }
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
      const curEntry = ENTRIES.find(x => x.date === targetEntry.date && x.order === live.order);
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

async function loadData() {
  const resp = await fetch("./data/app_data.json", { cache: "no-cache" });
  APP_DATA = await resp.json();
  const evId = APP_DATA.active_event_id;
  EVENT = APP_DATA.events[evId];
  ENTRIES = EVENT.entries || [];
  DAY1_DATE = EVENT.start_date || "2027-01-23";
  DAY2_DATE = EVENT.end_date || "2027-01-24";
  currentDay = getTodayIso() === DAY2_DATE ? DAY2_DATE : DAY1_DATE;

  const satCount = ENTRIES.filter(e => e.date === DAY1_DATE).length;
  const sunCount = ENTRIES.filter(e => e.date === DAY2_DATE).length;
  if ($("sat-tab-cnt")) $("sat-tab-cnt").textContent = `(${satCount})`;
  if ($("sun-tab-cnt")) $("sun-tab-cnt").textContent = `(${sunCount})`;
  if ($("ev-name")) $("ev-name").textContent = EVENT.event_name;
  if ($("ev-venue") && EVENT.venue) {
    $("ev-venue").textContent = EVENT.dates_display ? `${EVENT.venue} • ${EVENT.dates_display}` : EVENT.venue;
  }
  if ($("doc-version") && EVENT.version) {
    $("doc-version").textContent = `📄 ${EVENT.version}`;
  }

  // Show team picker automatically on very first visit so parents see customization
  if (!localStorage.getItem(LS_SETUP_DONE)) {
    $("picker-card").style.display = "block";
    localStorage.setItem(LS_SETUP_DONE, "1");
  }

  renderTeamChips();
  renderSeasonModal();
  syncViewModeUI();
  syncTierButtons();
  syncDayTabsUI();
  renderAll();
  startLivePolling();
}

function setViewMode(mode, scrollTop = true) {
  currentViewMode = mode === "full" ? "full" : "hub";
  localStorage.setItem(LS_VIEW_MODE, currentViewMode);
  syncViewModeUI();
  renderAll();
  if (scrollTop) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

function syncViewModeUI() {
  const isFull = currentViewMode === "full";
  $("btn-mode-hub").classList.toggle("active", !isFull);
  $("btn-mode-full").classList.toggle("active", isFull);
  $("view-my-hub").style.display = isFull ? "none" : "block";
  $("view-full-sched").style.display = isFull ? "block" : "none";
}

function syncDayTabsUI() {
  document.querySelectorAll(".day-tab").forEach(b => {
    b.classList.toggle("active", b.dataset.date === currentDay);
  });
}

function renderTeamChips() {
  const roster = APP_DATA.season.jas_roster;
  $("team-chips").innerHTML = roster.map(r => {
    const sel = starredTeams.includes(r.team) ? "selected" : "";
    return `<button type="button" class="team-chip ${sel}" data-team="${r.team}">${r.team}</button>`;
  }).join("");

  document.querySelectorAll(".team-chip").forEach(btn => {
    btn.addEventListener("click", () => {
      const t = btn.dataset.team;
      if (starredTeams.includes(t)) {
        starredTeams = starredTeams.filter(x => x !== t);
      } else {
        starredTeams.push(t);
      }
      localStorage.setItem(LS_STARRED, JSON.stringify(starredTeams));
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
    badge.textContent = getHallLabel().toUpperCase();
    badge.classList.add("live");
    if (stage.isBeforeStart && stage.nextEntry) {
      if (live) strip.classList.add("is-live");
      const first = stage.nextEntry;
      const est = d !== 0 ? getAdjustedTime(first.compete, { driftMin: d }) : null;
      mainEl.textContent = `${getHallLabel(first)} Opens Soon — #1 ${first.team || first.program}`;
      $("live-stage-sub").textContent = `First routine at ${est ? `Est ${est} (Sched ${first.compete})` : first.compete} • ${first.division}`;
    } else if (stage.isAfterEnd) {
      mainEl.textContent = `${getHallLabel()} Scheduled Routines Complete`;
      $("live-stage-sub").textContent = `All ${ENTRIES.filter(e => e.date === currentDay).length} routines for this day have finished.`;
    } else if (live) {
      strip.classList.add("is-live");
      mainEl.textContent = d > 0 ? `${getHallLabel()} Running +${d}m Behind Schedule`
        : d < 0 ? `${getHallLabel()} Running ${Math.abs(d)}m Ahead of Schedule`
        : `${getHallLabel()} Confirmed On Schedule (±0m)`;
      $("live-stage-sub").textContent = d !== 0
        ? "All upcoming warm-up, full floor & mat times adjusted automatically."
        : "All teams running on printed FINAL schedule times.";
    } else if (!ENTRIES.length) {
      mainEl.textContent = `Staged for ${EVENT.event_name}`;
      $("live-stage-sub").textContent = "Block Schedule loaded in ⓘ Info • Performance Order PDF drops ~Jan 2–18.";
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
  const shown = browsing ? ENTRIES.find(e => e.date === currentDay && e.order === browseOrder) : stage.entry;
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
      localStorage.setItem(LS_LAST_LIVE, JSON.stringify(val));
    } else {
      delete cloudLiveByHall[hSlug];
      cloudLiveState = null;
      localStorage.removeItem(LS_LAST_LIVE);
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

function syncProGearUI() {
  const gear = $("btn-pro-gear");
  if (!gear) return;
  gear.title = IS_PRO ? "Exit Pro Controls" : "Open Pro Controls";
  gear.setAttribute("href", IS_PRO ? "./?pro=0" : "./?pro=1");
  gear.style.opacity = IS_PRO ? "0.8" : "0.35";
  gear.style.color = IS_PRO ? "#5eead4" : "inherit";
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
    try {
      localStorage.setItem(LS_PRO, "1");
      localStorage.setItem(LS_PRO_UNLOCKED, "1");
    } catch (_) {}
    proMsgText = "";
    proMsgErr = false;
    history.replaceState(null, "", "./?pro=1");
    renderLiveStrip();
    fetchOcrState();
    if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
  } else {
    if (!keepUnlocked) {
      HAS_PRO_ACCESS = false;
      try { localStorage.removeItem(LS_PRO_UNLOCKED); } catch (_) {}
    }
    try { localStorage.removeItem(LS_PRO); } catch (_) {}
    ocrState = null;
    proMsgText = "";
    proMsgErr = false;
    history.replaceState(null, "", getStandardParentUrl());
    renderLiveStrip();
  }
}

function renderProBar() {
  syncProGearUI();
  syncBrandTitleUI();
  const bar = $("pro-bar");
  if (!bar) return;
  if (!IS_PRO) { bar.style.display = "none"; return; }
  bar.style.display = "block";
  const live = getActiveLive();
  const stage = getEffectiveStageState(currentDay, live);
  const browsing = browseOrder !== null;
  const hSlug = getActiveHallSlug();
  const shown = browsing
    ? getHallEntries(currentDay, hSlug).find(e => e.order === browseOrder)
    : stage.entry;
  const name = shown ? (shown.team || shown.program) : "";
  let html = `<div class="pro-head">
    <span>⚡ PRO CONTROLS • ${getActiveHallLabel()}</span>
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
      ? ENTRIES.find(e => e.date === currentDay && e.order === browseOrder)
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

function renderTier1MyTeams() {
  const live = getActiveLive();
  const myEntries = ENTRIES.filter(e => e.date === currentDay && e.is_jas && starredTeams.includes(e.team))
    .sort((a, b) => a.order - b.order);

  $("my-teams-count").textContent = `${myEntries.length} competing ${currentDay === DAY1_DATE ? "Saturday" : "Sunday"}`;

  if (!starredTeams.length) {
    $("my-teams-container").innerHTML = `
      <div class="my-team-card">
        <div class="mtc-div">Tap <strong>⚙️ My Teams</strong> above to pick your athlete's team(s) — saved privately on your phone for Stage Pulse, Warm-Up times, and division rivals.</div>
      </div>`;
    return;
  }

  if (!ENTRIES.length) {
    $("my-teams-container").innerHTML = `
      <div class="my-team-card">
        <div class="mtc-div">Schedule not yet released for <strong>${EVENT.event_name}</strong>. Tap <strong>ⓘ Info</strong> above for the tentative Block Schedule (Ballroom &amp; Arena) while awaiting the Performance Order PDF.</div>
      </div>`;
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
    const hallTag = multiHall && e.hall ? `<span class="hall-badge">${e.hall}</span>` : "";
    const brkNote = (liveOrder && hasBreakBetween(currentDay, eHallSlug, liveOrder, e.order)) ? ` • ⏸ break before` : "";
    const clip = IS_PRO ? getClipForEntry(e) : null;
    const clipBtn = clip ? `<a class="clip-link-pill" href="${clip.mobile_url || clip.watch_url}" target="_blank" rel="noopener">🎬 Watch</a>` : "";

    let badgeTxt = `#${e.order} in ${getHallLabel(e)}`;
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
      const d = live ? Number(live.driftMin || 0) : 0;
      const targetMin = parseMinutes(e.compete);
      if (targetMin !== null && (targetMin + d) >= nowMins) {
        const clockTeams = countClockTeamsUntil(currentDay, nowMins - d, e.order);
        if (clockTeams <= 5) badgeCls += " urgent";
        countdownChipHtml = `<span class="cd-chip ${clockTeams <= 5 ? "urgent" : "active"}">⏳ ~${clockTeams} team${clockTeams === 1 ? "" : "s"} (${formatDuration(remMin)})</span>`;
      } else if (targetMin !== null) {
        badgeTxt = "Completed ✓";
        cardCls += " done";
        countdownChipHtml = `<span class="cd-chip done">✓ Completed</span>`;
      }
    } else {
      const prior = countTeamsBefore(currentDay, e.order);
      countdownChipHtml = `<span class="cd-chip">⏳ ${prior === 0 ? "1st on mat" : prior + " teams prior"}</span>`;
    }

    const dismissalTxt = e.coach_checkin_notes ? ` • ${e.coach_checkin_notes}` : "";

    return `
      <div class="${cardCls}">
        <div class="mtc-top">
          <div>
            <div class="mtc-name">⭐ ${e.team}${hallTag} ${clipBtn}</div>
            <div class="mtc-div">${e.division} • #${e.division_seq} of ${e.division_total} in Div • Panel ${e.panel} • Hall #${e.order}${brkNote}</div>
          </div>
          <span class="${badgeCls}">${badgeTxt}</span>
        </div>
        <div class="mtc-timeline">
          <div class="tl-box">
            <div class="tl-lbl">Arrival</div>
            <div class="tl-val" style="color:#fde68a;">${e.coach_meet_time && !e.coach_meet_time.startsWith("TBD") ? e.coach_meet_time : "TBD"}</div>
          </div>
          <div class="tl-box">
            <div class="tl-lbl">Warm-Up In</div>
            <div class="tl-val">${e.warmup_checkin}</div>
            ${estWu ? `<div class="tl-est">~${estWu}</div>` : ""}
          </div>
          <div class="tl-box">
            <div class="tl-lbl">Full Floor</div>
            <div class="tl-val">${e.full_floor}</div>
            ${estFf ? `<div class="tl-est">~${estFf}</div>` : ""}
          </div>
          <div class="tl-box highlight">
            <div class="tl-lbl">ON MAT</div>
            <div class="tl-val">${e.compete}</div>
            ${estComp ? `<div class="tl-est">Est ~${estComp}</div>` : ""}
          </div>
        </div>
        <div class="mtc-footer">
          <div class="mtc-footer-left">
            <span><strong>${e.tp}</strong> Athletes</span>
            ${countdownChipHtml}
          </div>
          <span>Awards: <strong>${e.awards_time || "TBD"}</strong>${dismissalTxt}</span>
        </div>
      </div>
    `;
  }).join("");
}

function renderTier2JasFeed() {
  const sec = $("sec-tier2");
  if (currentTier < 2) {
    sec.style.display = "none";
    return;
  }
  sec.style.display = "block";
  const live = getActiveLive();
  const liveOrder = getEffectiveStageState(currentDay, live).order;

  const jasRows = ENTRIES.filter(e =>
    e.date === currentDay && (e.is_jas || (e.is_break && e.program.toUpperCase().includes("LUNCH")))
  ).sort((a, b) => a.order - b.order);

  $("jas-feed-container").innerHTML = jasRows.map(e => {
    if (e.is_break) {
      return `<div class="feed-row break-row">⏸️ #${e.order} — ${e.program} (${e.compete})</div>`;
    }
    const isStarred = starredTeams.includes(e.team);
    const isPast = liveOrder && e.order < liveOrder;
    const isNow = liveOrder && e.order === liveOrder;
    const est = getAdjustedTime(e.compete, live);

    let cls = "feed-row " + (isStarred ? "starred-row" : "jas-row");
    if (isPast) cls += " past-row";
    if (isNow) cls += " live-now-row";

    let away = "";
    if (liveOrder && e.order > liveOrder) {
      const tAway = countTeamsUntil(currentDay, liveOrder, e.order);
      const rem = getRemainingMinutesToEntry(e, live);
      away = ` • ⏳ ${tAway === 1 ? "On Deck" : tAway + " teams"}${rem !== null ? " (~" + formatDuration(rem) + ")" : ""}`;
    }

    return `
      <div class="${cls}">
        <div class="fr-time">
          <div class="fr-sched">${e.compete}</div>
          ${est ? `<div class="fr-est">~${est}</div>` : ""}
          <div class="fr-order">#${e.order} • Pnl ${e.panel}</div>
        </div>
        <div class="fr-body">
          <div class="fr-title">${isStarred ? "⭐ " : ""}${e.team}</div>
          <div class="fr-sub">${e.division} (#${e.division_seq} of ${e.division_total}) • Arr ${e.coach_meet_time || "TBD"} • WU ${e.warmup_checkin}${away}</div>
        </div>
      </div>
    `;
  }).join("");
}

function renderRivalsSection() {
  const sec = $("sec-rivals");
  if (currentTier < 3) {
    sec.style.display = "none";
    return;
  }
  sec.style.display = "block";
  const live = getActiveLive();
  const liveOrder = getEffectiveStageState(currentDay, live).order;

  const targetJasEntries = ENTRIES.filter(e =>
    e.date === currentDay &&
    e.is_jas &&
    (currentTier === 4 || starredTeams.includes(e.team))
  ).sort((a, b) => a.order - b.order);

  $("rivals-hdr-title").textContent = currentTier === 3 ? "🏆 My Division Rivals" : "🏆 All JAS Divisions & Rivals";
  $("rivals-hdr-sub").textContent = `${targetJasEntries.length} division${targetJasEntries.length === 1 ? "" : "s"}`;

  $("rivals-container").innerHTML = targetJasEntries.map(jas => {
    const divTeams = ENTRIES.filter(e => e.date === currentDay && e.division === jas.division)
      .sort((a, b) => a.order - b.order);

    const rowsHtml = divTeams.map(t => {
      const isUs = t.is_jas;
      const isPast = liveOrder && t.order < liveOrder;
      const isNow = liveOrder && t.order === liveOrder;
      const est = getAdjustedTime(t.compete, live);

      let cls = "feed-row " + (isUs ? "starred-row" : "rival-row");
      if (isPast) cls += " past-row";
      if (isNow) cls += " live-now-row";

      return `
        <div class="${cls}" style="border-radius:0; border-left-width:4px; border-right:none; border-top:none;">
          <div class="fr-time">
            <div class="fr-sched">${t.compete}</div>
            ${est ? `<div class="fr-est">~${est}</div>` : ""}
            <div class="fr-order">#${t.order}</div>
          </div>
          <div class="fr-body">
            <div class="fr-title">${isUs ? "⭐ " : ""}${t.program}${t.team ? " — " + t.team : ""}</div>
            <div class="fr-sub">Div #${t.division_seq}/${t.division_total} • ${t.location} • ${t.tp || "—"} athletes</div>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="div-card">
        <div class="div-card-hdr">
          <div class="div-card-title">${jas.team} — ${jas.division}</div>
          <div class="div-card-meta">${divTeams.length} Team${divTeams.length === 1 ? " (Unopposed)" : "s"} • Panel ${jas.panel}</div>
        </div>
        <div>${rowsHtml}</div>
      </div>
    `;
  }).join("");
}

function renderFullHallSection() {
  if (currentViewMode !== "full") return;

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
      (e.location && e.location.toLowerCase().includes(q)) ||
      (e.compete && e.compete.toLowerCase().includes(q)) ||
      (e.panel && ("panel " + e.panel.toLowerCase()).includes(q))
    );
  }

  $("full-hall-count").textContent = rows.length === dayEntries.length
    ? `${rows.length} entries`
    : `${rows.length} of ${dayEntries.length}`;

  if (!ENTRIES.length) {
    $("full-hall-container").innerHTML = `
      <div class="my-team-card" style="text-align:center; padding:18px;">
        <div class="mtc-div">Performance Order not yet released for <strong>${EVENT.event_name}</strong> (${EVENT.dates_display || "Jan 23–24, 2027"}). Tap <strong>ⓘ Info</strong> above for the tentative Block Schedule.</div>
      </div>`;
    return;
  }

  if (!rows.length) {
    $("full-hall-container").innerHTML = `
      <div class="my-team-card" style="text-align:center; padding:18px;">
        <div class="mtc-div">No routines match "<strong>${rawSearch.replace(/[<>&"]/g, "")}</strong>" on ${currentDay === DAY1_DATE ? "Saturday" : "Sunday"}.</div>
      </div>`;
    return;
  }

  $("full-hall-container").innerHTML = rows.map(e => {
    const eHallSlug = hallSlug(e.hall);
    if (e.is_break) {
      return `<div id="routine-row-${eHallSlug}-${e.order}" class="feed-row break-row">⏸️ #${e.order} — ${e.program} (${e.compete})</div>`;
    }
    const isUs = e.is_jas;
    const rivalOf = !isUs ? jasDivMap.get(e.division) : null;
    const eLive = getLiveForHall(eHallSlug, currentDay);
    const eStageOrd = getEffectiveStageState(currentDay, eLive, eHallSlug).order;
    const isPast = eStageOrd && e.order < eStageOrd;
    const isNow = eStageOrd && e.order === eStageOrd;
    const est = getAdjustedTime(e.compete, eLive);
    const multiHall = getDayHalls(currentDay).length > 1;
    const hallTag = multiHall && e.hall ? `<span class="hall-badge">${e.hall}</span>` : "";

    let cls = "feed-row";
    if (isUs) cls += starredTeams.includes(e.team) ? " starred-row" : " jas-row";
    else if (rivalOf) cls += " rival-row";
    if (isPast) cls += " past-row";
    if (isNow) cls += " live-now-row";

    let badge = "";
    if (isNow) badge += `<span class="tag-badge" style="background:rgba(34,197,94,0.22); color:#86efac; margin-right:4px;">🔥 ON MAT</span>`;
    if (isUs) badge += `<span class="tag-badge tag-jas">★ JAS TOMS RIVER</span>`;
    else if (rivalOf) badge += `<span class="tag-badge tag-rival">🏆 ${rivalOf} Rival</span>`;

    const wuNote = e.warmup_checkin ? ` • WU ${e.warmup_checkin}` : "";

    return `
      <div id="routine-row-${eHallSlug}-${e.order}" class="${cls}">
        <div class="fr-time">
          <div class="fr-sched">${e.compete}</div>
          ${est ? `<div class="fr-est">~${est}</div>` : ""}
          <div class="fr-order">#${e.order} • Pnl ${e.panel || "—"}</div>
        </div>
        <div class="fr-body">
          <div class="fr-title">${e.program}${e.team ? " — " + e.team : ""}${hallTag}</div>
          <div class="fr-sub">${e.division}${wuNote} • ${e.location}</div>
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
    const scopeBadge = `<span style="color:#5eead4; font-weight:700;">${c.teams_attending}</span>`;
    const linkHtml = c.official_url
      ? `<a href="${c.official_url}" target="_blank" rel="noopener" class="link-btn" style="margin-left:6px;">Producer Page ↗</a>`
      : "";

    return `
      <div class="season-item">
        <div style="font-size:0.86rem; font-weight:800; color:#fff;">
          ${c.seq}. ${c.name} — <span style="color:var(--teal);">${c.dates_display}</span>${activeBadge}
        </div>
        <div style="font-size:0.74rem; color:var(--text-muted); margin-top:2px;">
          📍 ${c.venue_detail || c.location} • ${scopeBadge}
        </div>
        <div style="font-size:0.7rem; color:var(--text-dim); margin-top:3px;">
          📡 <strong>Schedule Radar:</strong> ${c.schedule_radar || "TBD"} ${linkHtml}
        </div>
      </div>
    `;
  }).join("");
}

function renderAll() {
  renderLiveStrip();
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
      localStorage.setItem(LS_LAST_LIVE, JSON.stringify(curVal));
    } else {
      cloudLiveState = null;
      localStorage.removeItem(LS_LAST_LIVE);
    }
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
    localStorage.setItem(LS_LAST_LIVE, JSON.stringify(curVal));
  } else {
    cloudLiveState = null;
    localStorage.removeItem(LS_LAST_LIVE);
  }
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
syncProGearUI();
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
const proGear = $("btn-pro-gear");
if (proGear) {
  proGear.addEventListener("click", ev => {
    ev.preventDefault();
    if (!IS_PRO && !HAS_PRO_ACCESS) {
      if (!confirm("Enable Pro / Coach Controls on this device?")) return;
    }
    setProMode(!IS_PRO, { keepUnlocked: true, scrollTop: !IS_PRO });
  });
}
$("btn-mode-hub").addEventListener("click", () => setViewMode("hub"));
$("btn-mode-full").addEventListener("click", () => setViewMode("full"));

$("btn-teams-toggle").addEventListener("click", () => {
  const el = $("picker-card");
  el.style.display = el.style.display === "none" ? "block" : "none";
});
$("btn-picker-done").addEventListener("click", () => {
  $("picker-card").style.display = "none";
});
$("btn-select-all").addEventListener("click", () => {
  starredTeams = APP_DATA.season.jas_roster.map(r => r.team);
  localStorage.setItem(LS_STARRED, JSON.stringify(starredTeams));
  renderTeamChips();
  renderAll();
});
$("btn-clear-teams").addEventListener("click", () => {
  starredTeams = [];
  localStorage.setItem(LS_STARRED, JSON.stringify(starredTeams));
  renderTeamChips();
  renderAll();
});

document.querySelectorAll(".day-tab").forEach(btn => {
  btn.addEventListener("click", () => {
    currentDay = btn.dataset.date;
    browseOrder = null;
    syncDayTabsUI();
    renderAll();
  });
});

document.querySelectorAll(".tier-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    currentTier = Number(btn.dataset.tier);
    localStorage.setItem(LS_TIER, String(currentTier));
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

$("btn-season").addEventListener("click", () => { $("season-modal").style.display = "flex"; });
$("btn-close-season").addEventListener("click", () => { $("season-modal").style.display = "none"; });
$("season-modal").addEventListener("click", e => { if (e.target === $("season-modal")) $("season-modal").style.display = "none"; });

$("btn-share-update").addEventListener("click", () => { $("update-modal").style.display = "flex"; });
$("btn-close-update").addEventListener("click", () => { $("update-modal").style.display = "none"; });
$("update-modal").addEventListener("click", e => { if (e.target === $("update-modal")) $("update-modal").style.display = "none"; });

setInterval(() => {
  if (APP_DATA) renderAll();
}, 30000);

loadData();
