package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const fakeToken = "fake-unit-read-only"

func fixture(t *testing.T, handle http.HandlerFunc) string {
	t.Helper()
	s := httptest.NewServer(handle)
	t.Cleanup(s.Close)
	u, _ := url.Parse(s.URL)
	h := t.TempDir()
	dir := filepath.Join(h, "private")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("config.json", `{"publicUrl":"https://example.invalid","controlPort":`+u.Port()+`}`)
	write("cli-owner-token", "  "+fakeToken+"\n")
	return h
}
func invoke(home string, tty bool, args ...string) (int, string, string) {
	var out, diag bytes.Buffer
	code := run(append([]string{"--home", home}, args...), &out, &diag, tty)
	return code, out.String(), diag.String()
}
func fakeAPI(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("expected GET")
		}
		auth := r.Header.Get("Authorization")
		if r.URL.Path == "/api/health" {
			if auth != "" {
				t.Error("health received bearer")
			}
			fmt.Fprint(w, `{"status":"ok"}`)
			return
		}
		if auth != "Bearer "+fakeToken {
			t.Error("missing expected bearer")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/api/cli/status":
			fmt.Fprint(w, `{"version":"1.2.3","latest":"1.2.4","lastUpdate":"checked","questions":3,"confirmCards":2,"running":1,"agent":true,"discord":"off","ignored":"fake-hidden"}`)
		case "/api/cli/disk":
			if r.URL.Query().Get("path") != "/한 글&+#" || r.URL.Query().Get("top") != "1" {
				t.Error("disk query")
			}
			fmt.Fprint(w, `{"path":"/한 글&+#","volumes":[{"name":"ssd","used":4096,"total":8192}],"total":100,"partial":true,"folders":[{"name":"small","bytes":25},{"name":"big","bytes":75}]}`)
		case "/api/cli/metrics":
			fmt.Fprint(w, `{"sampledAt":100,"cpuPercent":12.5,"cores":4,"memory":{"used":1024,"total":2048},"disk":null,"network":{"receivedBytesPerSecond":1024,"sentBytesPerSecond":2048}}`)
		default:
			t.Error("unexpected route")
			w.WriteHeader(404)
		}
	}
}
func TestCommands(t *testing.T) {
	h := fixture(t, fakeAPI(t))
	for _, tc := range []struct {
		cmd         []string
		field, text string
	}{{[]string{"status"}, "questions", "열린 질문 3 · 확인 카드 2 · 실행 중 작업 1"}, {[]string{"disk", "/한 글&+#", "--top=1"}, "volumes", "█████████░░░  75.0%"}, {[]string{"metrics"}, "cpuPercent", "수신 1.0 KiB/s · 송신 2.0 KiB/s"}} {
		t.Run(tc.cmd[0], func(t *testing.T) {
			code, s, e := invoke(h, false, tc.cmd...)
			if code != 0 || e != "" || !strings.Contains(s, tc.text) || strings.Count(s, "\n") >= 20 || strings.Contains(s, "\x1b") {
				t.Fatalf("text: %q %q", s, e)
			}
			code, s, e = invoke(h, true, append(tc.cmd, "--json")...)
			var obj map[string]any
			if code != 0 || e != "" || json.Unmarshal([]byte(s), &obj) != nil || obj[tc.field] == nil || strings.Contains(s, "fake-") || strings.Contains(s, "small") {
				t.Errorf("json: %q %q", s, e)
			}
		})
	}
}
func TestBars(t *testing.T) {
	for _, tc := range []struct {
		n, total int64
		want     string
	}{{1, 0, "░░░░░░░░░░░░   0.0%"}, {1, 2, "██████░░░░░░  50.0%"}, {8, 1, "████████████ 100.0%"}, {-1, 10, "░░░░░░░░░░░░   0.0%"}} {
		if got := bar(tc.n, tc.total); got != tc.want {
			t.Error(got)
		}
	}
}
func TestFlagsAndLabels(t *testing.T) {
	for _, args := range [][]string{{}, {"oops"}, {"--json=yes", "metrics"}, {"metrics", "extra"}, {"status", "--top=2"}, {"disk", "--top", "51"}, {"disk", "--home"}} {
		if code, _, e := invoke("unused", false, args...); code != 2 || strings.Count(e, "\n") != 1 {
			t.Error(args)
		}
	}
	if label("x\n\x1b[2J") != "x��[2J" {
		t.Error("control character not escaped")
	}
}
func TestNoColor(t *testing.T) {
	h := fixture(t, fakeAPI(t))
	t.Setenv("NO_COLOR", "1")
	_, s, _ := invoke(h, true, "status")
	if strings.Contains(s, "\x1b") {
		t.Fatal("color with NO_COLOR")
	}
	os.Unsetenv("NO_COLOR")
	_, s, _ = invoke(h, true, "status")
	if !strings.Contains(s, "\x1b[") {
		t.Error("no terminal emphasis")
	}
}
func TestHomeAndConfig(t *testing.T) {
	h := fixture(t, fakeAPI(t))
	t.Setenv("AGENT_OS_HOME", h)
	if got, err := defaultHome(); got != h || err != nil {
		t.Fatal("home")
	}
	c, err := connect(h)
	if err != nil || c.token != fakeToken {
		t.Fatal("token not read")
	}
	name := filepath.Join(h, "private", "config.json")
	for _, v := range []string{`{"controlPort":0}`, `{"controlPort":65536}`, `[123]`, `{`} {
		os.WriteFile(name, []byte(v), 0600)
		if _, err = connect(h); err == nil {
			t.Fatal("bad config accepted")
		}
	}
	os.WriteFile(name, []byte(`{"vault":"/fake"}`), 0600)
	c, err = connect(h)
	if err != nil || c.base != "http://127.0.0.1:4310" {
		t.Error("default port")
	}
}
func TestUnsafeFiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
	h := fixture(t, func(http.ResponseWriter, *http.Request) { t.Error("request with unsafe file") })
	for _, name := range []string{"config.json", "cli-owner-token"} {
		p := filepath.Join(h, "private", name)
		os.Chmod(p, 0644)
		code, s, e := invoke(h, false, "metrics", "--json")
		if code != 1 || s != "" || !strings.Contains(e, "경고") || !strings.Contains(e, "0600") || strings.Contains(e, fakeToken) {
			t.Fatal("permission warning missing or leaking")
		}
		os.Chmod(p, 0600)
	}
	p := filepath.Join(h, "private", "cli-owner-token")
	if err := os.Rename(p, p+".real"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(p+".real", p); err != nil {
		t.Fatal(err)
	}
	if c, _, _ := invoke(h, false, "status"); c != 1 {
		t.Error("followed symlink")
	}
}
func TestServerErrors(t *testing.T) {
	for _, tc := range []struct {
		code int
		body string
	}{{401, fakeToken}, {500, "raw\nmessage"}, {200, "not json"}, {200, `{}`}, {200, `{"version":"` + fakeToken + `","questions":0,"confirmCards":0,"running":0}`}} {
		h := fixture(t, func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/health" {
				fmt.Fprint(w, `{"status":"ok"}`)
				return
			}
			w.WriteHeader(tc.code)
			fmt.Fprint(w, tc.body)
		})
		code, s, e := invoke(h, false, "status", "--json")
		if code != 1 || s != "" || strings.Count(e, "\n") != 1 || strings.Contains(e, fakeToken) || strings.Contains(e, "raw") {
			t.Fatal("unsafe error")
		}
	}
}
func TestRedirectAndRotation(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("followed redirect") }))
	defer target.Close()
	h := fixture(t, func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, 307) })
	if code, _, _ := invoke(h, false, "metrics"); code != 1 {
		t.Error("redirect accepted")
	}
	var dir string
	h = fixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer "+fakeToken {
			os.WriteFile(filepath.Join(dir, "cli-owner-token"), []byte("fake-new"), 0600)
			w.WriteHeader(401)
			return
		}
		if r.Header.Get("Authorization") != "Bearer fake-new" {
			t.Error("did not refresh")
		}
		fmt.Fprint(w, `{"cores":1,"memory":{"used":1,"total":1}}`)
	})
	dir = filepath.Join(h, "private")
	if code, _, e := invoke(h, false, "metrics"); code != 0 {
		t.Fatal(e)
	}
}

