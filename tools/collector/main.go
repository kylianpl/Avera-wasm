// avera-collector — tiny report collector for AVera Player.
//
// It implements the two POST endpoints used by the player:
//
//	POST /api/benchmark  → reports/benchmarks/<timestamp>-<id>.json
//	POST /api/playback   → reports/playback/<playbackId>.jsonl (live)
//	                       reports/playback/<playbackId>.final.json (final)
//
// No runtime, no database, no external dependency: build once, run the
// static binary, and point Caddy/nginx at it. Reports are JSON files with
// mode 0600. The collector never stores the client IP.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	benchmarkMaxBody = 1 << 20 // 1 MiB
	playbackMaxBody  = 8 << 20 // 8 MiB (final report + full history)
)

var playbackIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

type collector struct {
	dir  string
	mu   sync.Mutex
	last map[string]time.Time
}

func (c *collector) allow(ip string, min time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if last, ok := c.last[ip]; ok && now.Sub(last) < min {
		return false
	}
	c.last[ip] = now
	return true
}

func remoteIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func readJSON(w http.ResponseWriter, r *http.Request, max int64) (map[string]any, error) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return nil, errors.New("method")
	}
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	dec.UseNumber()
	var raw map[string]any
	if err := dec.Decode(&raw); err != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return nil, err
	}
	// Reject trailing garbage.
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return nil, errors.New("trailing data")
	}
	return raw, nil
}

func schemaOK(raw map[string]any) bool {
	n, ok := raw["schema"].(json.Number)
	if !ok {
		return false
	}
	return n.String() == "1"
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func writeAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func (c *collector) handleBenchmark(w http.ResponseWriter, r *http.Request) {
	raw, err := readJSON(w, r, benchmarkMaxBody)
	if err != nil {
		return
	}
	if !schemaOK(raw) {
		http.Error(w, "not a benchmark report", http.StatusBadRequest)
		return
	}
	if !c.allow("benchmark|"+remoteIP(r), 5*time.Second) {
		http.Error(w, "too many reports", http.StatusTooManyRequests)
		return
	}
	dir := filepath.Join(c.dir, "benchmarks")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		log.Printf("[benchmark] mkdir: %v", err)
		return
	}
	record := map[string]any{
		"receivedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"report":     raw,
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		return
	}
	name := time.Now().UTC().Format("20060102T150405.000000000Z") + "-" + randomHex(6) + ".json"
	path := filepath.Join(dir, name)
	if err := writeAtomic(path, append(data, '\n')); err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		log.Printf("[benchmark] write: %v", err)
		return
	}
	log.Printf("[benchmark] stored %s", path)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
}

func (c *collector) handlePlayback(w http.ResponseWriter, r *http.Request) {
	raw, err := readJSON(w, r, playbackMaxBody)
	if err != nil {
		return
	}
	id, _ := raw["playbackId"].(string)
	kind, _ := raw["type"].(string)
	if !schemaOK(raw) || !playbackIDRe.MatchString(id) || (kind != "live" && kind != "final") {
		http.Error(w, "not a playback report", http.StatusBadRequest)
		return
	}
	if !c.allow("playback|"+remoteIP(r), time.Second) {
		http.Error(w, "too many reports", http.StatusTooManyRequests)
		return
	}
	dir := filepath.Join(c.dir, "playback")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		log.Printf("[playback] mkdir: %v", err)
		return
	}
	record := map[string]any{
		"receivedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"report":     raw,
	}
	data, err := json.Marshal(record)
	if err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		return
	}
	if kind == "live" {
		path := filepath.Join(dir, id+".jsonl")
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			http.Error(w, "storage error", http.StatusInternalServerError)
			log.Printf("[playback] open: %v", err)
			return
		}
		_, werr := f.Write(append(data, '\n'))
		cerr := f.Close()
		if werr != nil || cerr != nil {
			http.Error(w, "storage error", http.StatusInternalServerError)
			return
		}
		log.Printf("[playback] live %s", path)
		writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
		return
	}
	path := filepath.Join(dir, id+".final.json")
	pretty, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		return
	}
	if err := writeAtomic(path, append(pretty, '\n')); err != nil {
		http.Error(w, "storage error", http.StatusInternalServerError)
		log.Printf("[playback] write: %v", err)
		return
	}
	log.Printf("[playback] final %s", path)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
}

func (c *collector) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/healthz":
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "ok\n")
	case r.URL.Path == "/api/benchmark":
		c.handleBenchmark(w, r)
	case r.URL.Path == "/api/playback":
		c.handlePlayback(w, r)
	default:
		http.NotFound(w, r)
	}
}

func main() {
	addr := flag.String("addr", envOr("AVERA_COLLECTOR_ADDR", "127.0.0.1:8460"), "listen address")
	dir := flag.String("dir", envOr("AVERA_REPORT_DIR", "./reports"), "report directory")
	flag.Parse()

	if !strings.Contains(*addr, ":") {
		log.Fatalf("invalid -addr %q", *addr)
	}
	if err := os.MkdirAll(filepath.Join(*dir, "benchmarks"), 0o750); err != nil {
		log.Fatalf("mkdir: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(*dir, "playback"), 0o750); err != nil {
		log.Fatalf("mkdir: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	c := &collector{dir: *dir, last: make(map[string]time.Time)}
	srv := &http.Server{
		Addr:              *addr,
		Handler:           c,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()
	log.Printf("avera-collector listening on %s (reports: %s)", *addr, *dir)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
