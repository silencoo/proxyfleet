package subscription

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/silencoo/proxyfleet/internal/config"
	"github.com/silencoo/proxyfleet/internal/monitor"
)

func TestPreviewPersistsSourcesAndSchedulesFirstRefresh(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "trojan://pw@%s.example:443#provider\n", r.URL.Path[1:])
	}))
	defer server.Close()
	for _, kind := range []string{"first", "change", "clear"} {
		t.Run(kind, func(t *testing.T) {
			cfg := newSubscriptionTestConfig(t, t.TempDir(), nil)
			cfg.Nodes = []config.NodeConfig{{URI: "socks5://127.0.0.1:1080#inline", Source: config.NodeSourceInline, Name: "inline"}}
			if kind != "first" {
				if err := cfg.SetSubscriptionSources([]config.SubscriptionSourceConfig{{Name: "previous", URL: server.URL + "/old"}}); err != nil {
					t.Fatal(err)
				}
				cfg.Nodes = append(cfg.Nodes, config.NodeConfig{URI: "trojan://pw@old.example:443#provider", Source: config.NodeSourceSubscription, Name: "provider"})
			}
			fake := newFakeBoxManager(cfg)
			m := New(cfg, fake)
			defer m.Stop()
			desired := []config.SubscriptionSourceConfig{{Name: "newname", URL: server.URL + "/new", RefreshInterval: 10 * time.Minute, Headers: map[string]string{"X-Custom": "test-value"}}}
			if kind == "clear" {
				desired = nil
			}
			req := monitor.SubscriptionPreviewRequest{SourcesProvided: true, Sources: desired, Enabled: true, Interval: time.Hour, AllowPrivateNetworks: true, MaxRemovedRatio: 1, NodeFailurePolicy: "skip"}
			prev, err := m.PreviewConfigAtRevision(context.Background(), req, 1)
			if err != nil {
				t.Fatal(err)
			}
			if err = m.ApplyPreview(context.Background(), prev.Token, 1, true); err != nil {
				t.Fatal(err)
			}
			after := fake.currentConfig()
			disk, err := os.ReadFile(cfg.FilePath())
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(disk), "/old") || strings.Contains(string(disk), "/new") != (kind != "clear") {
				t.Fatal("saved YAML disagrees with preview")
			}
			if len(after.SubscriptionSources) != len(desired) || len(after.Subscriptions) != len(desired) {
				t.Fatal("wrong provider count")
			}
			if kind != "clear" {
				got := after.SubscriptionSources[0]
				if got.Name != desired[0].Name || got.URL != desired[0].URL || got.Headers["X-Custom"] != "test-value" || got.RefreshInterval != 10*time.Minute {
					t.Fatal("provider fields lost on save")
				}
			}
			if kind == "first" {
				deadline := time.Now().Add(2 * time.Second)
				for m.Status().NextRefresh.IsZero() && time.Now().Before(deadline) {
					time.Sleep(time.Millisecond * 10)
				}
				if m.Status().NextRefresh.IsZero() {
					t.Fatal("first provider did not start the scheduler")
				}
			}
		})
	}
}

func TestColdScheduledRefreshPrimesAllSources(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "trojan://pw@%s.example:443#provider\n", r.URL.Path[1:])
	}))
	defer server.Close()
	cfg := newSubscriptionTestConfig(t, t.TempDir(), nil)
	if err := cfg.SetSubscriptionSources([]config.SubscriptionSourceConfig{{Name: "a", URL: server.URL + "/a", RefreshInterval: 10 * time.Minute}, {Name: "b", URL: server.URL + "/b", RefreshInterval: time.Hour}}); err != nil {
		t.Fatal(err)
	}
	cfg.SubscriptionRefresh.Enabled = true
	if err := os.WriteFile(cfg.NodesFile, []byte("trojan://pw@old.example:443#provider\n"), 0600); err != nil {
		t.Fatal(err)
	}
	fake := newFakeBoxManager(cfg)
	m := New(cfg, fake)
	defer m.Stop()
	for _, phase := range []string{"a", "b", "a"} {
		status := m.sourceStatus[phase]
		status.LastAttempt = time.Now().Add(-2 * time.Hour)
		status.LastSuccess = status.LastAttempt
		m.sourceStatus[phase] = status
		keys := m.dueSourceKeys(time.Now())
		err := m.doRefreshContext(context.Background(), 0, keys)
		if err != nil || len(m.sourceCache) != 2 {
			t.Fatalf("refresh %s failed: %v, cache entries %d", phase, err, len(m.sourceCache))
		}
	}
}
