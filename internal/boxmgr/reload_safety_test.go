package boxmgr

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/silencoo/proxyfleet/internal/config"
	"github.com/silencoo/proxyfleet/internal/geoip"
	"github.com/silencoo/proxyfleet/internal/monitor"
	"github.com/silencoo/proxyfleet/internal/outbound/pool"
	"github.com/silencoo/proxyfleet/internal/subscription"
)

func TestManualStartupDoesNotWaitForAutomaticProbes(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { hits.Add(1); w.WriteHeader(204) }))
	defer srv.Close()
	cfg := newPreflightTargetConfig(t, srv.URL)
	cfg.Management.ProbeMode = "manual"
	cfg.SubscriptionRefresh.HealthCheckTimeout = 3 * time.Second
	if err := cfg.NormalizeWithPortMap(nil); err != nil {
		t.Fatal(err)
	}
	m := New(cfg, monitor.Config{ProbeTarget: srv.URL, ProbeMode: "manual"})
	start := time.Now()
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	if time.Since(start) >= cfg.SubscriptionRefresh.HealthCheckTimeout || hits.Load() != 0 {
		t.Error("manual mode waited for nonexistent automatic checks")
	}
}

func TestAdaptiveFirstRuntimeCanValidateMoreThanOneBatch(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { hits.Add(1); w.WriteHeader(204) }))
	defer srv.Close()
	cfg := newManagementOnlyTestConfig(t, findManagerTestPort(t), srv.URL)
	cfg.Management.ProbeMode = "adaptive"
	cfg.Management.ProbeBatchSize = 1
	cfg.Management.ProbeMaxPerHour = 600
	cfg.Management.ProbeMaxPerDay = 5000
	m := New(cfg, monitor.Config{ProbeTarget: srv.URL, ProbeMode: "adaptive", ProbeBatchSize: 1, ProbeMaxPerHour: 600, ProbeMaxPerDay: 5000})
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	cand, _ := m.ConfigSnapshot()
	cand.Nodes = []config.NodeConfig{{Name: "one", URI: "socks5://" + startTestSOCKS5Proxy(t)}, {Name: "two", URI: "socks5://" + startTestSOCKS5Proxy(t)}}
	cand.SubscriptionRefresh.MinAvailableNodes = 2
	if err := normalizeAndReload(t, m, cand); err != nil {
		t.Fatal(err)
	}
	if hits.Load() < 2 {
		t.Error("activation did not validate both nodes")
	}
}

func reloadSafetyPool(t *testing.T) *Manager {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	t.Cleanup(srv.Close)
	cfg := newPreflightTargetConfig(t, srv.URL)
	cfg.Mode = "pool"
	cfg.Endpoints = []config.EndpointConfig{{Name: "live", Address: "127.0.0.1", Port: findManagerTestPort(t)}}
	if err := cfg.NormalizeWithPortMap(nil); err != nil {
		t.Fatal(err)
	}
	cfg.SubscriptionRefresh.MinAvailableNodes = 0
	m := New(cfg, monitor.Config{ProbeTarget: srv.URL, ProbeMode: "manual"})
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close() })
	return m
}

func TestEndpointRenameReusesListeningPort(t *testing.T) {
	m := reloadSafetyPool(t)
	cand, _ := m.ConfigSnapshot()
	cand.Endpoints[0].Name = "renamed"
	err := normalizeAndReload(t, m, cand)
	if err != nil {
		t.Error(err)
	}
}

func TestSettingsReloadPreservesRegionalPool(t *testing.T) {
	m := reloadSafetyPool(t)
	// Inject a deterministic classification as supplied by lookup + exit IP probe.
	cfg, _ := m.ConfigSnapshot()
	cfg.GeoIP.Enabled = true
	cfg.GeoIP.Listen = "127.0.0.1"
	cfg.GeoIP.Port = findManagerTestPort(t)
	tag := "node-" + cfg.Nodes[0].NodeKey()
	results := map[string]exitRegionResult{tag: {ExitIP: "1.1.1.1", Region: geoip.RegionInfo{Code: geoip.RegionJP, Country: "Japan"}}}
	options, err := m.installGeoPools(m.runtimeCtx, m.currentBox, m.runtimeOptions, cfg, results)
	if err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	m.cfg, m.runtimeOptions = cfg, options
	m.mu.Unlock()
	if err = m.ensureGeoIPRouter(m.runtimeCtx, cfg); err != nil {
		t.Fatal(err)
	}
	if _, ok := pool.GetDialer("pool-jp"); !ok {
		t.Fatal("fixture pool-jp missing")
	}
	cand, _ := m.ConfigSnapshot()
	cand.Pool.FailureThreshold++
	if !canReloadNodesInPlace(m.cfg, cand) {
		t.Fatal("not in-place")
	}
	if err = normalizeAndReload(t, m, cand); err != nil {
		t.Fatal(err)
	}
	_, present := pool.GetDialer("pool-jp")
	_, inBox := m.currentBox.Outbound().Outbound("pool-jp")

	if !present || !inBox {
		t.Error("regional pool lost")
	}
}

