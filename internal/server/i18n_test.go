package server

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/cyberanchor/frgmnt/internal/auth"
	"github.com/cyberanchor/frgmnt/internal/checker"
	"github.com/cyberanchor/frgmnt/internal/staticfs"
	"github.com/cyberanchor/frgmnt/internal/worker"
)

// realStatic returns the embedded web files, as the web mode serves them.
func realStatic(t *testing.T) fs.FS {
	t.Helper()
	sub, err := staticfs.Sub()
	if err != nil {
		t.Fatal(err)
	}
	return sub
}

// testStatic is a static bundle with two small languages and the real
// login page.
func testStatic(t *testing.T) fs.FS {
	t.Helper()
	login, err := fs.ReadFile(realStatic(t), "login.html")
	if err != nil {
		t.Fatal(err)
	}
	return fstest.MapFS{
		"login.html": {Data: login},
		"i18n/en.json": {Data: []byte(`{"_meta":{"name":"English"},"login.label":"Access token",
			"login.submit":"Enter","login.failed":"Bad token.","login.language":"Language",
			"tab.workers":"Workers","only.en":"English only"}`)},
		"i18n/ru.json": {Data: []byte(`{"_meta":{"name":"Русский"},"login.label":"Токен доступа",
			"login.submit":"Войти","login.failed":"Токен не подходит.","tab.workers":"Воркеры"}`)},
	}
}

