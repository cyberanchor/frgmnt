/* ============================================================================
 * frgmnt — translations of the web panel (server side: internal/server/i18n.go)
 *
 * The strings of a language come from GET /api/i18n/<code>; English is
 * loaded as well and fills every key the language lacks. Static text in the
 * HTML carries data-i18n="key" (the text), data-i18n-title,
 * data-i18n-placeholder or data-i18n-aria (aria-label); code calls
 * t("key", {name: value}) and, for counts, tn("key", n, {...}), which picks
 * "key.one", "key.few", "key.many" or "key.other" by Intl.PluralRules.
 * Strings are always inserted as text, never as HTML, so a translation file
 * cannot add markup or scripts.
 *
 * The chosen language is kept in the frgmnt_lang cookie, which the login
 * page reads too. The strings are cached in localStorage, so a reload
 * shows the right language at once and the server's answer refreshes it.
 * ========================================================================== */
"use strict";

const I18N = (() => {
    const COOKIE = "frgmnt_lang";
    const CODE_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;
    const CACHE = "frgmnt.i18n.";
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const enRules = new Intl.PluralRules("en");

    let lang = "en";
    let english = {};
    let strings = {};
    let rules = enRules;
    let languages = [];

    function cookieLang() {
        const m = document.cookie.match(/(?:^|;\s*)frgmnt_lang=([^;]*)/);
        let v = "";
        try { v = m ? decodeURIComponent(m[1]) : ""; } catch {}
        return CODE_RE.test(v) ? v : "";
    }

    function setCookie(code) {
        document.cookie = `${COOKIE}=${code}; Path=/; Max-Age=31536000; SameSite=Lax` +
            (location.protocol === "https:" ? "; Secure" : "");
    }

    // browserLang returns the first of the browser's languages that is
    // usable, trying "pt-br" before "pt".
    function browserLang(usable) {
        const tags = (navigator.languages && navigator.languages.length)
            ? navigator.languages : [navigator.language || "en"];
        for (const raw of tags) {
            const tag = String(raw).toLowerCase();
            if (usable(tag)) return tag;
            const primary = tag.split("-")[0];
            if (usable(primary)) return primary;
        }
        return "en";
    }

    function cacheGet(code) {
        try {
            const v = localStorage.getItem(CACHE + code);
            return v ? JSON.parse(v) : null;
        } catch { return null; }
    }
    function cachePut(code, v) {
        try { localStorage.setItem(CACHE + code, JSON.stringify(v)); } catch {}
    }

    function fmtNum(n) {
        try { return new Intl.NumberFormat(lang).format(n); } catch { return String(n); }
    }

    // fill puts the values into the {placeholders}; unknown ones stay.
    function fill(s, vars) {
        if (!vars) return s;
        return s.replace(/\{([a-zA-Z_]+)\}/g, (m, k) => (own(vars, k) ? String(vars[k]) : m));
    }

    function lookup(key) {
        if (own(strings, key)) return strings[key];
        if (own(english, key)) return english[key];
        return undefined;
    }

    // t returns the string of key, or the key itself when no language has
    // it (so a missing string is visible instead of blank).
    function t(key, vars) {
        const s = lookup(key);
        return s === undefined ? key : fill(s, vars);
    }

    function has(key) { return lookup(key) !== undefined; }

    // tn is t for a count: {n} is the formatted number.
    function tn(key, n, vars) {
        const all = Object.assign({ n: fmtNum(n) }, vars);
        const form = `${key}.${rules.select(n)}`;
        let s;
        if (own(strings, form)) s = strings[form];
        else if (own(strings, key + ".other")) s = strings[key + ".other"];
        else s = english[`${key}.${enRules.select(n)}`] ?? english[key + ".other"];
        return s === undefined ? key : fill(s, all);
    }

    function apply(root = document) {
        for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
        for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
        for (const el of root.querySelectorAll("[data-i18n-placeholder]")) el.placeholder = t(el.dataset.i18nPlaceholder);
        for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
    }

    function use(code, en, mine) {
        lang = code;
        english = en || {};
        strings = code === "en" ? english : (mine || {});
        try { rules = new Intl.PluralRules(code); } catch { rules = enRules; }
        document.documentElement.lang = code;
    }

    async function fetchJSON(url) {
        const res = await fetch(url, { headers: { Accept: "application/json" } });
        if (res.status === 401) {
            location.href = "/login";
            throw new Error("access token required");
        }
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
        return data;
    }

    async function load(code) {
        const v = await fetchJSON("/api/i18n/" + encodeURIComponent(code));
        const s = (v && v.strings) || {};
        cachePut(code, s);
        return s;
    }

    // Paint the cached strings at once, before the server answers.
    (function early() {
        const code = cookieLang() || "en";
        const en = cacheGet("en");
        const mine = code === "en" ? en : cacheGet(code);
        if (!en || !mine) return;
        use(code, en, mine);
        apply();
    })();

    function usable(code) {
        return languages.some((l) => l.code === code && !(l.error && l.source === "custom"));
    }

    // setLang loads a language and redraws the static text; the page
    // listens for "i18n:change" to redraw what it built itself. A language
    // that cannot be loaded falls back to English; the result says which
    // language is in use.
    async function setLang(code, remember = true) {
        let en;
        try { en = await load("en"); } catch { en = cacheGet("en") || english; }
        let mine = null;
        if (code !== "en") {
            try { mine = await load(code); } catch { mine = null; }
            if (!mine) code = "en";
        }
        use(code, en, mine);
        if (remember) setCookie(code);
        apply();
        document.dispatchEvent(new CustomEvent("i18n:change", { detail: { lang: code } }));
        return code;
    }

    async function init() {
        try {
            const v = await fetchJSON("/api/i18n");
            languages = (v && v.languages) || [];
        } catch {
            languages = [];
        }
        if (!languages.some((l) => l.code === "en")) {
            languages.unshift({ code: "en", name: "English", source: "builtin" });
        }
        let code = cookieLang();
        if (!code || !usable(code)) code = browserLang(usable);
        return setLang(code, false);
    }

    return {
        t, tn, has, apply, init, setLang, fmtNum, usable,
        get lang() { return lang; },
        get languages() { return languages.slice(); },
    };
})();

const t = I18N.t;
const tn = I18N.tn;
