const RTDB_BASE = "https://jersey-all-stars-default-rtdb.firebaseio.com";

function getTodayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

let APP_DATA = null;
let EVENT = null;
let ENTRIES = [];
let selectedDay = getTodayIso() === "2026-12-13" ? "2026-12-13" : "2026-12-12";
let liveState = null;
let centerPending = true; // auto-scroll picker to the estimated on-mat routine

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

function getAdjustedTime(schedStr, driftMin) {
  if (!driftMin) return null;
  const base = parseMinutes(schedStr);
  if (base === null) return null;
  return formatMinutes(base + driftMin);
}

function isLiveActiveForDay(val, dayStr) {
  if (!val || val.date !== dayStr || val.active === false) return false;
  return val.active === true || Number(val.order) > 0 || Number(val.driftMin) !== 0;
}

function countTeamsUntil(dateStr, liveOrder, targetOrder) {
  return ENTRIES.filter(x => x.date === dateStr && !x.is_break && x.order > liveOrder && x.order <= targetOrder).length;
}

// Best guess of who is on the mat right now: wall clock minus hall drift, never behind the pinned routine
function getEstOrder() {
  if (getTodayIso() !== selectedDay) return null;
  const active = isLiveActiveForDay(liveState, selectedDay);
  const d = active ? Number(liveState.driftMin || 0) : 0;
  const pinned = active ? Number(liveState.order || 0) : 0;
  const now = new Date();
  const eff = now.getHours() * 60 + now.getMinutes() - d;
  const rows = ENTRIES.filter(e => e.date === selectedDay && !e.is_break).sort((a, b) => a.order - b.order);
  let est = 0;
  for (const e of rows) {
    const m = parseMinutes(e.compete);
    if (m !== null && m <= eff) est = e.order;
  }
  return Math.max(est, pinned) || (rows[0] ? rows[0].order : null);
}

function getFocusOrder() {
  const active = isLiveActiveForDay(liveState, selectedDay);
  const pinned = active ? Number(liveState.order || 0) : 0;
  return getEstOrder() || pinned;
}

function stepPin(dir) {
  const focus = getFocusOrder();
  const rows = ENTRIES.filter(e => e.date === selectedDay && !e.is_break).sort((a, b) => a.order - b.order);
  const target = dir > 0
    ? rows.find(e => e.order > (focus || 0))
    : [...rows].reverse().find(e => e.order < (focus || 1e9));
  if (!target) { setMsg(dir > 0 ? "No later routine." : "No earlier routine.", true); return; }
  centerPending = true;
  pinRoutineOnMat(target.order);
}

function centerOnEst(smooth = false) {
  const box = $("admin-routine-list");
  const est = getEstOrder();
  if (!box || !est) return;
  const row = $(`admin-row-${est}`);
  if (!row) return;
  box.scrollTo({ top: Math.max(0, row.offsetTop - box.clientHeight / 2 + row.clientHeight / 2), behavior: smooth ? "smooth" : "auto" });
}

function setMsg(text, isErr = false) {
  const el = $("admin-msg");
  el.textContent = text;
  el.classList.toggle("err", isErr);
}

function syncDayTabs() {
  document.querySelectorAll(".day-tab").forEach(b => {
    b.classList.toggle("active", b.dataset.date === selectedDay);
  });
  $("jas-preview-day-lbl").textContent = selectedDay === "2026-12-12" ? "SAT Dec 12" : "SUN Dec 13";
}