// i18nServer is a test server with testStatic, langDir for custom files
// ("" = none) and, with withAuth, access tokens (the login page needs them).
func i18nServer(t *testing.T, langDir string, withAuth bool) *Server {
	t.Helper()
	var keeper *auth.Keeper
	if withAuth {
		k, _, err := auth.Open(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		keeper = k
	}
	s, _ := newTestServerWith(t, func(o *Options) {
		o.StaticFS = testStatic(t)
		o.LangDir = langDir
		o.Auth = keeper
	})
	return s
}

func writeLangFiles(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func listLangs(t *testing.T, s *Server) map[string]langInfo {
	t.Helper()
	rec := do(t, s, "GET", "/api/i18n", "", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/i18n: %d %s", rec.Code, rec.Body.String())
	}
	var v struct{ Languages []langInfo }
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	out := map[string]langInfo{}
	for _, li := range v.Languages {
		out[li.Code] = li
	}
	return out
}

type langReply struct {
	Code, Name string
	Strings    map[string]string
}

func getLang(t *testing.T, s *Server, code string) (int, langReply) {
	t.Helper()
	rec := do(t, s, "GET", "/api/i18n/"+code, "", "", nil)
	var v langReply
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
	}
	return rec.Code, v
}

func TestI18nBuiltinLanguages(t *testing.T) {
	s := i18nServer(t, "", false)
	langs := listLangs(t, s)
	if len(langs) != 2 || langs["en"].Name != "English" || langs["ru"].Name != "Русский" ||
		langs["en"].Source != "builtin" || langs["ru"].Source != "builtin" {
		t.Fatalf("languages = %+v", langs)
	}
	code, ru := getLang(t, s, "ru")
	if code != http.StatusOK || ru.Name != "Русский" || ru.Strings["tab.workers"] != "Воркеры" {
		t.Fatalf("GET /api/i18n/ru: %d %+v", code, ru)
	}
	if _, ok := ru.Strings["_meta"]; ok {
		t.Error(`"_meta" was served as a string`)
	}
	if _, ok := ru.Strings["only.en"]; ok {
		t.Error("ru got a key it does not have; the page fills those from English")
	}
}

// A language can be added as <data>/i18n/<code>.json, without a rebuild.
func TestI18nCustomLanguage(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{
		"de.json": `{"_meta":{"name":"Deutsch"},"tab.workers":"Arbeiter"}`,
	})
	s := i18nServer(t, dir, false)
	if de := listLangs(t, s)["de"]; de.Name != "Deutsch" || de.Source != "custom" || de.Error != "" {
		t.Fatalf("de = %+v", de)
	}
	code, de := getLang(t, s, "de")
	if code != http.StatusOK || len(de.Strings) != 1 || de.Strings["tab.workers"] != "Arbeiter" {
		t.Fatalf("GET /api/i18n/de: %d %+v", code, de)
	}

	// Files are read on every request: a new one shows up without a restart.
	if err := os.WriteFile(filepath.Join(dir, "pt-br.json"), []byte(`{"tab.workers":"Trabalhadores"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if pt := listLangs(t, s)["pt-br"]; pt.Source != "custom" || pt.Name != "pt-br" {
		t.Errorf("pt-br added at run time = %+v", pt)
	}
}

// A custom file named like a built-in language overrides its strings,
// key by key.
func TestI18nCustomFileOverridesBuiltin(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{"ru.json": `{"tab.workers":"Работники"}`})
	s := i18nServer(t, dir, false)
	if ru := listLangs(t, s)["ru"]; ru.Source != "builtin+custom" || ru.Name != "Русский" {
		t.Fatalf("ru = %+v", ru)
	}
	_, ru := getLang(t, s, "ru")
	if ru.Strings["tab.workers"] != "Работники" || ru.Strings["login.submit"] != "Войти" {
		t.Errorf("ru strings = %+v", ru.Strings)
	}
}

// A file that cannot be used is listed with the reason, and never breaks
// the built-in languages.
func TestI18nBrokenFilesAreReported(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{
		"DE.json":   `{"tab.workers":"Arbeiter"}`,
		"xx.json":   `[1, 2]`,
		"yy.json":   `{"tab.workers": 1}`,
		"zz.json":   `{"a":"` + strings.Repeat("x", maxLangBytes) + `"}`,
		"ru.json":   `{broken`,
		"notes.txt": "not a translation",
	})
	if err := os.Mkdir(filepath.Join(dir, "dd.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := i18nServer(t, dir, false)
	langs := listLangs(t, s)
	for code, want := range map[string]string{
		"DE.json": "lower case", "xx": "not a JSON object", "yy": `"tab.workers" is not a string`, "zz": "larger than",
	} {
		if li := langs[code]; !strings.Contains(li.Error, want) {
			t.Errorf("%s: error %q, want it to mention %q", code, li.Error, want)
		}
	}
	for _, code := range []string{"notes", "notes.txt", "dd", "dd.json"} {
		if li, ok := langs[code]; ok {
			t.Errorf("%s listed: %+v", code, li)
		}
	}
	if ru := langs["ru"]; ru.Source != "builtin" || ru.Error == "" {
		t.Errorf("ru with a broken custom file = %+v, want builtin with an error", ru)
	}
	if code, ru := getLang(t, s, "ru"); code != http.StatusOK || ru.Strings["tab.workers"] != "Воркеры" {
		t.Errorf("ru with a broken custom file: %d %+v, want the built-in strings", code, ru)
	}
	for _, code := range []string{"xx", "yy", "zz"} {
		if got, _ := getLang(t, s, code); got != http.StatusUnprocessableEntity {
			t.Errorf("GET /api/i18n/%s: %d, want 422", code, got)
		}
	}
}

func TestI18nRejectsBadCodes(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "i18n")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "secret.json"), []byte(`{"a":"secret"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	s := i18nServer(t, dir, false)
	for _, code := range []string{"EN", "en.json", "e", "toolongcodexyz", "en_US", "..%2fsecret", "nope"} {
		rec := do(t, s, "GET", "/api/i18n/"+code, "", "", nil)
		if rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), `"a":"secret"`) {
			t.Errorf("GET /api/i18n/%s: %d %s", code, rec.Code, rec.Body.String())
		}
	}
	if rec := do(t, s, "POST", "/api/i18n/en", "application/json", "{}", nil); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /api/i18n/en: %d, want 405", rec.Code)
	}
}

func TestI18nNeedsToken(t *testing.T) {
	s := i18nServer(t, "", true)
	for _, path := range []string{"/api/i18n", "/api/i18n/en"} {
		if rec := do(t, s, "GET", path, "", "", nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("GET %s without a token: %d, want 401", path, rec.Code)
		}
	}
}

// The login page is translated on the server, without a script, and no
// longer tells a visitor how tokens are made.
func TestLoginPageLanguage(t *testing.T) {
	s := i18nServer(t, "", true)
	page := func(path string, hdr map[string]string) (string, *http.Response) {
		t.Helper()
		rec := do(t, s, "GET", path, "", "", hdr)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: %d", path, rec.Code)
		}
		return rec.Body.String(), rec.Result()
	}

	body, _ := page("/login", nil)
	for _, want := range []string{`<html lang="en">`, "<title>frgmnt</title>", ">Access token<", ">Enter<",
		`aria-label="Language"`, `<span aria-current="true">English</span>`, `<a href="/login?lang=ru" hreflang="ru">Русский</a>`} {
		if !strings.Contains(body, want) {
			t.Errorf("English login page lacks %s", want)
		}
	}
	for _, gone := range []string{"This panel needs", "frgmnt token", "<script", "{{", "fragment_checker"} {
		if strings.Contains(body, gone) {
			t.Errorf("login page contains %q", gone)
		}
	}

	body, _ = page("/login", map[string]string{"Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8"})
	if !strings.Contains(body, `<html lang="ru">`) || !strings.Contains(body, ">Токен доступа<") || !strings.Contains(body, ">Войти<") {
		t.Errorf("Accept-Language ru did not give the Russian page")
	}
	// A key the language lacks comes from English.
	if !strings.Contains(body, `aria-label="Language"`) {
		t.Errorf("missing Russian key was not filled from English")
	}

	body, res := page("/login?lang=ru", map[string]string{"Accept-Language": "en"})
	var langSet string
	for _, c := range res.Cookies() {
		if c.Name == langCookie {
			langSet = c.Value
		}
	}
	if langSet != "ru" || !strings.Contains(body, ">Войти<") {
		t.Errorf("?lang=ru: cookie %q, Russian page %v", langSet, strings.Contains(body, ">Войти<"))
	}

	body, _ = page("/login?failed=1", map[string]string{"Cookie": langCookie + "=ru", "Accept-Language": "en"})
	if !strings.Contains(body, `<div class="error" role="alert">Токен не подходит.</div>`) {
		t.Errorf("failed login in Russian: no translated error in %s", body)
	}

	body, res = page("/login?lang=xx", map[string]string{"Cookie": langCookie + "=../../etc"})
	if !strings.Contains(body, `<html lang="en">`) || len(res.Cookies()) != 0 {
		t.Errorf("unknown ?lang and a bad cookie: page not English or a cookie was set (%v)", res.Cookies())
	}
}