func TestPreflightCannotCountBannedNodeAsAvailable(t *testing.T) {
	m := reloadSafetyPool(t)
	tag := "node-" + m.cfg.Nodes[0].NodeKey()
	two, _ := m.ConfigSnapshot()
	two.Nodes = append(two.Nodes, config.NodeConfig{Name: "second", URI: "socks5://" + startTestSOCKS5Proxy(t)})
	if err := normalizeAndReload(t, m, two); err != nil {
		t.Fatal(err)
	}
	if err := m.MonitorManager().ManualBlacklist(tag, time.Hour); err != nil {
		t.Fatal(err)
	}
	cand, _ := m.ConfigSnapshot()
	old, _ := m.availableNodeCount()
	if old != 1 {
		t.Fatal("bad fixture")
	}
	cand.Nodes = cand.Nodes[:1]
	cand.SubscriptionRefresh.MinAvailableNodes = 1
	err := normalizeAndReload(t, m, cand)
	available, total := m.availableNodeCount()

	if err == nil || available != 1 || total != 2 {
		t.Error("accepted no routable proxies, minimum=1")
	}
}

// Exercise the real subscription fetch, persistence, in-place runtime diff,
// account API and an HTTP request through a local SOCKS5 transport.
func TestStrictSubscriptionRenameEndToEnd(t *testing.T) {
	base := "socks5://" + startTestSOCKS5Proxy(t)
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(base + "#new-display-name\n"))
	}))
	defer source.Close()
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer target.Close()
	dir := t.TempDir()
	cfg := &config.Config{
		Mode: "pool", LogLevel: "error", NodesFile: filepath.Join(dir, "nodes.txt"),
		Nodes:               []config.NodeConfig{{Name: "old", URI: base + "#old", Source: config.NodeSourceSubscription}},
		Profiles:            []config.ProfileConfig{{Name: "selected", NameRegex: "^old"}},
		Endpoints:           []config.EndpointConfig{{Name: "accounts", Address: "127.0.0.1", Port: findManagerTestPort(t), Profile: "selected", Username: "worker", Password: "secret"}},
		Jobs:                []config.JobConfig{{Name: "accounts", Mode: "pinned", Profile: "selected", Endpoint: "accounts"}},
		Management:          config.ManagementConfig{ProbeTarget: target.URL, ProbeMode: "manual"},
		SubscriptionRefresh: config.SubscriptionRefreshConfig{AllowPrivateNetworks: true},
	}
	cfg.SetFilePath(filepath.Join(dir, "config.yaml"))
	if err := os.WriteFile(cfg.FilePath(), []byte("mode: pool\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetSubscriptionSources([]config.SubscriptionSourceConfig{{Name: "test", URL: source.URL}}); err != nil {
		t.Fatal(err)
	}
	if err := cfg.NormalizeWithPortMap(nil); err != nil {
		t.Fatal(err)
	}
	cfg.SubscriptionRefresh.MinAvailableNodes = 0
	m := New(cfg, monitor.Config{ProbeTarget: target.URL, ProbeMode: "manual"})
	if err := m.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if _, err := m.MonitorManager().Probe(context.Background(), "node-"+cfg.Nodes[0].NodeKey()); err != nil {
		t.Fatal(err)
	}
	first, err := m.AcquireJob("accounts", "existing")
	if err != nil || first.State != "ready" {
		t.Fatal("original binding failed", err)
	}
	proxy, err := url.Parse(first.ProxyURL)
	if err != nil {
		t.Fatal(err)
	}
	client := http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true}, Timeout: 3 * time.Second}
	request := func() bool {
		r, err := client.Get(target.URL)
		if err != nil {
			return false
		}
		defer r.Body.Close()
		return r.StatusCode == http.StatusNoContent
	}
	if !request() {
		t.Fatal("initial request failed")
	}
	sub := subscription.New(cfg, m)
	defer sub.Stop()
	if err := sub.RefreshNow(); err != nil {
		t.Fatal(err)
	}
	paused, err := m.AcquireJob("accounts", "existing")
	if err != nil || paused.BindingReason != "name_mismatch" || paused.Node != first.Node || paused.Revision != first.Revision || request() {
		t.Fatalf("expected a paused strict pin after rename, state=%s reason=%s err=%v", paused.State, paused.BindingReason, err)
	}
	next, _ := m.ConfigSnapshot()
	next.Jobs[0].PinContinuity = config.PinRename
	if err := normalizeAndReload(t, m, next); err != nil {
		t.Fatal(err)
	}
	ready, err := m.AcquireJob("accounts", "existing")
	if err != nil || ready.State != "ready" || ready.NodeName != "new-display-name" || ready.Node != first.Node || ready.Revision != first.Revision || ready.ProxyURL != first.ProxyURL || !request() {
		t.Fatalf("rename continuity did not restore traffic, state=%s reason=%s name=%s err=%v", ready.State, ready.BindingReason, ready.NodeName, err)
	}
	if _, err := m.AcquireJob("accounts", "fresh"); err == nil {
		t.Fatal("new account bypassed admission filters")
	}
}
