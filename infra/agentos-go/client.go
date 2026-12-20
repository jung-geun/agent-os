package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func defaultHome() (string, error) {
	if s, ok := os.LookupEnv("AGENT_OS_HOME"); ok {
		p, err := filepath.Abs(s)
		if err != nil {
			return "", errors.New("AgentOS 홈을 확인하지 못했습니다")
		}
		return p, nil
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return "", errors.New("사용자 홈을 확인하지 못했습니다")
	}
	if runtime.GOOS == "linux" {
		base := os.Getenv("XDG_DATA_HOME")
		if !filepath.IsAbs(base) {
			base = filepath.Join(h, ".local", "share")
		}
		return filepath.Join(base, "agentos"), nil
	}
	return filepath.Join(h, "Library", "Application Support", "AgentOS"), nil
}

// Never include paths supplied by the environment, file contents, or OS errors in diagnostics.
func privateRead(dir, name string) ([]byte, error) {
	d, err := os.Lstat(dir)
	if err != nil || !d.IsDir() || !safeMode(dir, d) {
		return nil, errors.New("경고: private 폴더의 소유자·권한(0700)을 확인하세요")
	}
	path := filepath.Join(dir, name)
	before, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, os.ErrNotExist
		}
		return nil, errors.New("설치 파일을 확인하지 못했습니다")
	}
	unsafe := fmt.Errorf("경고: %s 소유자·권한을 확인하세요 (0600 일반 파일 필요)", name)
	if !before.Mode().IsRegular() || !safeMode(path, before) {
		return nil, unsafe
	}
	f, err := openPrivate(path)
	if err != nil {
		return nil, unsafe
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) || !safeMode(path, after) {
		return nil, unsafe
	}
	b, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil || len(b) > 1<<20 {
		return nil, errors.New("설치 파일을 읽지 못했습니다")
	}
	return b, nil
}

type client struct {
	dir, base, token string
	secrets          []string
	http             *http.Client
}

func connect(home string) (*client, error) {
	dir := filepath.Join(home, "private")
	b, err := privateRead(dir, "config.json")
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("설정 파일이 없습니다. AgentOS 홈을 확인하세요")
	}
	if err != nil {
		return nil, err
	}
	cfg := struct {
		Port int `json:"controlPort"`
	}{4310}
	if len(bytes.TrimSpace(b)) == 0 || bytes.TrimSpace(b)[0] != '{' || json.Unmarshal(b, &cfg) != nil || cfg.Port < 1 || cfg.Port > 65535 {
		return nil, errors.New("설정 파일의 Control 포트를 확인하세요")
	}
	c := &client{dir: dir, base: "http://127.0.0.1:" + strconv.Itoa(cfg.Port), http: &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	return c, c.loadToken()
}
func (c *client) loadToken() error {
	b, err := privateRead(c.dir, "cli-owner-token")
	if errors.Is(err, os.ErrNotExist) {
		return errors.New("CLI 토큰이 없습니다. Control 실행 상태를 확인하세요")
	}
	if err != nil {
		return err
	}
	s := strings.TrimSpace(string(b))
	if s == "" || strings.IndexFunc(s, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return errors.New("CLI 토큰 파일 형식이 잘못되었습니다")
	}
	c.token = s
	c.secrets = append(c.secrets, s)
	return nil
}

var invalidResponse = errors.New("Control 요약 응답 형식이 잘못되었습니다")

func (c *client) get(path string, q url.Values, dest any) error {
	auth := strings.HasPrefix(path, "/api/cli/")
	u := c.base + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequest(http.MethodGet, u, nil)
		if err != nil {
			return errors.New("Control 요청을 만들지 못했습니다")
		}
		req.Header.Set("Accept", "application/json")
		if auth {
			req.Header.Set("Authorization", "Bearer "+c.token)
		}
		res, err := c.http.Do(req)
		if err != nil {
			return errors.New("Control이 응답하지 않습니다. 실행 상태와 포트를 확인하세요")
		}
		code := res.StatusCode
		if code != 200 {
			res.Body.Close()
			if code == 401 && auth && attempt == 0 {
				prev := c.token
				if err := c.loadToken(); err != nil {
					return err
				}
				if c.token != prev {
					continue
				}
			}
			if code == 404 {
				return errors.New("조회 경로나 대상을 찾지 못했습니다. Control 버전과 경로를 확인하세요 (HTTP 404)")
			}
			return fmt.Errorf("Control이 조회를 거절했습니다 (HTTP %d)", code)
		}
		b, err := io.ReadAll(io.LimitReader(res.Body, 1<<20+1))
		res.Body.Close()
		if err != nil || len(b) > 1<<20 {
			return invalidResponse
		}
		b = bytes.TrimSpace(b)
		if len(b) == 0 || b[0] != '{' || json.Unmarshal(b, dest) != nil {
			return invalidResponse
		}
		return nil
	}
	return invalidResponse
}
