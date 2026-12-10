/* ============================================================================
 * frgmnt — web panel client
 * Vanilla ES2020, no framework. State is a few maps, the workers are polled
 * once a second and the log comes over one EventSource. Every visible
 * string goes through t()/tn() from i18n.js, and dynamic text is inserted
 * with textContent only: no innerHTML with data from the server or a
 * translation file.
 * ========================================================================== */
"use strict";

/* -------------------------------------------------------------------------- */
/*  Tiny helpers                                                              */
/* -------------------------------------------------------------------------- */

const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

// h builds an element: h("div", {class: "x", text: "y", "data-id": 1}, child...).
// "text" sets textContent; a boolean attribute is toggled; null is skipped.
function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (v === true) el.setAttribute(k, "");
        else el.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
        if (c === null || c === undefined || c === false) continue;
        el.append(c instanceof Node ? c : String(c));
    }
    return el;
}

const STATUSES = ["free", "reserved", "auction", "available", "taken", "sold", "unknown", "error"];
const STAT_KEYS = ["free", "reserved", "auction", "available", "taken", "sold", "unknown", "errors"];
const fmtNum = (n) => I18N.fmtNum(n);

function fmtClock(when) {
    try {
        const d = new Date(when);
        return d.toLocaleTimeString([], { hour12: false }) +
               "." + String(d.getMilliseconds()).padStart(3, "0");
    } catch { return ""; }
}

function pct(n, total) {
    if (!total || total <= 0) return 0;
    return Math.max(0, Math.min(100, (n / total) * 100));
}

// fmtMs prints nanoseconds as "0.4 ms", "230 ms" or "1.2 s".
function fmtMs(ns) {
    const ms = Number(ns) / 1e6;
    if (ms < 10) return t("unit.ms", { n: ms.toFixed(1) });
    if (ms < 1000) return t("unit.ms", { n: Math.round(ms) });
    return t("unit.s", { n: (ms / 1000).toFixed(1) });
}

// statusLabel and workerStatusLabel translate the values the server sends;
// a value without a string (a newer server) shows as it is.
function statusLabel(s) { return I18N.has("status." + s) ? t("status." + s) : s; }
function workerStatusLabel(s) { return I18N.has("wstatus." + s) ? t("wstatus." + s) : s; }

async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
        if (body instanceof FormData) {
            opts.body = body;
        } else {
            opts.headers["Content-Type"] = "application/json";
            opts.body = JSON.stringify(body);
        }
    }
    const res = await fetch(url, opts);
    if (res.status === 401) {
        // No valid access token (expired, or the key was rotated): log in again.
        location.href = "/login";
        throw new Error(t("error.login"));
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
        const msg = data?.error || res.statusText || `HTTP ${res.status}`;
        throw new Error(msg);
    }
    return data;
}

function toast(msg, kind = "ok", ttl = 3500) {
    const el = h("div", { class: `toast ${kind}`, text: msg });
    $("#toasts").appendChild(el);
    setTimeout(() => {
        el.style.opacity = "0";
        el.style.transform = "translateY(8px)";
        setTimeout(() => el.remove(), 200);
    }, ttl);
}