function renderHero() {
  const hero = $("admin-hero");
  const active = isLiveActiveForDay(liveState, selectedDay);
  const otherDayActive = liveState && liveState.active !== false && liveState.date && liveState.date !== selectedDay &&
    (liveState.active === true || Number(liveState.order) > 0 || Number(liveState.driftMin) !== 0);

  hero.classList.toggle("is-active", active);

  if (!active) {
    $("admin-mode-label").textContent = "📡 Hall C Live Status (Off)";
    $("admin-sync-age").textContent = "Schedule Mode";
    $("admin-sync-age").className = "drift-pill";
    $("admin-hero-drift").textContent = "Off / Printed Schedule (±0m)";
    $("admin-hero-sub").textContent = otherDayActive
      ? `Note: Live broadcast is currently set for ${liveState.date} (${liveState.driftMin >= 0 ? "+" : ""}${liveState.driftMin}m).`
      : "Tap +1m / +5m / -5m or On Time below to broadcast live to production.";
    $("btn-clear-order-only").style.display = "none";
    return;
  }

  const d = Number(liveState.driftMin || 0);
  const ord = Number(liveState.order || 0);
  const ageMin = liveState.updatedAt ? Math.max(0, Math.round((Date.now() - liveState.updatedAt) / 60000)) : 0;
  const ageTxt = ageMin === 0 ? "just now" : `${ageMin}m ago`;

  $("admin-mode-label").textContent = "🟢 Broadcasting Live to Production";
  $("admin-sync-age").textContent = `Updated ${ageTxt}`;
  $("admin-sync-age").className = "drift-pill " + (d > 2 ? "late" : (d < -2 ? "early" : ""));

  if (d > 0) $("admin-hero-drift").textContent = `+${d}m Behind Schedule`;
  else if (d < 0) $("admin-hero-drift").textContent = `${Math.abs(d)}m Ahead of Schedule`;
  else $("admin-hero-drift").textContent = "Confirmed On Time (±0m)";

  if (ord > 0) {
    const entry = ENTRIES.find(e => e.date === selectedDay && e.order === ord);
    const who = entry ? `${entry.program}${entry.team ? " — " + entry.team : ""}` : `Order #${ord}`;
    $("admin-hero-sub").textContent = `Pinned On Mat: #${ord} ${who}`;
    $("btn-clear-order-only").style.display = "inline-block";
  } else {
    $("admin-hero-sub").textContent = "Pure +/- time mode (no specific routine pinned).";
    $("btn-clear-order-only").style.display = "none";
  }

  $("exact-drift-input").value = String(d);
}

function renderJasPreview() {
  const active = isLiveActiveForDay(liveState, selectedDay);
  const d = active ? Number(liveState.driftMin || 0) : 0;
  const liveOrder = active ? Number(liveState.order || 0) : 0;
  const jasRows = ENTRIES.filter(e => e.date === selectedDay && e.is_jas)
    .sort((a, b) => a.order - b.order);

  const hdr = `
    <div class="jas-preview-row jas-preview-hdr">
      <span>Team</span>
      <span>Arrival</span>
      <span>WU</span>
      <span>ON MAT</span>
    </div>`;

  const body = jasRows.map(e => {
    const estWu = getAdjustedTime(e.warmup_checkin, d);
    const estMat = getAdjustedTime(e.compete, d);
    const isFam = e.team === "Sea Witches" || e.team === "Kryptonite";

    let rowCls = "jas-preview-row";
    let statusBadge = "";
    if (liveOrder > 0) {
      if (e.order < liveOrder) {
        rowCls += " is-past";
        statusBadge = `<span class="pv-badge done">✓ Done</span>`;
      } else if (e.order === liveOrder) {
        rowCls += " is-now";
        statusBadge = `<span class="pv-badge now">🔥 ON MAT</span>`;
      } else {
        const tAway = countTeamsUntil(selectedDay, liveOrder, e.order);
        if (tAway === 1) {
          statusBadge = `<span class="pv-badge urgent">🚨 On Deck</span>`;
        } else {
          statusBadge = `<span class="pv-badge ${tAway <= 6 ? "urgent" : ""}">⏳ ${tAway} away</span>`;
        }
      }
    }

    return `
      <div class="${rowCls}">
        <div>
          <div style="font-weight:800; color:${isFam ? "#fde68a" : "#fff"};">${isFam ? "⭐ " : ""}${e.team}${statusBadge}</div>
          <div style="font-size:0.65rem; color:var(--text-dim);">#${e.order} • ${e.awards_time || "TBD"}</div>
        </div>
        <div style="color:#fde68a; font-weight:700;">${e.coach_meet_time || "TBD"}</div>
        <div>
          <div style="font-weight:700;">${e.warmup_checkin}</div>
          ${estWu ? `<div style="color:#fbbf24; font-size:0.67rem; font-weight:700;">~${estWu}</div>` : ""}
        </div>
        <div>
          <div style="font-weight:800; color:#5eead4;">${e.compete}</div>
          ${estMat ? `<div style="color:#fbbf24; font-size:0.68rem; font-weight:800;">~${estMat}</div>` : ""}
        </div>
      </div>`;
  }).join("");

  $("jas-preview-list").innerHTML = hdr + body;
}