func TestMissingToken(t *testing.T) {
	h := fixture(t, func(http.ResponseWriter, *http.Request) { t.Error("request without token") })
	if err := os.Remove(filepath.Join(h, "private", "cli-owner-token")); err != nil {
		t.Fatal(err)
	}
	code, s, e := invoke(h, false, "status")
	if code != 1 || s != "" || strings.Count(e, "\n") != 1 || !strings.Contains(e, "토큰") {
		t.Fatal("missing token not diagnosed")
	}
}
func TestServiceRecordIdentity(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process records")
	}
	dir := filepath.Join(t.TempDir(), "private")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	pid := fmt.Sprint(os.Getpid())
	ps := func(field string) string {
		t.Helper()
		cmd := exec.Command("/bin/ps", "-p", pid, "-o", field+"=")
		cmd.Env = append(os.Environ(), "LC_ALL=C")
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	command := ps("command")
	for _, tc := range []struct{ started, want string }{{ps("lstart"), "실행 중"}, {"stale start", "중지"}} {
		b, err := json.Marshal(map[string]any{"pid": os.Getpid(), "started": tc.started, "command": command})
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(dir, "supervisor-process.json"), b, 0600); err != nil {
			t.Fatal(err)
		}
		if got := service(dir, "supervisor"); !strings.Contains(got, tc.want) {
			t.Errorf("got %q; want %q", got, tc.want)
		}
	}
}
