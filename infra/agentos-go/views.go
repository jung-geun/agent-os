package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// ps matches the process record written by scripts/services.ts; a recycled PID is not a live service.
func service(dir, name string) string {
	b, err := privateRead(dir, name+"-process.json")
	if errors.Is(err, os.ErrNotExist) {
		return "기록 없음"
	}
	var rec struct {
		PID              int
		Started, Command string
	}
	if err != nil || json.Unmarshal(b, &rec) != nil || rec.PID <= 0 || rec.Started == "" || rec.Command == "" || runtime.GOOS == "windows" {
		return "확인 못 함"
	}
	pid := strconv.Itoa(rec.PID)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/ps", "-p", pid, "-o", "lstart=", "-o", "command=")
	cmd.Env = append(os.Environ(), "LANG=C", "LC_ALL=C")
	b, err = cmd.Output()
	if err != nil {
		var e *exec.ExitError
		if errors.As(err, &e) && e.ExitCode() == 1 {
			return "중지"
		}
		return "확인 못 함"
	}
	row := strings.TrimSpace(string(b))
	parts := strings.Fields(row)
	if len(parts) < 6 {
		return "확인 못 함"
	}
	started := strings.Join(parts[:5], " ")
	command := row
	for range 5 {
		_, tail, ok := strings.Cut(command, " ")
		if !ok {
			return "확인 못 함"
		}
		command = strings.TrimLeft(tail, " ")
	}
	if strings.HasPrefix(rec.Started, "boot+") {
		stat, err := os.ReadFile(filepath.Join("/proc", pid, "stat"))
		if err != nil {
			return "확인 못 함"
		}
		_, tail, ok := strings.Cut(string(stat)[strings.LastIndex(string(stat), ")")+1:], " ")
		fields := strings.Fields(tail)
		if !ok || len(fields) < 20 {
			return "확인 못 함"
		}
		started = "boot+" + fields[19]
	}
	if started != strings.Join(strings.Fields(rec.Started), " ") || command != rec.Command {
		return "중지"
	}
	return "실행 중 (pid " + pid + ")"
}

type statusView struct {
	Model        *string `json:"model"`
	Memory       string  `json:"memory"`
	Edition      string  `json:"edition"`
	Version      string  `json:"version"`
	Latest       *string `json:"latest"`
	LastUpdate   *string `json:"lastUpdate"`
	Questions    int     `json:"questions"`
	ConfirmCards int     `json:"confirmCards"`
	Running      int     `json:"running"`
	Agent        bool    `json:"agent"`
	Discord      string  `json:"discord"`
	Control      string  `json:"control"`
	Supervisor   string  `json:"supervisor"`
	Bridge       string  `json:"hostBridge"`
}

func status(c *client) (view, error) {
	var h struct{ Status string }
	if err := c.get("/api/health", nil, &h); err != nil {
		return nil, err
	}
	if h.Status != "ok" {
		return nil, invalidResponse
	}
	v := statusView{Questions: -1, ConfirmCards: -1, Running: -1}
	if err := c.get("/api/cli/status", nil, &v); err != nil {
		return nil, err
	}
	if v.Version == "" || v.Questions < 0 || v.ConfirmCards < 0 || v.Running < 0 {
		return nil, invalidResponse
	}
	v.Control = "정상"
	v.Supervisor = service(c.dir, "supervisor")
	v.Bridge = service(c.dir, "host-bridge")
	return v, nil
}
func (s statusView) text() string {
	latest, last := "아직 확인 안 함", "기록 없음"
	if s.Latest != nil {
		latest = label(*s.Latest)
	}
	if s.LastUpdate != nil {
		last = label(*s.LastUpdate)
	}
	agent := "꺼짐"
	if s.Agent {
		agent = "켜짐"
	}
	model := "선택 안 됨"
	if s.Model != nil {
		model = label(*s.Model)
	}
	return fmt.Sprintf("AgentOS %s · %s\nControl       %s\nsupervisor    %s\nhost-bridge   %s\n최신 릴리스   %s · 마지막 업데이트: %s\n에이전트      %s · Discord: %s\n모델          %s · 기억 저장소: %s\n열린 질문 %d · 확인 카드 %d · 실행 중 작업 %d", label(s.Version), label(s.Edition), s.Control, s.Supervisor, s.Bridge, latest, last, agent, label(s.Discord), model, label(s.Memory), s.Questions, s.ConfirmCards, s.Running)
}