function renderRoutinePicker() {
  const q = ($("admin-search").value || "").trim().toLowerCase();
  const qDigits = q.replace(/^#/, "");
  const active = isLiveActiveForDay(liveState, selectedDay);
  const liveOrder = active ? Number(liveState.order || 0) : 0;
  const d = active ? Number(liveState.driftMin || 0) : 0;
  const estOrder = getEstOrder();

  let rows = ENTRIES.filter(e => e.date === selectedDay && !e.is_break);
  if (q) {
    rows = rows.filter(e =>
      String(e.order) === qDigits ||
      String(e.order).includes(q) ||
      (e.program && e.program.toLowerCase().includes(q)) ||
      (e.team && e.team.toLowerCase().includes(q)) ||
      (e.division && e.division.toLowerCase().includes(q))
    );
  }

  $("admin-routine-list").innerHTML = rows.map(e => {
    const isNow = liveOrder === e.order;
    const est = getAdjustedTime(e.compete, d);
    let cls = "feed-row";
    if (e.is_jas) cls += " jas-row";
    if (isNow) cls += " live-now-row";
    const isEst = estOrder === e.order && !isNow;
    if (isEst) cls += " est-row";
    return `
      <div class="${cls}" id="admin-row-${e.order}">
        <div class="fr-time">
          <div class="fr-sched">${e.compete}</div>
          ${est ? `<div class="fr-est">~${est}</div>` : ""}
          <div class="fr-order">#${e.order}</div>
        </div>
        <div class="fr-body">
          <div class="fr-title">${e.is_jas ? "★ " : ""}${e.program}${e.team ? " — " + e.team : ""}${isEst ? ' <span class="pv-badge urgent">~ NOW (est)</span>' : ""}</div>
          <div class="fr-sub">${e.division}</div>
        </div>
        <button type="button" class="spot-btn" data-pin-order="${e.order}">${isNow ? "✓ On Mat" : "📍 On Mat"}</button>
      </div>
    `;
  }).join("");

  document.querySelectorAll("[data-pin-order]").forEach(btn => {
    btn.addEventListener("click", () => { centerPending = true; pinRoutineOnMat(Number(btn.dataset.pinOrder)); });
  });

  // Quick-action labels
  const focus = getFocusOrder();
  const fe = focus ? ENTRIES.find(x => x.date === selectedDay && x.order === focus) : null;
  const estE = estOrder ? ENTRIES.find(x => x.date === selectedDay && x.order === estOrder) : null;
  $("btn-pin-est").innerHTML = estE
    ? `📍 Pin est. now<small>#${estE.order} ${estE.team || estE.program}</small>`
    : `📍 Pin est. now<small>comp day only</small>`;
  $("btn-pin-est").disabled = !estE;
  $("pin-focus-lbl").textContent = fe ? `Now: #${fe.order} ${fe.team || fe.program}` : "";

  if (centerPending && !q && rows.length) {
    centerPending = false;
    centerOnEst();
  }
}

function renderAll() {
  renderHero();
  renderStageCard();
  renderJasPreview();
  renderRoutinePicker();
}

async function fetchLiveState() {
  if (!APP_DATA) return;
  try {
    const url = `${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/hall_c.json`;
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    liveState = await resp.json();
    renderAll();
  } catch (err) {
    setMsg(`Sync warning: ${err.message}`, true);
  }
}

async function pushLivePayload(payload, confirmText) {
  if (!APP_DATA) return;
  const clampedDrift = Math.max(-180, Math.min(240, Math.round(Number(payload.driftMin || 0))));
  const cleanPayload = {
    active: Boolean(payload.active),
    order: Math.max(0, Math.min(600, Math.round(Number(payload.order || 0)))),
    date: String(payload.date || selectedDay),
    driftMin: clampedDrift,
    updatedAt: Date.now()
  };

  setMsg("Pushing update...");
  try {
    const url = `${RTDB_BASE}/jas2027_live/${APP_DATA.active_event_id}/hall_c.json`;
    const resp = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanPayload)
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    liveState = await resp.json();
    renderAll();
    setMsg(confirmText || `Saved (${clampedDrift >= 0 ? "+" : ""}${clampedDrift}m)`);
  } catch (err) {
    setMsg(`Push failed: ${err.message}`, true);
  }
}