// Language names come from custom files and are escaped on the login page.
func TestLoginPageEscapesLanguageNames(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{
		"de.json": `{"_meta":{"name":"<script>alert(1)</script>"},"login.submit":"<b>Los</b>"}`,
	})
	s := i18nServer(t, dir, true)
	rec := do(t, s, "GET", "/login?lang=de", "", "", nil)
	body := rec.Body.String()
	if strings.Contains(body, "<script>") || strings.Contains(body, "<b>Los") {
		t.Fatalf("markup from a translation file reached the page: %s", body)
	}
	if !strings.Contains(body, "&lt;script&gt;alert(1)&lt;/script&gt;") || !strings.Contains(body, "&lt;b&gt;Los&lt;/b&gt;") {
		t.Errorf("escaped name or string missing: %s", body)
	}
}

// A logged-in visitor of /login?lang=ru is sent to the panel, and the
// language is kept for it.
func TestLoginLangWhileLoggedIn(t *testing.T) {
	keeper, _, err := auth.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s, _ := newTestServerWith(t, func(o *Options) { o.Auth = keeper; o.StaticFS = testStatic(t) })
	good, _, _ := keeper.Issue("laptop", time.Hour)
	rec := do(t, s, "GET", "/login?lang=ru", "", "", map[string]string{"Cookie": cookieName + "=" + good})
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/" {
		t.Fatalf("logged in: %d -> %q", rec.Code, rec.Header().Get("Location"))
	}
	if !strings.Contains(rec.Header().Get("Set-Cookie"), langCookie+"=ru") {
		t.Errorf("language cookie not set: %q", rec.Header().Get("Set-Cookie"))
	}
}

// placeholderRE finds the {name} placeholders of a string.
var placeholderRE = regexp.MustCompile(`\{[a-zA-Z_]+\}`)