type volume struct {
	Name  string `json:"name"`
	Used  int64  `json:"used"`
	Total int64  `json:"total"`
}
type folder struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}
type diskView struct {
	Path    string   `json:"path"`
	Volumes []volume `json:"volumes"`
	Folders []folder `json:"folders"`
	Total   int64    `json:"total"`
	Partial bool     `json:"partial"`
}

func disk(c *client, path string, n int) (view, error) {
	q := url.Values{"top": {strconv.Itoa(n)}}
	if path != "" {
		q.Set("path", path)
	}
	var d diskView
	if err := c.get("/api/cli/disk", q, &d); err != nil {
		return nil, err
	}
	if d.Path == "" || d.Total < 0 || d.Folders == nil || d.Volumes == nil {
		return nil, invalidResponse
	}
	sort.SliceStable(d.Folders, func(i, j int) bool { return d.Folders[i].Bytes > d.Folders[j].Bytes })
	if len(d.Folders) > n {
		d.Folders = d.Folders[:n]
	}
	return d, nil
}
func (d diskView) text() string {
	var b strings.Builder
	b.WriteString("디스크 사용량")
	for _, v := range d.Volumes {
		fmt.Fprintf(&b, "\n%s  %s / %s  %s", label(v.Name), size(float64(v.Used)), size(float64(v.Total)), bar(v.Used, v.Total))
	}
	fmt.Fprintf(&b, "\n%s · 폴더 전체 %s", label(d.Path), size(float64(d.Total)))
	if d.Partial {
		b.WriteString(" (부분 집계)")
	}
	for _, f := range d.Folders {
		fmt.Fprintf(&b, "\n%s  %9s  %s", bar(f.Bytes, d.Total), size(float64(f.Bytes)), label(f.Name))
	}
	if len(d.Folders) == 0 {
		b.WriteString("\n표시할 하위 폴더 없음")
	}
	return b.String()
}
func bar(n, total int64) string {
	r := 0.
	if total > 0 {
		r = math.Min(1, math.Max(0, float64(n)/float64(total)))
	}
	full := int(math.Round(r * 12))
	return fmt.Sprintf("%s%s %5.1f%%", strings.Repeat("█", full), strings.Repeat("░", 12-full), r*100)
}
func size(n float64) string {
	units := []string{"B", "KiB", "MiB", "GiB", "TiB", "PiB"}
	i := 0
	for n >= 1024 && i < len(units)-1 {
		i++
		n /= 1024
	}
	if i == 0 {
		return fmt.Sprintf("%.0f B", n)
	}
	return fmt.Sprintf("%.1f %s", n, units[i])
}

// Terminal output never treats names returned by the server as cursor movement or extra lines.
func label(s string) string {
	return strings.Map(func(r rune) rune {
		if !unicode.IsPrint(r) {
			return '�'
		}
		return r
	}, s)
}

type capacity struct {
	Used  int64 `json:"used"`
	Total int64 `json:"total"`
}
type network struct {
	RX float64 `json:"receivedBytesPerSecond"`
	TX float64 `json:"sentBytesPerSecond"`
}
type metricsView struct {
	SampledAt int64     `json:"sampledAt"`
	CPU       *float64  `json:"cpuPercent"`
	Cores     int       `json:"cores"`
	Memory    *capacity `json:"memory"`
	Disk      *capacity `json:"disk"`
	Network   *network  `json:"network"`
}

func metrics(c *client) (view, error) {
	var m metricsView
	if err := c.get("/api/cli/metrics", nil, &m); err != nil {
		return nil, err
	}
	if m.Cores <= 0 || m.Memory == nil || m.Memory.Total <= 0 {
		return nil, invalidResponse
	}
	return m, nil
}
func (c *capacity) text() string {
	if c == nil {
		return "측정값 없음"
	}
	return size(float64(c.Used)) + " / " + size(float64(c.Total))
}
func (m metricsView) text() string {
	cpu, net := "측정값 없음", "측정값 없음"
	if m.CPU != nil {
		cpu = fmt.Sprintf("%.1f%%", *m.CPU)
	}
	if m.Network != nil {
		net = "수신 " + size(m.Network.RX) + "/s · 송신 " + size(m.Network.TX) + "/s"
	}
	return fmt.Sprintf("호스트 지표\nCPU      %s (%d코어)\n메모리   %s\n디스크   %s\n네트워크 %s", cpu, m.Cores, m.Memory.text(), m.Disk.text(), net)
}