function nudgeDrift(delta) {
  const sameDayActive = isLiveActiveForDay(liveState, selectedDay);
  const currentDrift = sameDayActive ? Number(liveState.driftMin || 0) : 0;
  const currentOrder = sameDayActive ? Number(liveState.order || 0) : 0;
  const nextDrift = Math.max(-180, Math.min(240, currentDrift + delta));
  const sign = nextDrift > 0 ? "+" : "";
  pushLivePayload(
    { active: true, order: currentOrder, date: selectedDay, driftMin: nextDrift },
    `Live updated: ${sign}${nextDrift}m`
  );
}

function pinRoutineOnMat(orderNum) {
  const entry = ENTRIES.find(e => e.date === selectedDay && e.order === orderNum);
  if (!entry) return;

  const isCompDay = getTodayIso() === selectedDay;
  let driftMin = 0;
  if (isCompDay) {
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes() + (now.getSeconds() - 0.8) / 60;
    const schedMins = parseMinutes(entry.compete);
    if (schedMins !== null) driftMin = Math.round(nowMins - schedMins);
  } else if (isLiveActiveForDay(liveState, selectedDay)) {
    driftMin = Number(liveState.driftMin || 0);
  }

  const note = isCompDay ? "" : " (auto clock-drift activates on comp day)";
  pushLivePayload(
    { active: true, order: orderNum, date: selectedDay, driftMin },
    `Pinned #${orderNum} (${entry.program}${entry.team ? " " + entry.team : ""}) • ${driftMin >= 0 ? "+" : ""}${driftMin}m${note}`
  );
}


// ── Swipeable On Mat card (same look as parent page) with fast dial-in buttons ──
let adBrowse = null; // order being previewed; null = current estimated on-mat team

function adRows() {
  return ENTRIES.filter(e => e.date === selectedDay && !e.is_break).sort((a, b) => a.order - b.order);
}

function adNowMins() {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes() + (n.getSeconds() + n.getMilliseconds() / 1000 - 0.8) / 60;
}

function adSetUp(entry, minsUp) {
  if (getTodayIso() !== selectedDay) { setMsg("Controls only work on the competition day.", true); return; }
  const sched = parseMinutes(entry.compete);
  if (sched === null) return;
  const drift = Math.round(adNowMins() + minsUp - sched);
  const who = entry.team || entry.program;
  adBrowse = null;
  centerPending = true;
  pushLivePayload(
    { active: true, order: minsUp === 0 ? entry.order : 0, date: selectedDay, driftMin: drift },
    minsUp === 0
      ? `📍 ${who} on mat • ${drift >= 0 ? "+" : ""}${drift}m`
      : `⏱ ${who} up in ${minsUp}m • offset ${drift >= 0 ? "+" : ""}${drift}m`
  );
}