func placeholders(s string) string {
	p := placeholderRE.FindAllString(s, -1)
	sort.Strings(p)
	return strings.Join(slices.Compact(p), " ")
}

// Every built-in translation has every English key (plural forms may
// differ), no empty string, and the same {placeholders}.
func TestBuiltinTranslationsComplete(t *testing.T) {
	static := realStatic(t)
	read := func(code string) *langFile {
		t.Helper()
		data, err := fs.ReadFile(static, "i18n/"+code+".json")
		if err != nil {
			t.Fatal(err)
		}
		lf, err := parseLang(data)
		if err != nil {
			t.Fatalf("%s.json: %v", code, err)
		}
		return lf
	}
	en := read("en")
	if en.name == "" {
		t.Error(`en.json has no "_meta" name`)
	}
	pluralForm := regexp.MustCompile(`\.(zero|one|two|few|many|other)$`)
	names, _ := fs.Glob(static, "i18n/*.json")
	if len(names) < 2 {
		t.Fatalf("built-in languages: %v", names)
	}
	for _, n := range names {
		code := strings.TrimSuffix(filepath.Base(n), ".json")
		if code == "en" {
			continue
		}
		lf := read(code)
		if lf.name == "" {
			t.Errorf(`%s.json has no "_meta" name`, code)
		}
		for k, v := range en.strings {
			if pluralForm.MatchString(k) {
				continue // checked below through the "other" form
			}
			got, ok := lf.strings[k]
			switch {
			case !ok:
				t.Errorf("%s.json lacks %q", code, k)
			case strings.TrimSpace(got) == "" && strings.TrimSpace(v) != "":
				t.Errorf("%s.json: %q is empty", code, k)
			case placeholders(got) != placeholders(v):
				t.Errorf("%s.json: %q has placeholders %q, English has %q", code, k, placeholders(got), placeholders(v))
			}
		}
		for k, v := range en.strings {
			if !strings.HasSuffix(k, ".other") {
				continue
			}
			base := strings.TrimSuffix(k, ".other")
			got, ok := lf.strings[k]
			if !ok {
				t.Errorf("%s.json lacks the plural form %q", code, k)
				continue
			}
			if placeholders(got) != placeholders(v) {
				t.Errorf("%s.json: %q has placeholders %q, English has %q", code, k, placeholders(got), placeholders(v))
			}
			for lk, lv := range lf.strings {
				if strings.HasPrefix(lk, base+".") && pluralForm.MatchString(lk) && placeholders(lv) != placeholders(v) {
					t.Errorf("%s.json: %q has placeholders %q, English %q has %q", code, lk, placeholders(lv), k, placeholders(v))
				}
			}
		}
		for k := range lf.strings {
			if _, ok := en.strings[k]; ok {
				continue
			}
			if m := pluralForm.FindString(k); m != "" {
				if _, ok := en.strings[strings.TrimSuffix(k, m)+".other"]; ok {
					continue // a plural form English does not need
				}
			}
			t.Errorf("%s.json has %q, which English does not have", code, k)
		}
	}
}

// keyLiteralRE finds string literals in app.js that look like translation
// keys: t("tab.workers"), labels in tables, ternaries and maps alike.
var keyLiteralRE = regexp.MustCompile(`"((?:about|act|btn|cfg|col|confirm|console|details|error|field|help|logs|md|modal|opt|preset|presets|pv|res|set|settings|stat|status|tab|toast|top|unit|view|workers|wstatus)\.[a-zA-Z0-9_.]+)"`)

// listLiteral reads a constant array of app.js, e.g. HELP_SECTIONS.
func listLiteral(t *testing.T, js, name string) []string {
	t.Helper()
	m := regexp.MustCompile(`(?s)const ` + name + ` = \[(.*?)\];`).FindStringSubmatch(js)
	if m == nil {
		t.Fatalf("app.js has no %s", name)
	}
	var out []string
	for _, q := range regexp.MustCompile(`"([a-z_]+)"`).FindAllStringSubmatch(m[1], -1) {
		out = append(out, q[1])
	}
	return out
}

