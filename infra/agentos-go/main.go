package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const usage = "사용법: agentos-fast [--home 경로] {status | disk [경로] [--top 1~50] | metrics} [--json]"

type options struct {
	cmd, path, home string
	json            bool
	top             int
}

func parse(args []string) (options, error) {
	o := options{top: 10}
	var pos []string
	top, end := false, false
	for i := 0; i < len(args); i++ {
		a := args[i]
		if end {
			pos = append(pos, a)
			continue
		}
		k, val, eq := strings.Cut(a, "=")
		switch k {
		case "--":
			if eq {
				return o, errors.New(usage)
			}
			end = true
		case "--json":
			if eq {
				return o, errors.New(usage)
			}
			o.json = true
		case "--home", "--top":
			if !eq {
				i++
				if i >= len(args) {
					return o, errors.New(usage)
				}
				val = args[i]
			}
			if val == "" {
				return o, errors.New(usage)
			}
			if k == "--home" {
				o.home = val
			} else {
				n, err := strconv.Atoi(val)
				if err != nil || n < 1 || n > 50 {
					return o, errors.New(usage)
				}
				o.top = n
				top = true
			}
		default:
			if strings.HasPrefix(a, "-") {
				return o, errors.New(usage)
			}
			pos = append(pos, a)
		}
	}
	if len(pos) == 0 {
		return o, errors.New(usage)
	}
	o.cmd = pos[0]
	switch o.cmd {
	case "disk":
		if len(pos) > 2 {
			return o, errors.New(usage)
		}
		if len(pos) == 2 {
			o.path = pos[1]
			if !filepath.IsAbs(o.path) && o.path != "~" && !strings.HasPrefix(o.path, "~/") {
				var err error
				o.path, err = filepath.Abs(o.path)
				if err != nil {
					return o, errors.New("경로를 확인하지 못했습니다")
				}
			}
		}
	case "status", "metrics":
		if len(pos) != 1 || top {
			return o, errors.New(usage)
		}
	default:
		return o, errors.New(usage)
	}
	return o, nil
}

type view interface{ text() string }

func run(args []string, out, diag io.Writer, tty bool) int {
	fail := func(e error, code int) int { fmt.Fprintln(diag, e); return code }
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Fprintln(out, usage)
		return 0
	}
	o, err := parse(args)
	if err != nil {
		return fail(err, 2)
	}
	if o.home == "" {
		o.home, err = defaultHome()
		if err != nil {
			return fail(err, 1)
		}
	}
	c, err := connect(o.home)
	if err != nil {
		return fail(err, 1)
	}
	defer c.http.CloseIdleConnections()
	var v view
	switch o.cmd {
	case "status":
		v, err = status(c)
	case "disk":
		v, err = disk(c, o.path, o.top)
	case "metrics":
		v, err = metrics(c)
	}
	if err != nil {
		return fail(err, 1)
	}
	// The projected structs omit unknown fields. If even a display field contains our bearer, emit nothing.
	b, err := json.Marshal(v)
	if err != nil {
		return fail(invalidResponse, 1)
	}
	for _, s := range c.secrets {
		quoted, _ := json.Marshal(s)
		if strings.Contains(string(b), string(quoted[1:len(quoted)-1])) {
			return fail(errors.New("응답에 비밀값이 있어 출력을 중단했습니다"), 1)
		}
	}
	text := string(b)
	if !o.json {
		text = v.text()
		if _, no := os.LookupEnv("NO_COLOR"); tty && !no {
			head, tail, _ := strings.Cut(text, "\n")
			text = "\x1b[1;36m" + head + "\x1b[0m\n" + tail
		}
	}
	if _, err = fmt.Fprintln(out, text); err != nil {
		return fail(errors.New("출력하지 못했습니다"), 1)
	}
	return 0
}
func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, terminal(os.Stdout))) }