// rich renders the small markup of help and setting texts as DOM: blank
// lines split paragraphs, lines starting with "- " are bullets, `x` is
// code. Everything else is text.
function rich(text) {
    const frag = document.createDocumentFragment();
    const inline = (parent, s) => {
        s.split(/(`[^`\n]+`)/).forEach((part, i) => {
            if (!part) return;
            if (i % 2 === 1) parent.append(h("code", { text: part.slice(1, -1) }));
            else parent.append(part);
        });
        return parent;
    };
    for (const block of String(text || "").split(/\n\s*\n/)) {
        let para = null;
        let list = null;
        for (const line of block.split("\n")) {
            if (/^\s*- /.test(line)) {
                para = null;
                if (!list) { list = h("ul"); frag.append(list); }
                list.append(inline(h("li"), line.replace(/^\s*- /, "")));
            } else if (line.trim() !== "") {
                list = null;
                if (!para) { para = h("p"); frag.append(para); } else para.append(" ");
                inline(para, line.trim());
            }
        }
    }
    return frag;
}

/* -------------------------------------------------------------------------- */
/*  Global state                                                              */
/* -------------------------------------------------------------------------- */

// Browser storage throws when site storage is blocked (private mode); the
// values kept there are conveniences, so that counts as "nothing saved".
function storageGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch {}
}

const VIEWS = ["cards", "list", "table", "md"];
const TABS = ["workers", "settings", "logs", "console", "help"];

function savedSort() {
    try {
        const v = JSON.parse(storageGet("frgmnt.sort") || "null");
        if (v && typeof v.key === "string" && (v.dir === 1 || v.dir === -1)) return v;
    } catch {}
    return { key: "", dir: 1 };
}

const state = {
    workers: new Map(),       // id -> worker view from the API
    speed: new Map(),         // id -> {at, checked, rate}: names per second
    view: VIEWS.includes(storageGet("frgmnt.view")) ? storageGet("frgmnt.view") : "cards",
    sort: savedSort(),        // table layout: {key, dir}
    mdSelected: null,         // master–detail: the selected worker
    detailsResults: new Map(),// id -> last seen result id
    detailsCounts: new Map(), // id -> {status: count}
    detailsFilter: "all",
    settings: null,
    logsTopic: "",
    logsPaused: false,
    titleBase: "frgmnt",
};

/* -------------------------------------------------------------------------- */
/*  Theme                                                                     */
/* -------------------------------------------------------------------------- */

// A theme picked with the toggle is kept in this browser and wins; without
// one the page follows the theme saved on the Settings tab.
// THEME_KEY was "fc.theme" before the project was renamed; a saved theme
// is moved over once so it is not lost.
const THEME_KEY = "frgmnt.theme";
if (storageGet(THEME_KEY) === null && storageGet("fc.theme") !== null) {
    storageSet(THEME_KEY, storageGet("fc.theme"));
    try { localStorage.removeItem("fc.theme"); } catch {}
}

function applyTheme(theme, source = "user") {
    const v = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = v;
    if (source === "user") storageSet(THEME_KEY, v);
}

const savedTheme = storageGet(THEME_KEY);
applyTheme(savedTheme || "dark", savedTheme ? "user" : "server");

$("#theme-toggle").addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme;
    applyTheme(cur === "dark" ? "light" : "dark", "user");
});

$("#logout").addEventListener("click", async () => {
    try { await fetch("/logout", { method: "POST" }); } catch {}
    location.href = "/login";
});

/* -------------------------------------------------------------------------- */
/*  Language                                                                  */
/* -------------------------------------------------------------------------- */

function fillLangSelect() {
    const sel = $("#lang-select");
    sel.replaceChildren();
    for (const l of I18N.languages) {
        if (!I18N.usable(l.code)) continue;
        sel.append(h("option", { value: l.code, text: l.name || l.code }));
    }
    sel.value = I18N.lang;
    sel.hidden = sel.options.length < 2;
}

$("#lang-select").addEventListener("change", async (ev) => {
    const want = ev.target.value;
    const got = await I18N.setLang(want);
    if (got !== want) toast(t("toast.langFailed", { code: want }), "error", 6000);
});

/* -------------------------------------------------------------------------- */
/*  Tabs                                                                      */
/* -------------------------------------------------------------------------- */

function activeTab() {
    return ($(".tab.active") || {}).dataset?.tab || "workers";
}

function showTab(tab, keepHash = false) {
    if (!TABS.includes(tab)) tab = "workers";
    $$(".tab").forEach((b) => {
        const on = b.dataset.tab === tab;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $$(".panel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + tab));
    // The tab is in the address, so a reload stays on it.
    if (!keepHash) history.replaceState(null, "", tab === "workers" ? location.pathname + location.search : "#" + tab);
}

// tabFromHash opens the tab the address names: "#logs", or a help section
// such as "#help-lists".
function tabFromHash() {
    const hash = location.hash.slice(1);
    if (TABS.includes(hash)) showTab(hash);
    else if (hash.startsWith("help-")) showTab("help", true);
    else showTab("workers", true);
}

$$(".tab").forEach((btn) => btn.addEventListener("click", () => showTab(btn.dataset.tab)));
window.addEventListener("hashchange", tabFromHash);
if (location.hash) tabFromHash(); else showTab("workers", true);

/* -------------------------------------------------------------------------- */
/*  Health poll                                                               */
/* -------------------------------------------------------------------------- */

async function pollHealth() {
    const dot = $("#health-dot");
    try {
        const hl = await api("GET", "/api/health");
        if (hl && hl.version) $("#version-tag").textContent = "v" + hl.version;
        dot.classList.remove("bad");
        dot.classList.add("ok");
    } catch {
        dot.classList.remove("ok");
        dot.classList.add("bad");
    }
}
pollHealth();
setInterval(pollHealth, 5000);

/* -------------------------------------------------------------------------- */
/*  Workers: data                                                             */
/* -------------------------------------------------------------------------- */

// loadWorkers fetches every worker and redraws the current layout.
// pollWorkers() runs it once a second; quiet skips the error toast.
async function loadWorkers(quiet = false) {
    let workers;
    try {
        workers = await api("GET", "/api/workers") || [];
    } catch (e) {
        if (!quiet) toast(t("toast.loadWorkersFailed", { error: e.message }), "error");
        return;
    }
    const listChanged = workers.length !== state.workers.size ||
        workers.some((w) => state.workers.get(w.id)?.name !== w.name);
    state.workers.clear();
    for (const w of workers) state.workers.set(w.id, w);
    measureSpeed(workers);
    renderWorkers();
    if (listChanged) refreshLogsTopicFilter();
    refreshTitle();
}

let workersPollBusy = false;
async function pollWorkers() {
    if (workersPollBusy) return;
    workersPollBusy = true;
    try {
        await loadWorkers(true);
    } finally {
        workersPollBusy = false;
    }
}

// measureSpeed keeps names per second of every running worker, smoothed
// over the last polls. A button also reloads the workers; a sample that
// close to the last one is skipped, as its tiny gap made the speed jump.
function measureSpeed(workers) {
    const now = performance.now();
    const seen = new Set();
    for (const w of workers) {
        seen.add(w.id);
        const checked = (w.stats && w.stats.checked) || 0;
        const prev = state.speed.get(w.id);
        if (w.status !== "running" || !prev) {
            state.speed.set(w.id, { at: now, checked, rate: null });
            continue;
        }
        const gap = now - prev.at;
        if (gap < 800) continue;
        const inst = Math.max(0, (checked - prev.checked) / (gap / 1000));
        const rate = prev.rate === null ? inst : prev.rate * 0.6 + inst * 0.4;
        state.speed.set(w.id, { at: now, checked, rate });
    }
    for (const id of state.speed.keys()) if (!seen.has(id)) state.speed.delete(id);
}

function workerNumbers(w) {
    const stats = w.stats || {};
    const checked = stats.checked || 0;
    const total = w.total || stats.total || 0;
    const sp = state.speed.get(w.id);
    return {
        stats, checked, total,
        percent: pct(checked, total),
        pauses: stats.pauses || 0,
        speed: sp && sp.rate !== null ? sp.rate : null,
    };
}

function progressText(n) {
    if (n.total <= 0 && n.checked <= 0) return t("progress.empty");
    if (n.total <= 0) return fmtNum(n.checked);
    return `${fmtNum(n.checked)} / ${fmtNum(n.total)} · ${n.percent.toFixed(0)}%`;
}

function configText(w) {
    const cfg = w.config || {};
    const rate = cfg.rate_rps > 0 ? fmtNum(cfg.rate_rps) : "∞";
    return `${t("cfg.workers")} ${cfg.workers ?? "-"} · ${t("cfg.conns")} ${cfg.max_conns ?? "-"} · ${t("cfg.rate")} ${rate}`;
}

function speedText(n) {
    return n.speed === null ? "—" : t("unit.perSecond", { n: n.speed.toFixed(1) });
}

/* -------------------------------------------------------------------------- */
/*  Workers: layouts                                                          */
/* -------------------------------------------------------------------------- */

// Every layout builds elements with the same classes (w-name, w-status,
// w-bar, data-k counters, data-act buttons...), so updateWorkerEl fills
// any of them and one click handler serves all.
const ACTIONS = {
    start:   { cls: "btn primary", label: "act.start", hint: "act.start.hint" },
    resume:  { cls: "btn", label: "act.resume", hint: "act.resume.hint" },
    stop:    { cls: "btn", label: "act.stop" },
    details: { cls: "btn", label: "act.details" },
    edit:    { cls: "btn", label: "act.edit" },
    delete:  { cls: "btn danger", label: "act.delete" },
};

function actionButtons(names) {
    return names.map((n) => h("button", {
        type: "button", class: ACTIONS[n].cls, "data-act": n,
        title: ACTIONS[n].hint ? t(ACTIONS[n].hint) : null, text: t(ACTIONS[n].label),
    }));
}

function statusPill(extra = "") {
    return h("span", { class: `tile-status w-status ${extra}`.trim() });
}

function progressBar() {
    return h("div", { class: "tile-progress w-bar" }, h("span"));
}

function statCells(keys) {
    return keys.map((k) => h("div", { class: "stat " + k, title: k === "free" ? t("status.free.hint") : null },
        h("div", { class: "stat-n", "data-k": k, text: "0" }),
        h("div", { class: "stat-l", text: t("stat." + k) })));
}

function updateWorkerEl(el, w) {
    const n = workerNumbers(w);
    const set = (sel, text) => { for (const x of el.querySelectorAll(sel)) x.textContent = text; };
    set(".w-name", w.name);
    set(".w-id", "#" + w.id.slice(0, 8));
    for (const s of el.querySelectorAll(".w-status")) {
        s.textContent = workerStatusLabel(w.status);
        s.dataset.s = w.status;
    }
    for (const d of el.querySelectorAll(".w-dot")) d.dataset.s = w.status;
    for (const b of el.querySelectorAll(".w-bar > span")) b.style.width = n.percent + "%";
    set(".w-progress", progressText(n));
    set(".w-config", configText(w));
    set(".w-speed", speedText(n));
    set(".w-pauses", fmtNum(n.pauses));
    for (const x of el.querySelectorAll("[data-k]")) {
        const k = x.dataset.k;
        x.textContent = fmtNum(k === "pauses" ? n.pauses : (n.stats[k] ?? 0));
    }
    const running = w.status === "running";
    for (const b of el.querySelectorAll("[data-act]")) {
        switch (b.dataset.act) {
        case "start": case "resume": case "edit": case "delete": b.disabled = running; break;
        case "stop": b.disabled = !running; break;
        }
    }
}

// Cards: one tile per worker (the layout of earlier versions).
function buildCard(w) {
    return h("article", { class: "tile", "data-id": w.id },
        h("header", { class: "tile-head" },
            h("div", { class: "tile-name" }, h("div", { class: "tile-title w-name" }), h("div", { class: "tile-id w-id" })),
            statusPill()),
        progressBar(),
        h("div", { class: "tile-meta" }, h("span", { class: "w-progress" }), h("span", { class: "w-config" })),
        h("div", { class: "tile-stats" }, statCells(STAT_KEYS)),
        h("div", { class: "tile-actions" }, actionButtons(["start", "resume", "stop", "details", "edit", "delete"])));
}

// List: one compact line per worker.
function buildListRow(w) {
    const counts = ["free", "taken", "sold", "errors"].map((k) =>
        h("span", { class: "wrow-count " + k, title: k === "free" ? t("status.free.hint") : null },
            h("span", { class: "wrow-count-l", text: t("stat." + k) }), " ", h("b", { "data-k": k, text: "0" })));
    return h("div", { class: "wrow", "data-id": w.id },
        h("div", { class: "wrow-name" },
            h("span", { class: "w-dot" }),
            h("div", {}, h("div", { class: "w-name" }), h("div", { class: "wrow-sub" }, h("span", { class: "w-id" }), " · ", h("span", { class: "w-config" })))),
        statusPill(),
        h("div", { class: "wrow-progress" }, progressBar(), h("span", { class: "w-progress" })),
        h("div", { class: "wrow-counts" }, counts),
        h("span", { class: "w-speed wrow-speed", title: t("col.speed") }),
        h("div", { class: "wrow-actions" }, actionButtons(["start", "resume", "stop", "details", "edit", "delete"])));
}

// Table: one row per worker; the headers sort.
const TABLE_COLS = [
    { key: "name", label: "col.name" },
    { key: "status", label: "col.status" },
    { key: "progress", label: "col.progress" },
    ...STAT_KEYS.map((k) => ({ key: k, label: "stat." + k, num: true })),
    { key: "pauses", label: "stat.pauses", num: true },
    { key: "speed", label: "col.speed", num: true },
];

function buildTable() {
    const head = h("tr", {}, TABLE_COLS.map((c) => {
        const sorted = state.sort.key === c.key;
        return h("th", {
            class: c.num ? "num sortable" : "sortable", "data-sort": c.key, tabindex: "0",
            "aria-sort": sorted ? (state.sort.dir > 0 ? "ascending" : "descending") : "none",
        }, t(c.label));
    }), h("th", { class: "actions-col", text: t("col.actions") }));
    return h("div", { class: "table-wrap" },
        h("table", { class: "wtable" }, h("thead", {}, head), h("tbody")));
}

function buildTableRow(w) {
    return h("tr", { "data-id": w.id },
        h("td", { class: "w-cell-name" }, h("div", { class: "w-name" }), h("div", { class: "w-id muted" })),
        h("td", {}, statusPill()),
        h("td", { class: "w-cell-progress" }, progressBar(), h("span", { class: "w-progress muted" })),
        STAT_KEYS.map((k) => h("td", { class: "num stat-td " + k, "data-k": k, text: "0" })),
        h("td", { class: "num", "data-k": "pauses", text: "0" }),
        h("td", { class: "num w-speed" }),
        h("td", { class: "actions-col" }, h("div", { class: "row-actions" }, actionButtons(["start", "resume", "stop", "details", "edit", "delete"]))));
}

const STATUS_ORDER = ["running", "error", "ready", "paused", "idle", "done"];

function sortValue(w, key) {
    const n = workerNumbers(w);
    switch (key) {
    case "name": return w.name.toLowerCase();
    case "status": { const i = STATUS_ORDER.indexOf(w.status); return i < 0 ? 99 : i; }
    case "progress": return n.percent;
    case "pauses": return n.pauses;
    case "speed": return n.speed === null ? -1 : n.speed;
    default: return n.stats[key] ?? 0;
    }
}

function sortRows(tbody) {
    const { key, dir } = state.sort;
    if (!key) return;
    const rows = Array.from(tbody.children);
    const sorted = rows.slice().sort((a, b) => {
        const wa = state.workers.get(a.dataset.id), wb = state.workers.get(b.dataset.id);
        if (!wa || !wb) return 0;
        const va = sortValue(wa, key), vb = sortValue(wb, key);
        const c = typeof va === "string" ? va.localeCompare(vb) : va - vb;
        return (c || wa.name.localeCompare(wb.name)) * dir;
    });
    if (sorted.some((r, i) => r !== rows[i])) tbody.append(...sorted);
}

function sortBy(key) {
    state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: 1 };
    storageSet("frgmnt.sort", JSON.stringify(state.sort));
    renderWorkers(true);
}

// Master–detail: the workers on the left, the selected one on the right
// with its counters, actions, input and results (the details body moves
// in from the modal).
function buildMasterDetail() {
    return h("div", { class: "md-layout" },
        h("div", { class: "md-list", role: "listbox", tabindex: "0", "aria-label": t("tab.workers") }),
        h("section", { class: "md-detail" },
            h("p", { class: "md-empty muted", text: t("md.empty") }),
            h("div", { class: "md-card", hidden: true },
                h("header", { class: "tile-head" },
                    h("div", { class: "tile-name" }, h("h3", { class: "tile-title w-name" }), h("div", { class: "tile-id w-id" })),
                    statusPill()),
                progressBar(),
                h("div", { class: "tile-meta" }, h("span", { class: "w-progress" }), h("span", { class: "w-config" }),
                    h("span", {}, t("col.speed") + " ", h("b", { class: "w-speed" }))),
                h("div", { class: "tile-stats md-stats" }, statCells([...STAT_KEYS, "pauses"])),
                h("div", { class: "tile-actions" }, actionButtons(["start", "resume", "stop", "edit", "delete"])),
                h("div", { class: "md-details-slot" }))));
}

function buildMdItem(w) {
    return h("div", { class: "md-item", "data-id": w.id, role: "option", tabindex: "-1" },
        h("div", { class: "md-item-top" }, h("span", { class: "w-dot" }), h("span", { class: "w-name" }), statusPill("small")),
        progressBar(),
        h("div", { class: "md-item-sub muted" }, h("span", { class: "w-progress" }),
            h("span", {}, t("stat.free") + " ", h("b", { "data-k": "free", text: "0" }))));
}

function selectMd(id, focus = false) {
    if (!state.workers.has(id)) id = state.workers.size ? state.workers.keys().next().value : null;
    const changed = state.mdSelected !== id;
    state.mdSelected = id;
    const root = $("#workers-view");
    for (const it of $$(".md-item", root)) {
        const on = it.dataset.id === id;
        it.classList.toggle("selected", on);
        it.setAttribute("aria-selected", on ? "true" : "false");
        if (on && focus) it.focus();
    }
    const card = $(".md-card", root);
    if (!card) return;
    card.hidden = !id;
    $(".md-empty", root).hidden = !!id;
    if (!id) return;
    card.dataset.id = id;
    updateWorkerEl(card, state.workers.get(id));
    // A rebuilt layout has a new pane: the details body moves back in.
    moveDetails($(".md-details-slot", card));
    if (changed || detailsCurrentId !== id) openDetails(id, true);
}

// upsert makes container hold one element per worker, reusing the
// elements it already has; with ordered, in the server's order (the
// sorted table orders its rows itself).
function upsert(container, build, ordered = true) {
    const ids = Array.from(state.workers.keys());
    const have = new Map();
    for (const el of Array.from(container.children)) {
        if (!state.workers.has(el.dataset.id)) el.remove();
        else have.set(el.dataset.id, el);
    }
    let prev = null;
    for (const id of ids) {
        const w = state.workers.get(id);
        let el = have.get(id);
        if (!el) el = build(w);
        updateWorkerEl(el, w);
        if (!ordered) {
            if (!el.parentElement) container.append(el);
            continue;
        }
        const want = prev ? prev.nextSibling : container.firstChild;
        if (el !== want) container.insertBefore(el, want);
        prev = el;
    }
}

// renderWorkers draws the workers in the current layout; force rebuilds
// it (another layout, another language, another sort).
function renderWorkers(force = false) {
    const root = $("#workers-view");
    const empty = $("#workers-empty");
    $$(".view-btn").forEach((b) => b.setAttribute("aria-pressed", b.dataset.view === state.view ? "true" : "false"));
    if (force || root.dataset.view !== state.view) {
        if (state.view !== "md" || force) moveDetails(null);
        root.replaceChildren();
        root.dataset.view = state.view;
        root.className = "workers-view view-" + state.view;
        if (state.view === "table") root.append(buildTable());
        if (state.view === "md") root.append(buildMasterDetail());
        if (state.view !== "md" && detailsModal.hasAttribute("hidden")) detailsCurrentId = null;
    }
    const isEmpty = state.workers.size === 0;
    empty.classList.toggle("hidden", !isEmpty);
    root.hidden = isEmpty;
    switch (state.view) {
    case "cards": upsert(root, buildCard); break;
    case "list": upsert(root, buildListRow); break;
    case "table": {
        const tbody = $("tbody", root);
        upsert(tbody, buildTableRow, !state.sort.key);
        sortRows(tbody);
        break;
    }
    case "md":
        upsert($(".md-list", root), buildMdItem);
        selectMd(state.mdSelected);
        break;
    }
}

function setView(view) {
    if (!VIEWS.includes(view) || view === state.view) return;
    state.view = view;
    storageSet("frgmnt.view", view);
    renderWorkers(true);
}

$$(".view-btn").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

// One click handler for the buttons of every layout.
$("#workers-view").addEventListener("click", (ev) => {
    const th = ev.target.closest("th[data-sort]");
    if (th) { sortBy(th.dataset.sort); return; }
    const btn = ev.target.closest("[data-act]");
    if (btn) {
        if (!btn.disabled) workerAction(btn.dataset.act, btn.closest("[data-id]")?.dataset.id);
        return;
    }
    const item = ev.target.closest(".md-item");
    if (item) selectMd(item.dataset.id, true);
});

$("#workers-view").addEventListener("keydown", (ev) => {
    const th = ev.target.closest("th[data-sort]");
    if (th && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); sortBy(th.dataset.sort); return; }
    if (state.view !== "md" || !ev.target.closest(".md-list")) return;
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
    ev.preventDefault();
    const ids = $$(".md-item", $("#workers-view")).map((x) => x.dataset.id);
    const i = ids.indexOf(state.mdSelected);
    const next = ids[Math.max(0, Math.min(ids.length - 1, i + (ev.key === "ArrowDown" ? 1 : -1)))];
    if (next) selectMd(next, true);
});

/* -------------------------------------------------------------------------- */
/*  Worker actions                                                            */
/* -------------------------------------------------------------------------- */

// resultCount returns how many results the worker has stored.
async function resultCount(id) {
    const data = await api("GET", `/api/workers/${id}/results?limit=1`);
    return Object.values((data && data.counts) || {}).reduce((a, b) => a + b, 0);
}

async function workerAction(act, id) {
    const w = state.workers.get(id);
    if (!w) return;
    try {
        switch (act) {
        case "start": {
            // A fresh run deletes the worker's results first; Start sits
            // next to Resume, so ask before a click wipes them.
            const n = await resultCount(id);
            if (n > 0 && !confirm(tn("confirm.start", n, { name: w.name }))) return;
            await api("POST", `/api/workers/${id}/start`);
            toast(t("toast.started"), "ok");
            break;
        }
        case "resume":
            await api("POST", `/api/workers/${id}/start?resume=true`);
            toast(t("toast.resumed"), "ok");
            break;
        case "stop":
            await api("POST", `/api/workers/${id}/stop`);
            toast(t("toast.stopped"), "warn");
            break;
        case "details":
            openDetails(id);
            return;
        case "edit":
            openWorkerModal(w);
            return;
        case "delete":
            if (!confirm(t("confirm.delete", { name: w.name }))) return;
            await api("DELETE", `/api/workers/${id}`);
            toast(t("toast.deleted"), "ok");
            break;
        }
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
}

$("#bulk-start").addEventListener("click", async () => {
    try {
        const res = await api("POST", "/api/workers-bulk/start");
        toast(t("toast.bulkStart", { started: fmtNum(res.started), skipped: fmtNum(res.skipped) }), res.started > 0 ? "ok" : "warn");
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
});

$("#bulk-stop").addEventListener("click", async () => {
    try {
        const res = await api("POST", "/api/workers-bulk/stop");
        toast(tn("toast.bulkStop", res.stopped), res.stopped > 0 ? "warn" : "ok");
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
});

/* -------------------------------------------------------------------------- */
/*  Document title progress badge                                             */
/* -------------------------------------------------------------------------- */

function refreshTitle() {
    let running = 0, checked = 0, total = 0;
    for (const w of state.workers.values()) {
        if (w.status === "running") running++;
        if (w.stats) {
            checked += w.stats.checked || 0;
            total   += w.total || w.stats.total || 0;
        }
    }
    if (running > 0) {
        const p = total > 0 ? Math.round((checked / total) * 100) : 0;
        document.title = `▶ ${running} · ${p}% — ${state.titleBase}`;
    } else {
        document.title = state.titleBase;
    }
}

/* -------------------------------------------------------------------------- */
/*  Presets                                                                   */
/* -------------------------------------------------------------------------- */

// The fields a preset sets. "balanced" is the built-in default of the
// engine and of a fresh settings.json.
const PRESETS = [
    { id: "careful",    workers: 4,   max_conns: 2,  rate_rps: 2, retries: 3, retry_delay_ms: 2000, timeout_s: 30 },
    { id: "steady",     workers: 10,  max_conns: 4,  rate_rps: 5, retries: 3, retry_delay_ms: 1000, timeout_s: 20 },
    { id: "balanced",   workers: 50,  max_conns: 8,  rate_rps: 0, retries: 2, retry_delay_ms: 500,  timeout_s: 15 },
    { id: "fast",       workers: 100, max_conns: 16, rate_rps: 0, retries: 1, retry_delay_ms: 250,  timeout_s: 10 },
    { id: "aggressive", workers: 250, max_conns: 32, rate_rps: 0, retries: 1, retry_delay_ms: 100,  timeout_s: 8 },
];
const PRESET_FIELDS = ["workers", "max_conns", "rate_rps", "retries", "retry_delay_ms", "timeout_s"];

// The inputs a preset fills, on the Settings tab and in the worker editor.
const SETTINGS_INPUTS = {
    workers: "#set-default-workers", max_conns: "#set-default-conns", rate_rps: "#set-default-rate",
    retries: "#set-default-retries", retry_delay_ms: "#set-default-retry-delay", timeout_s: "#set-default-timeout",
};
const WORKER_INPUTS = {
    workers: "#worker-workers", max_conns: "#worker-conns", rate_rps: "#worker-rate",
    retries: "#worker-retries", retry_delay_ms: "#worker-retry-delay", timeout_s: "#worker-timeout",
};

function fillPreset(p, inputs) {
    for (const f of PRESET_FIELDS) $(inputs[f]).value = p[f];
}

// matchPreset returns the preset whose values the inputs hold, or null.
function matchPreset(inputs) {
    return PRESETS.find((p) => PRESET_FIELDS.every((f) => Number($(inputs[f]).value) === p[f])) || null;
}

function presetValues(p) {
    const row = (label, value) => [h("dt", { text: t(label) }), h("dd", { text: value })];
    return h("dl", { class: "preset-values" },
        row("pv.workers", fmtNum(p.workers)),
        row("pv.conns", fmtNum(p.max_conns)),
        row("pv.rate", p.rate_rps > 0 ? t("unit.perSecond", { n: fmtNum(p.rate_rps) }) : t("pv.unlimited")),
        row("pv.retries", fmtNum(p.retries)),
        row("pv.delay", t("unit.ms", { n: fmtNum(p.retry_delay_ms) })),
        row("pv.timeout", t("unit.s", { n: fmtNum(p.timeout_s) })));
}

function renderPresets() {
    const grid = $("#presets-grid");
    grid.replaceChildren(...PRESETS.map((p) => h("article", { class: "preset-card", "data-preset": p.id },
        h("header", {},
            h("h4", { text: t(`preset.${p.id}.name`) }),
            h("span", { class: "preset-current", text: t("presets.current") })),
        h("p", { class: "preset-summary", text: t(`preset.${p.id}.summary`) }),
        presetValues(p),
        h("div", { class: "preset-desc" }, rich(t(`preset.${p.id}.desc`))),
        h("button", { type: "button", class: "btn", "data-apply": p.id, text: t("presets.apply") }))));
    markSettingsPreset();
}

function markSettingsPreset() {
    const m = matchPreset(SETTINGS_INPUTS);
    for (const c of $$(".preset-card")) c.classList.toggle("current", !!m && c.dataset.preset === m.id);
}

$("#presets-grid").addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-apply]");
    if (!b) return;
    const p = PRESETS.find((x) => x.id === b.dataset.apply);
    fillPreset(p, SETTINGS_INPUTS);
    markSettingsPreset();
    toast(t("toast.presetFilled", { name: t(`preset.${p.id}.name`) }), "ok", 5000);
    $("#settings-save").focus();
});

$(".settings-grid").addEventListener("input", markSettingsPreset);

function fillPresetSelect() {
    const sel = $("#worker-preset");
    const cur = sel.value;
    sel.replaceChildren(h("option", { value: "", text: t("preset.choose") }),
        ...PRESETS.map((p) => h("option", { value: p.id, text: `${t(`preset.${p.id}.name`)} — ${t(`preset.${p.id}.summary`)}` })));
    sel.value = cur;
}

$("#worker-preset").addEventListener("change", (ev) => {
    const p = PRESETS.find((x) => x.id === ev.target.value);
    if (p) fillPreset(p, WORKER_INPUTS);
});

for (const sel of Object.values(WORKER_INPUTS)) {
    $(sel).addEventListener("input", () => {
        const m = matchPreset(WORKER_INPUTS);
        $("#worker-preset").value = m ? m.id : "";
    });
}

/* -------------------------------------------------------------------------- */
/*  Worker editor modal                                                       */
/* -------------------------------------------------------------------------- */

const workerModal = $("#worker-modal");
$("#add-worker").addEventListener("click", () => openWorkerModal(null));
$("#add-worker-empty").addEventListener("click", () => openWorkerModal(null));
$$("[data-close]", workerModal).forEach((b) => b.addEventListener("click", () => workerModal.setAttribute("hidden", "")));

function openWorkerModal(w) {
    $("#worker-modal-title").textContent = w ? t("modal.edit", { name: w.name }) : t("modal.new");
    $("#worker-form-id").value = w ? w.id : "";
    $("#worker-name").value = w ? w.name : `worker-${state.workers.size + 1}`;

    const def = defaultConfig();
    const cfg = (w && w.config) || def;
    $("#worker-workers").value = cfg.workers ?? def.workers;
    $("#worker-conns").value = cfg.max_conns ?? def.max_conns;
    $("#worker-rate").value = cfg.rate_rps ?? 0;
    $("#worker-retries").value = cfg.retries ?? def.retries;
    $("#worker-retry-delay").value = nsToMs(cfg.retry_delay_ns ?? def.retry_delay_ns);
    $("#worker-timeout").value = nsToSec(cfg.timeout_ns ?? def.timeout_ns);
    $("#worker-ua").value = cfg.user_agent ?? "";
    $("#worker-trace").checked = !!cfg.trace;
    $("#worker-trace-bodies").value = cfg.trace_bodies || "anomalies";
    $("#worker-trace-bodies").disabled = !cfg.trace;
    const m = matchPreset(WORKER_INPUTS);
    $("#worker-preset").value = m ? m.id : "";

    workerModal.removeAttribute("hidden");
    setTimeout(() => $("#worker-name").focus(), 30);
}

function defaultConfig() {
    const s = state.settings || {};
    return {
        workers: s.default_workers || 50,
        max_conns: s.default_max_conns || 8,
        rate_rps: s.default_rate_rps || 0,
        retries: s.default_retries ?? 2,
        retry_delay_ns: (s.default_retry_delay_ms || 500) * 1_000_000,
        rl_wait_max_ns: 30_000_000_000,
        timeout_ns: (s.default_timeout_s || 15) * 1_000_000_000,
        read_limit: 16384,
        user_agent: "",
        insecure_tls: false,
    };
}

function nsToMs(ns) { return Math.round(Number(ns) / 1_000_000); }
function nsToSec(ns) { return Math.round(Number(ns) / 1_000_000_000); }

// The pages kept in the trace matter only when a trace is written.
$("#worker-trace").addEventListener("change", () => {
    $("#worker-trace-bodies").disabled = !$("#worker-trace").checked;
});

$("#worker-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const id = $("#worker-form-id").value;
    // The form shows only some fields. Start from the worker's current
    // config so the others (read_limit, insecure_tls, rl_wait_max, cache
    // settings) keep their values; a new worker gets them from the server.
    const cfg = id ? { ...(state.workers.get(id)?.config || {}) } : {};
    Object.assign(cfg, {
        workers: +$("#worker-workers").value || 1,
        max_conns: +$("#worker-conns").value || 1,
        rate_rps: +$("#worker-rate").value || 0,
        retries: +$("#worker-retries").value || 0,
        retry_delay_ns: (+$("#worker-retry-delay").value || 500) * 1_000_000,
        timeout_ns: (+$("#worker-timeout").value || 15) * 1_000_000_000,
        user_agent: $("#worker-ua").value.trim(),
        trace: $("#worker-trace").checked,
        trace_bodies: $("#worker-trace-bodies").value,
    });
    const body = { name: $("#worker-name").value.trim(), config: cfg };
    try {
        if (id) await api("PATCH", `/api/workers/${id}`, body);
        else await api("POST", "/api/workers", body);
        workerModal.setAttribute("hidden", "");
        toast(t(id ? "toast.updated" : "toast.created"), "ok");
        await loadWorkers();
    } catch (e) {
        toast(e.message, "error");
    }
});

/* -------------------------------------------------------------------------- */
/*  Details: input + results (modal, or the master–detail pane)               */
/* -------------------------------------------------------------------------- */

const detailsModal = $("#details-modal");
const detailsBody = $("#details-body");
let detailsCurrentId = null;
// detailsGen grows whenever the rows on screen are thrown away (another
// worker, a reopen, Clear): an answer asked for before that is dropped.
// detailsBusy keeps the 2 s poll from asking again while an answer is on
// its way; two answers for the same cursor appended the same rows twice.
let detailsGen = 0;
let detailsBusy = false;

function resetDetailsRows(id) {
    detailsGen++;
    detailsBusy = false;
    $("#details-results").replaceChildren();
    state.detailsResults.set(id, 0);
    state.detailsCounts.set(id, {});
    $("#details-counts").textContent = "";
}

$$("[data-close]", detailsModal).forEach((b) => b.addEventListener("click", () => {
    detailsModal.setAttribute("hidden", "");
    if (state.view !== "md") detailsCurrentId = null;
}));

// moveDetails puts the details body into slot, or back into the modal.
function moveDetails(slot) {
    const host = slot || $("#details-host");
    if (detailsBody.parentElement !== host) host.appendChild(detailsBody);
}

function detailsVisible() {
    if (!detailsCurrentId) return false;
    if (!detailsModal.hasAttribute("hidden")) return true;
    return state.view === "md" && state.mdSelected === detailsCurrentId &&
        activeTab() === "workers" && detailsBody.closest(".md-card") !== null;
}

$$("#details-filters .chip").forEach((c) => {
    c.addEventListener("click", () => {
        $$("#details-filters .chip").forEach((x) => x.classList.toggle("active", x === c));
        state.detailsFilter = c.dataset.filter;
        applyDetailsFilter();
    });
});

function applyDetailsFilter() {
    const f = state.detailsFilter;
    for (const row of $("#details-results").children) {
        row.style.display = (f === "all" || row.dataset.s === f) ? "" : "none";
    }
}

// openDetails shows a worker's input and results: in the modal, or
// inline in the master–detail pane.
async function openDetails(id, inline = false) {
    const w = state.workers.get(id);
    if (!w) return;
    const another = detailsCurrentId !== id;
    detailsCurrentId = id;
    if (!inline) {
        moveDetails(null);
        $("#details-title").textContent = t("details.title", { name: w.name });
    }
    if (another) {
        $("#details-textarea").value = "";
        $("#details-input-info").textContent = "";
    }
    resetDetailsRows(id);
    state.detailsFilter = "all";
    $$("#details-filters .chip").forEach((c) => c.classList.toggle("active", c.dataset.filter === "all"));
    $("#details-download").href = `/api/workers/${id}/results/download`;
    $("#details-trace").href = `/api/workers/${id}/trace`;
    if (!inline) detailsModal.removeAttribute("hidden");
    refreshServerFiles();
    await loadDetailsResults(id);
}

async function loadDetailsResults(id) {
    if (detailsBusy) return; // the answer on its way brings the rows; the next poll asks again
    const gen = detailsGen;
    detailsBusy = true;
    try {
        const data = await api("GET", `/api/workers/${id}/results?limit=500&after=${state.detailsResults.get(id) || 0}`);
        if (gen !== detailsGen || id !== detailsCurrentId) return; // the rows were reset meanwhile
        state.detailsCounts.set(id, data.counts || {});
        renderDetailsCounts(id);
        const rs = data.results || [];
        if (rs.length === 0) return;
        state.detailsResults.set(id, rs[rs.length - 1].id);
        const list = $("#details-results");
        list.append(...rs.map(buildResultRow));
        // Cap the rows on screen; the database keeps everything.
        const limit = (state.settings && state.settings.history_limit_max) || 500;
        while (list.children.length > limit) list.removeChild(list.firstChild);
        list.scrollTop = list.scrollHeight;
    } catch (e) {
        if (gen === detailsGen) toast(t("toast.loadResultsFailed", { error: e.message }), "error");
    } finally {
        if (gen === detailsGen) detailsBusy = false;
    }
}

function renderDetailsCounts(id) {
    const c = state.detailsCounts.get(id) || {};
    const total = Object.values(c).reduce((a, b) => a + b, 0);
    if (total === 0) {
        $("#details-counts").textContent = "";
        return;
    }
    const parts = STATUSES.filter((s) => c[s]).map((s) => `${statusLabel(s)} ${fmtNum(c[s])}`).join(", ");
    $("#details-counts").textContent = t("details.counts", { total: fmtNum(total), parts });
}

function buildResultRow(r) {
    // The tooltip: what the parser saw, then where the time went (older
    // results have no split).
    const tip = [];
    if (r.evidence) tip.push(r.evidence);
    if (r.took_ns) {
        let s = t("res.took", { time: fmtMs(r.took_ns) });
        if (r.net_ns || r.wait_ns) {
            s += " (" + t("res.split", { net: fmtMs(r.net_ns || 0), wait: fmtMs(r.wait_ns || 0) });
            if (r.work_ns) s += ", " + t("res.work", { work: fmtMs(r.work_ns) });
            s += ")";
        }
        if (r.attempts) s += ", " + tn("res.tries", r.attempts);
        tip.push(s);
    }
    const name = h("span", { class: "rname", title: tip.length ? tip.join("\n") : null }, "@" + r.username);
    if (r.cached) name.append(" ", h("span", { class: "muted", title: t("res.cache.hint"), text: t("res.cache") }));
    if (r.error) name.append(" ", h("span", { class: "muted", text: r.error }));
    const st = h("span", { class: "rstatus", text: statusLabel(r.status) });
    if (r.confidence) st.append(" ", h("span", { class: "muted", text: r.confidence + "%" }));
    const row = h("div", { class: "result-row", "data-s": r.status }, name, st);
    if (state.detailsFilter !== "all" && state.detailsFilter !== r.status) row.style.display = "none";
    return row;
}

// fmtSize prints a file size: "820 B", "12.4 KB", "3.1 MB".
function fmtSize(n) {
    if (n < 1024) return t("unit.b", { n: fmtNum(n) });
    if (n < 1048576) return t("unit.kb", { n: (n / 1024).toFixed(1) });
    return t("unit.mb", { n: (n / 1048576).toFixed(1) });
}

// Lists kept on the server (GET /api/lists): a worker loads one without
// an upload. The menu is filled whenever the details open.
async function refreshServerFiles() {
    const sel = $("#details-server-file");
    const hint = $("#details-server-hint");
    const keep = sel.value;
    let data;
    try { data = await api("GET", "/api/lists"); }
    catch (e) { data = { files: [], error: e.message }; }
    const files = (data && data.files) || [];
    const when = (s) => {
        try { return new Date(s).toLocaleString(I18N.lang, { dateStyle: "short", timeStyle: "short" }); }
        catch { return ""; }
    };
    sel.replaceChildren(...files.map((f) =>
        h("option", { value: f.name, text: `${f.name} — ${fmtSize(f.size)} · ${when(f.modified)}` })));
    if (files.some((f) => f.name === keep)) sel.value = keep;
    sel.disabled = files.length === 0;
    $("#details-load-server").disabled = files.length === 0;
    if (data && data.error) hint.textContent = t("details.serverError", { error: data.error });
    else if (files.length === 0) hint.textContent = t("details.serverEmpty", { dir: (data && data.dir) || "" });
    else if (data.truncated) hint.textContent = t("details.serverTruncated", { n: fmtNum(files.length) });
    else hint.textContent = "";
}

$("#details-refresh-server").addEventListener("click", refreshServerFiles);

$("#details-load-server").addEventListener("click", async () => {
    const id = detailsCurrentId;
    const name = $("#details-server-file").value;
    if (!id || !name) return;
    try {
        if (!(await confirmNewList(id))) return;
        const res = await api("POST", `/api/workers/${id}/input/file`, { name });
        $("#details-input-info").textContent =
            t("details.loadedServer", { file: name, accepted: fmtNum(res.accepted), rejected: fmtNum(res.rejected) });
        toast(tn("toast.loaded", res.accepted), "ok");
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
});

// confirmNewList asks before a new list replaces one that has results:
// the results of names that are not in the new list are deleted.
async function confirmNewList(id) {
    const n = await resultCount(id);
    return n === 0 || confirm(tn("confirm.newList", n));
}

$("#details-load-text").addEventListener("click", async () => {
    const id = detailsCurrentId;
    if (!id) return;
    try {
        if (!(await confirmNewList(id))) return;
        const res = await api("POST", `/api/workers/${id}/input`, { text: $("#details-textarea").value });
        $("#details-input-info").textContent =
            t("details.accepted", { accepted: fmtNum(res.accepted), rejected: fmtNum(res.rejected) });
        toast(tn("toast.loaded", res.accepted), "ok");
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
});

$("#details-file").addEventListener("change", async (ev) => {
    const id = detailsCurrentId;
    const f = ev.target.files[0];
    if (!id || !f) return;
    const fd = new FormData();
    fd.append("file", f);
    try {
        if (!(await confirmNewList(id))) return;
        const res = await api("POST", `/api/workers/${id}/input/upload`, fd);
        $("#details-input-info").textContent =
            t("details.uploaded", { file: f.name, accepted: fmtNum(res.accepted), rejected: fmtNum(res.rejected) });
        toast(tn("toast.uploaded", res.accepted), "ok");
        await loadWorkers();
    } catch (e) { toast(e.message, "error"); }
    finally { ev.target.value = ""; }
});

$("#details-clear").addEventListener("click", async () => {
    const id = detailsCurrentId;
    if (!id) return;
    if (!confirm(t("confirm.clear"))) return;
    try {
        await api("POST", `/api/workers/${id}/clear`);
        resetDetailsRows(id);
        toast(t("toast.cleared"), "ok");
    } catch (e) { toast(e.message, "error"); }
});

/* -------------------------------------------------------------------------- */
/*  Settings                                                                  */
/* -------------------------------------------------------------------------- */

async function loadSettings() {
    try {
        state.settings = await api("GET", "/api/settings");
        renderSettings();
        // The server theme applies only while this browser has none of its own.
        if (state.settings.theme && !storageGet(THEME_KEY)) {
            applyTheme(state.settings.theme, "server");
        }
    } catch (e) { toast(t("toast.loadSettingsFailed", { error: e.message }), "error"); }
}

function renderSettings() {
    const s = state.settings || {};
    $("#set-theme").value = s.theme || "dark";
    // "trace" was a level of its own; it means debug now.
    $("#set-log-level").value = s.log_level === "trace" ? "debug" : (s.log_level || "info");
    $("#set-default-workers").value = s.default_workers ?? 50;
    $("#set-default-conns").value = s.default_max_conns ?? 8;
    $("#set-default-rate").value = s.default_rate_rps ?? 0;
    $("#set-default-retries").value = s.default_retries ?? 2;
    $("#set-default-retry-delay").value = s.default_retry_delay_ms ?? 500;
    $("#set-default-timeout").value = s.default_timeout_s ?? 15;
    $("#set-history-limit").value = s.history_limit_max ?? 500;
    markSettingsPreset();
}

$("#settings-save").addEventListener("click", async () => {
    const body = {
        theme: $("#set-theme").value,
        log_level: $("#set-log-level").value,
        default_workers: +$("#set-default-workers").value || 50,
        default_max_conns: +$("#set-default-conns").value || 8,
        default_rate_rps: +$("#set-default-rate").value || 0,
        default_retries: +$("#set-default-retries").value || 0,
        default_retry_delay_ms: +$("#set-default-retry-delay").value || 500,
        default_timeout_s: +$("#set-default-timeout").value || 15,
        history_limit_max: +$("#set-history-limit").value || 500,
    };
    try {
        state.settings = await api("PUT", "/api/settings", body);
        // Save was pressed: this theme is wanted here too.
        applyTheme(state.settings.theme, "user");
        renderSettings();
        toast(t("toast.settingsSaved"), "ok");
    } catch (e) { toast(e.message, "error"); }
});

$("#settings-reset").addEventListener("click", () => loadSettings());

// The "About these settings" block: one card per field, in form order.
const ABOUT_FIELDS = ["theme", "log_level", "history_limit", "workers", "max_conns", "rate", "retries", "retry_delay", "timeout"];

function renderAbout() {
    $("#about-grid").replaceChildren(...ABOUT_FIELDS.map((f) => {
        const ex = t(`settings.about.${f}.example`);
        return h("article", { class: "about-card" },
            h("h4", { text: t(`settings.about.${f}.title`) }),
            h("div", { class: "about-body" }, rich(t(`settings.about.${f}.body`))),
            ex ? h("p", { class: "about-example" }, h("span", { text: t("about.example") }), " ", ex) : null);
    }));
}

/* -------------------------------------------------------------------------- */
/*  Help                                                                      */
/* -------------------------------------------------------------------------- */

const HELP_SECTIONS = ["start", "access", "workers", "views", "lists", "statuses", "results", "settings",
    "presets", "throttling", "logs", "console", "languages", "troubleshooting"];

function renderHelp() {
    const toc = $("#help-toc");
    const body = $("#help-body");
    toc.replaceChildren(h("h3", { text: t("help.contents") }),
        h("ol", {}, HELP_SECTIONS.map((s) => h("li", {},
            h("a", { href: "#help-" + s, "data-help": s, text: t(`help.${s}.title`) })))));
    body.replaceChildren(...HELP_SECTIONS.map((s) => {
        const sec = h("section", { class: "help-section", id: "help-" + s },
            h("h3", { text: t(`help.${s}.title`) }), rich(t(`help.${s}.body`)));
        if (s === "languages") sec.append(languagesHelp());
        return sec;
    }));
}

// languagesHelp adds the template download and the state of every
// language file on this server.
function languagesHelp() {
    const sourceLabel = { builtin: "help.lang.builtin", custom: "help.lang.custom", "builtin+custom": "help.lang.override" };
    return h("div", { class: "help-langs" },
        h("p", {}, h("a", { class: "btn", href: "/static/i18n/en.json", download: "en.json", text: t("help.lang.download") })),
        h("h4", { text: t("help.lang.installed") }),
        h("ul", {}, I18N.languages.map((l) => h("li", {},
            h("b", { text: l.name || l.code }), " ", h("code", { text: l.code }), " — ",
            t(sourceLabel[l.source] || "help.lang.custom"),
            l.error ? h("span", { class: "help-lang-error", text: " · " + t("help.lang.error", { error: l.error }) }) : null))));
}

$("#help-toc").addEventListener("click", (ev) => {
    const a = ev.target.closest("[data-help]");
    if (!a) return;
    ev.preventDefault();
    const sec = document.getElementById("help-" + a.dataset.help);
    if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
});

/* -------------------------------------------------------------------------- */
/*  Logs                                                                      */
/* -------------------------------------------------------------------------- */

let logStream = null;

function refreshLogsTopicFilter() {
    const sel = $("#logs-topic-filter");
    const current = sel.value;
    sel.replaceChildren(h("option", { value: "", text: t("logs.allTopics") }),
        ...Array.from(state.workers.values()).map((w) =>
            h("option", { value: w.id, text: `${w.name} (#${w.id.slice(0, 6)})` })));
    sel.value = current;
}

async function loadRecentLogs() {
    try {
        const topic = state.logsTopic;
        const url = "/api/logs?limit=200" + (topic ? `&topic=${encodeURIComponent(topic)}` : "");
        const entries = await api("GET", url);
        const view = $("#logs-view");
        view.replaceChildren(...(entries || []).map(buildLogEntry));
        view.scrollTop = view.scrollHeight;
    } catch (e) { toast(t("toast.logsFailed", { error: e.message }), "error"); }
}

function openLogStream() {
    if (logStream) logStream.close();
    const topic = state.logsTopic;
    const url = "/api/logs/stream" + (topic ? `?topic=${encodeURIComponent(topic)}` : "");
    logStream = new EventSource(url);
    logStream.addEventListener("log", (e) => {
        if (state.logsPaused) return;
        let entry;
        try { entry = JSON.parse(e.data); } catch { return; }
        const view = $("#logs-view");
        view.appendChild(buildLogEntry(entry));
        while (view.children.length > 2000) view.removeChild(view.firstChild);
        view.scrollTop = view.scrollHeight;
    });
}

function buildLogEntry(e) {
    return h("div", { class: "log-entry" },
        h("span", { class: "log-time", text: fmtClock(e.time) }),
        h("span", { class: "log-level " + String(e.level || ""), text: e.level }),
        h("span", { class: "log-topic", text: e.topic ? "#" + e.topic.slice(0, 6) : "" }),
        h("span", { class: "log-msg", text: e.message }));
}

function logsPauseLabel() {
    $("#logs-pause").textContent = t(state.logsPaused ? "logs.resume" : "logs.pause");
}

$("#logs-topic-filter").addEventListener("change", (ev) => {
    state.logsTopic = ev.target.value;
    loadRecentLogs();
    openLogStream();
});
$("#logs-clear").addEventListener("click", () => { $("#logs-view").replaceChildren(); });
$("#logs-pause").addEventListener("click", () => {
    state.logsPaused = !state.logsPaused;
    logsPauseLabel();
});

/* -------------------------------------------------------------------------- */
/*  Debug console                                                             */
/* -------------------------------------------------------------------------- */

function consoleLine(cls, text, pre) {
    const out = $("#console-output");
    out.appendChild(h("div", { class: "console-entry " + cls }, text, pre ? h("pre", { text: pre }) : null));
    out.scrollTop = out.scrollHeight;
}

$("#console-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const raw = $("#console-input").value.trim();
    if (!raw) return;
    consoleLine("request", "> " + raw);
    const parts = raw.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/);
    if (!parts) {
        consoleLine("fail", t("console.syntax"));
        return;
    }
    const [, method, url, jsonStr] = parts;
    let body;
    if (jsonStr) {
        try { body = JSON.parse(jsonStr); }
        catch (e) {
            consoleLine("fail", t("console.badJSON", { error: e.message }));
            return;
        }
    }
    try {
        const res = await api(method.toUpperCase(), url, body);
        consoleLine("ok", "200 OK", JSON.stringify(res, null, 2));
    } catch (e) {
        consoleLine("fail", t("console.error", { error: e.message }));
    }
    $("#console-input").value = "";
});

$("#console-clear").addEventListener("click", () => { $("#console-output").replaceChildren(); });

/* -------------------------------------------------------------------------- */
/*  Language changes                                                          */
/* -------------------------------------------------------------------------- */

// i18n.js redraws the static text; this redraws what the page built.
function redrawForLanguage() {
    fillLangSelect();
    logsPauseLabel();
    renderPresets();
    renderAbout();
    renderHelp();
    fillPresetSelect();
    refreshLogsTopicFilter();
    renderWorkers(true);
    if (detailsCurrentId && !detailsModal.hasAttribute("hidden")) {
        openDetails(detailsCurrentId);
    } else if (state.view === "md" && state.mdSelected) {
        openDetails(state.mdSelected, true);
    }
    if (!workerModal.hasAttribute("hidden")) {
        const id = $("#worker-form-id").value;
        const w = state.workers.get(id);
        $("#worker-modal-title").textContent = w ? t("modal.edit", { name: w.name }) : t("modal.new");
    }
}

/* -------------------------------------------------------------------------- */
/*  Boot                                                                      */
/* -------------------------------------------------------------------------- */

(async () => {
    await I18N.init();
    document.addEventListener("i18n:change", redrawForLanguage);
    fillLangSelect();
    logsPauseLabel();
    renderPresets();
    renderAbout();
    renderHelp();
    fillPresetSelect();
    if (location.hash.startsWith("#help-")) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    await loadSettings();
    await loadWorkers();
    await loadRecentLogs();
    openLogStream();
    refreshTitle();
    // Live updates (see pollWorkers): the workers every second, the
    // open details every two.
    setInterval(pollWorkers, 1000);
    setInterval(refreshTitle, 1500);
    setInterval(() => {
        if (detailsVisible()) loadDetailsResults(detailsCurrentId);
    }, 2000);
})();