// Every key the page uses has an English string: the static ones in
// index.html, the literal ones in the scripts and the families the code
// builds from data (statuses, presets, setting and help sections).
func TestUIKeysHaveEnglishStrings(t *testing.T) {
	static := realStatic(t)
	data, err := fs.ReadFile(static, "i18n/en.json")
	if err != nil {
		t.Fatal(err)
	}
	en, err := parseLang(data)
	if err != nil {
		t.Fatal(err)
	}
	known := func(key string) bool {
		if _, ok := en.strings[key]; ok {
			return true
		}
		_, one := en.strings[key+".one"]
		_, other := en.strings[key+".other"]
		return one && other // a plural key, used with tn()
	}
	need := map[string]string{} // key -> where it is used
	html, err := fs.ReadFile(static, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range regexp.MustCompile(`data-i18n(?:-title|-placeholder|-aria)?="([^"]+)"`).FindAllStringSubmatch(string(html), -1) {
		need[m[1]] = "index.html"
	}
	var js string
	for _, f := range []string{"app.js", "i18n.js"} {
		b, err := fs.ReadFile(static, f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range keyLiteralRE.FindAllStringSubmatch(string(b), -1) {
			need[m[1]] = f
		}
		if f == "app.js" {
			js = string(b)
		}
	}
	for _, s := range checker.AllStatuses {
		need["status."+string(s)] = "checker.AllStatuses"
	}
	for _, s := range []worker.Status{worker.StatusIdle, worker.StatusReady, worker.StatusRunning,
		worker.StatusPaused, worker.StatusDone, worker.StatusError} {
		need["wstatus."+string(s)] = "worker statuses"
	}
	for _, k := range listLiteral(t, js, "STAT_KEYS") {
		need["stat."+k] = "STAT_KEYS"
	}
	for _, m := range regexp.MustCompile(`\{ id: "([a-z]+)"`).FindAllStringSubmatch(js, -1) {
		for _, part := range []string{"name", "summary", "desc"} {
			need["preset."+m[1]+"."+part] = "PRESETS"
		}
	}
	for _, f := range listLiteral(t, js, "ABOUT_FIELDS") {
		for _, part := range []string{"title", "body", "example"} {
			need["settings.about."+f+"."+part] = "ABOUT_FIELDS"
		}
	}
	for _, s := range listLiteral(t, js, "HELP_SECTIONS") {
		need["help."+s+".title"] = "HELP_SECTIONS"
		need["help."+s+".body"] = "HELP_SECTIONS"
	}
	if len(need) < 150 {
		t.Fatalf("found only %d keys in use; the patterns of this test no longer match the code", len(need))
	}
	for key, where := range need {
		if !known(key) {
			t.Errorf("%s uses %q, which en.json does not have", where, key)
		}
	}
}

// The built-in strings are parsed once and shared: an override from a
// custom file must not stick to them once the file is gone.
func TestI18nOverrideDoesNotStick(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{"ru.json": `{"tab.workers":"Работники"}`})
	s := i18nServer(t, dir, false)
	if _, ru := getLang(t, s, "ru"); ru.Strings["tab.workers"] != "Работники" {
		t.Fatalf("override not served: %q", ru.Strings["tab.workers"])
	}
	if err := os.Remove(filepath.Join(dir, "ru.json")); err != nil {
		t.Fatal(err)
	}
	if _, ru := getLang(t, s, "ru"); ru.Strings["tab.workers"] != "Воркеры" {
		t.Errorf("after the file was removed: %q, want the built-in Воркеры", ru.Strings["tab.workers"])
	}
}

// A broken file that overrides a built-in language is logged once, not on
// every request: the login page and every panel load ask for the strings.
func TestI18nBrokenOverrideLoggedOnce(t *testing.T) {
	dir := writeLangFiles(t, map[string]string{"ru.json": `{broken`})
	s := i18nServer(t, dir, false)
	for i := 0; i < 3; i++ {
		if code, _ := getLang(t, s, "ru"); code != http.StatusOK {
			t.Fatalf("GET /api/i18n/ru: %d", code)
		}
	}
	rec := do(t, s, "GET", "/api/logs?limit=500", "", "", nil)
	if n := strings.Count(rec.Body.String(), "ru.json not used"); n != 1 {
		t.Errorf("the broken ru.json was logged %d times, want 1", n)
	}
}