function renderStageCard() {
  const rows = adRows();
  const active = isLiveActiveForDay(liveState, selectedDay);
  const d = active ? Number(liveState.driftMin || 0) : 0;
  const curOrder = getEstOrder();
  if (adBrowse !== null && (!curOrder || !rows.some(e => e.order === adBrowse) || adBrowse === curOrder)) adBrowse = null;
  const browsing = adBrowse !== null;
  const shown = browsing ? rows.find(e => e.order === adBrowse) : (curOrder ? rows.find(e => e.order === curOrder) : null);
  const posOf = o => rows.filter(e => e.order <= o).length;
  const offsetN = browsing ? posOf(adBrowse) - posOf(curOrder) : 0;
  const cursor = browsing ? adBrowse : curOrder;
  const strip = $("ad-strip");
  strip.classList.remove("is-live", "is-jas-stage", "is-preview");

  $("ad-drift").textContent = d > 0 ? `+${d}m behind` : (d < 0 ? `${d}m ahead` : "On time (±0m)");
  $("ad-drift").className = "drift-pill" + (d > 2 ? " late" : (d < -2 ? " early" : ""));
  $("ad-prev").disabled = !curOrder || !rows.some(e => e.order < cursor);
  $("ad-next").disabled = !curOrder || !rows.some(e => e.order > cursor);
  $("ad-golive").style.display = browsing ? "inline-flex" : "none";

  const badge = $("ad-badge");
  badge.className = "stage-badge";
  const tag = $("ad-tag");
  tag.className = "stage-tag";
  tag.textContent = "";
  let actions = "";
  if (!shown) {
    $("ad-main").className = "live-stage-main msg";
    $("ad-main").textContent = getTodayIso() === selectedDay ? "Hall C not started" : "Competition day only";
    $("ad-sub").textContent = "";
    $("ad-order").textContent = "";
    badge.textContent = "HALL C"; badge.classList.add("live");
  } else {
    $("ad-main").className = "live-stage-main";
    $("ad-main").textContent = shown.team || shown.program;
    const est = d !== 0 ? getAdjustedTime(shown.compete, d) : null;
    $("ad-sub").textContent = `${shown.team ? shown.program + " • " : ""}${shown.division} • Panel ${shown.panel || "—"} • Sched ${shown.compete}${est ? ` (Est ${est})` : ""}`;
    $("ad-order").textContent = `#${shown.order}`;
    strip.classList.add(shown.is_jas ? "is-jas-stage" : (browsing ? "is-preview" : "is-live"));
    if (browsing) strip.classList.add("is-preview");
    if (browsing) { badge.textContent = offsetN > 0 ? `+${offsetN}` : `${offsetN}`; badge.classList.add("preview"); }
    else { badge.textContent = "ON STAGE (EST)"; badge.classList.add("live"); }
    if (shown.is_jas) { tag.textContent = "★ JERSEY ALL STARS"; tag.classList.add("jas"); }
    else {
      const rv = ENTRIES.filter(e => e.date === selectedDay && e.is_jas && e.division === shown.division);
      if (rv.length) { tag.textContent = `🏆 COMPETES vs ${rv.map(j => j.team).join(" & ")}`; tag.classList.add("rival"); }
      else { tag.textContent = "Not in a Jersey division"; tag.classList.add("none"); }
    }
    const name = shown.team || shown.program;
    if (!browsing || offsetN < 0) {
      actions += `<button class="pro-btn primary" data-ad="onmat">📍 On Mat: ${name}${offsetN < 0 ? " (move back)" : ""}</button>`;
    } else {
      actions += `<div class="pro-lbl">⏱ ${name} goes up in…</div><div class="pro-chips">
        <button class="pro-chip" data-ad="up" data-m="0">Now</button>
        <button class="pro-chip" data-ad="up" data-m="5">5m</button>
        <button class="pro-chip" data-ad="up" data-m="10">10m</button>
        <button class="pro-chip" data-ad="up" data-m="15">15m</button>
        <button class="pro-chip" data-ad="up" data-m="20">20m</button>
        <button class="pro-chip" data-ad="up" data-m="custom">✎</button></div>`;
    }
  }
  actions += `<button class="pro-btn clear" data-ad="clear">⏹ Clear offset (back to schedule)</button>`;
  $("ad-actions").innerHTML = actions;
}

function adStep(dir) {
  const curOrder = getEstOrder();
  if (!curOrder) return;
  const rows = adRows();
  const cur = adBrowse === null ? curOrder : adBrowse;
  const t = dir > 0 ? rows.find(e => e.order > cur) : [...rows].reverse().find(e => e.order < cur);
  if (!t) return;
  adBrowse = t.order === curOrder ? null : t.order;
  renderStageCard();
}

(function initStageCard() {
  const body = $("ad-body");
  let sx = 0, sy = 0, tracking = false;
  body.addEventListener("pointerdown", ev => { tracking = true; sx = ev.clientX; sy = ev.clientY; });
  body.addEventListener("pointerup", ev => {
    if (!tracking) return;
    tracking = false;
    const dx = ev.clientX - sx, dy = ev.clientY - sy;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) adStep(dx < 0 ? 1 : -1);
  });
  body.addEventListener("pointercancel", () => { tracking = false; });
  $("ad-next").addEventListener("click", () => adStep(1));
  $("ad-prev").addEventListener("click", () => adStep(-1));
  $("ad-golive").addEventListener("click", () => { adBrowse = null; renderStageCard(); });
  $("ad-actions").addEventListener("click", ev => {
    const b = ev.target.closest("[data-ad]");
    if (!b) return;
    const rows = adRows();
    const curOrder = getEstOrder();
    const entry = rows.find(e => e.order === (adBrowse !== null ? adBrowse : curOrder));
    const act = b.dataset.ad;
    if (act === "clear") {
      adBrowse = null;
      pushLivePayload({ active: false, order: 0, date: selectedDay, driftMin: 0 }, "⏹ Cleared — production shows printed schedule.");
    } else if (act === "onmat" && entry) {
      adSetUp(entry, 0);
    } else if (act === "up" && entry) {
      let m = b.dataset.m;
      if (m === "custom") {
        const v = prompt(`Minutes until ${entry.team || entry.program} goes up (0 = now):`, "10");
        if (v === null || v.trim() === "" || Number.isNaN(Number(v))) return;
        m = v;
      }
      adSetUp(entry, Math.max(0, Math.min(180, Math.round(Number(m)))));
    }
  });
})();

async function init() {
  const resp = await fetch("../data/app_data.json");
  APP_DATA = await resp.json();
  EVENT = APP_DATA.events[APP_DATA.active_event_id];
  ENTRIES = EVENT.entries;
  syncDayTabs();
  renderAll();
  await fetchLiveState();
}

document.querySelectorAll(".day-tab").forEach(btn => {
  btn.addEventListener("click", () => {
    selectedDay = btn.dataset.date;
    adBrowse = null;
    centerPending = true;
    syncDayTabs();
    renderAll();
  });
});

document.querySelectorAll("[data-nudge]").forEach(btn => {
  btn.addEventListener("click", () => nudgeDrift(Number(btn.dataset.nudge)));
});

$("btn-on-time").addEventListener("click", () => {
  const sameDayActive = isLiveActiveForDay(liveState, selectedDay);
  const currentOrder = sameDayActive ? Number(liveState.order || 0) : 0;
  pushLivePayload(
    { active: true, order: currentOrder, date: selectedDay, driftMin: 0 },
    "Broadcasted: On Time (±0m)"
  );
});

$("btn-clear-live").addEventListener("click", () => {
  pushLivePayload(
    { active: false, order: 0, date: selectedDay, driftMin: 0 },
    "Cleared live broadcast — production shows printed FINAL schedule."
  );
});

$("btn-set-exact").addEventListener("click", () => {
  const raw = $("exact-drift-input").value;
  if (raw === "" || Number.isNaN(Number(raw))) {
    setMsg("Enter a number of minutes (e.g. 12 or -5).", true);
    return;
  }
  const val = Math.max(-180, Math.min(240, Math.round(Number(raw))));
  const sameDayActive = isLiveActiveForDay(liveState, selectedDay);
  const currentOrder = sameDayActive ? Number(liveState.order || 0) : 0;
  pushLivePayload(
    { active: true, order: currentOrder, date: selectedDay, driftMin: val },
    `Live set to exact ${val >= 0 ? "+" : ""}${val}m`
  );
});

$("btn-clear-order-only").addEventListener("click", () => {
  const d = isLiveActiveForDay(liveState, selectedDay) ? Number(liveState.driftMin || 0) : 0;
  pushLivePayload(
    { active: true, order: 0, date: selectedDay, driftMin: d },
    `Cleared routine pin — keeping ${d >= 0 ? "+" : ""}${d}m drift.`
  );
});

$("btn-admin-refresh").addEventListener("click", () => {
  setMsg("Syncing...");
  fetchLiveState().then(() => setMsg("Synced from Firebase."));
});

$("admin-search").addEventListener("input", () => {
  if (!$("admin-search").value.trim()) centerPending = true;
  renderRoutinePicker();
});
$("btn-pin-next").addEventListener("click", () => stepPin(1));
$("btn-pin-prev").addEventListener("click", () => stepPin(-1));
$("btn-pin-est").addEventListener("click", () => {
  const est = getEstOrder();
  if (est) { centerPending = true; pinRoutineOnMat(est); }
});
$("btn-jump-est").addEventListener("click", () => { $("admin-search").value = ""; centerPending = true; renderRoutinePicker(); });

// Keep the "~ NOW" marker current without moving the user's scroll
setInterval(() => { if (APP_DATA) { renderStageCard(); const keep = $("admin-routine-list").scrollTop; renderRoutinePicker(); $("admin-routine-list").scrollTop = keep; } }, 60000);

init();
