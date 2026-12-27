package boxmgr

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silencoo/proxyfleet/internal/config"
	"github.com/silencoo/proxyfleet/internal/monitor"
)

func TestAliasProbesOnlyUnknownReplacement(t *testing.T) {
	mgr, err := monitor.NewManager(monitor.Config{ProbeTarget: "http://example.test/check"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(mgr.Stop)
	m := &Manager{monitorMgr: mgr}
	h := mgr.Register(monitor.NodeInfo{Tag: "replacement"})
	calls := 0
	h.SetProbe(func(context.Context) (time.Duration, error) { calls++; return time.Millisecond, nil })
	if m.aliasHealthy(t.Context(), "absent") || !m.aliasHealthy(t.Context(), "replacement") || !m.aliasHealthy(t.Context(), "replacement") || calls != 1 {
		t.Fatalf("expected a single health check, got %d", calls)
	}
	h.MarkInitialCheckDone(false)
	if m.aliasHealthy(t.Context(), "replacement") || calls != 1 {
		t.Fatal("retried a known failure")
	}
}

func sampleAlias(label string) config.NodeConfig {
	return config.NodeConfig{Name: "Test node", Source: config.NodeSourceSubscription, URI: "anytls://test@" + label + ".relay.example.com:443?sni=edge.example.com&insecure=0#Test%20node"}
}

func TestAliasPairsOnlyUniqueReplacements(t *testing.T) {
	a, b := sampleAlias("old"), sampleAlias("new")
	one := []config.NodeConfig{a}
	other := []config.NodeConfig{b}
	got := aliasPairs(one, other)
	if len(got) != 1 || got["node-"+a.NodeKey()].next.URI != b.URI {
		t.Fatal("no unique replacement")
	}
	assertNone := func(before, after []config.NodeConfig) {
		t.Helper()
		if len(aliasPairs(before, after)) != 0 {
			t.Fatal("unsafe match")
		}
	}
	assertNone(one, append(other, a))
	assertNone(append(one, b), other)
	assertNone(append(one, sampleAlias("second")), other)
	assertNone(one, append(other, sampleAlias("second")))
	dup := b
	dup.Name = "other"
	assertNone(one, append(other, dup))
	assertNone(one, []config.NodeConfig{dup})
	inline := b
	inline.Source = ""
	assertNone(one, []config.NodeConfig{inline})
	for _, edit := range [][2]string{{"test@", "other@"}, {"443", "444"}, {"sni=edge", "sni=other"}, {"sni=", "host="}, {"relay.", "another."}, {"insecure=0", "insecure=1"}, {"anytls", "trojan"}} {
		altered := b
		altered.URI = strings.Replace(b.URI, edit[0], edit[1], 1)
		assertNone(one, []config.NodeConfig{altered})
	}
}

func TestVerifiedAliasRequiresBothExits(t *testing.T) {
	pair := aliasPair{sampleAlias("old"), sampleAlias("new"), "old", "new"}
	a, b := netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("8.8.8.8")
	private := netip.MustParseAddr("192.168.1.1")
	for _, tc := range []struct {
		name         string
		next         []netip.Addr
		oldIP, newIP netip.Addr
		ok           bool
	}{
		{"same", []netip.Addr{b, a, b}, a, a, true},
		{"partial", []netip.Addr{a}, a, a, false},
		{"private dns", []netip.Addr{a, b, private}, a, a, false},
		{"no dns", nil, a, a, false},
		{"changed exit", []netip.Addr{b, a}, a, b, false},
		{"missing old exit", []netip.Addr{b, a}, netip.Addr{}, a, false},
		{"private exit", []netip.Addr{b, a}, private, private, false},
		{"timeout", []netip.Addr{b, a}, a, a, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			lookup := func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "old" {
					return []netip.Addr{a, b}, nil
				}
				if tc.next == nil {
					return nil, errors.New("no DNS")
				}
				return tc.next, nil
			}
			exit := func(_ context.Context, n config.NodeConfig) netip.Addr {
				if n.URI == pair.old.URI {
					return tc.oldIP
				}
				if tc.name == "timeout" {
					cancel()
				}
				return tc.newIP
			}
			if verifiedAlias(ctx, pair, lookup, exit) != tc.ok {
				t.Fatal("wrong verification decision")
			}
		})
	}
}

func TestAliasScopeAndStartupCache(t *testing.T) {
	cfg := &config.Config{Mode: "pool", NodesFile: filepath.Join(t.TempDir(), "nodes.txt"), Subscriptions: []string{"https://example.com"},
		Jobs:     []config.JobConfig{{Name: "test", Profile: "test", Mode: "pinned", Selection: "manual", FailurePolicy: "strict", Ingress: "shared"}},
		Profiles: []config.ProfileConfig{{Name: "test"}}}
	if err := os.WriteFile(cfg.NodesFile, []byte(sampleAlias("old").URI+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(aliasJobEnv, "")
	if len(reloadAliasPolicies(cfg, cfg)) != 0 || len(startupAliasNodes(cfg)) > 0 {
		t.Fatal("must be opt in")
	}
	t.Setenv(aliasJobEnv, "test")
	if len(reloadAliasPolicies(cfg, cfg)) == 0 || len(aliasPairs(startupAliasNodes(cfg), []config.NodeConfig{sampleAlias("new")})) != 1 {
		t.Fatal("cached subscription node not recognized")
	}
	changed := cfg.Clone()
	changed.Subscriptions = []string{"https://another.example.com"}
	if len(reloadAliasPolicies(cfg, changed)) != 0 {
		t.Fatal("changed provider")
	}
	cfg.Jobs[0].FailurePolicy = "failover"
	if len(reloadAliasPolicies(cfg, cfg)) != 0 {
		t.Fatal("must be strict")
	}
}

func TestAliasVerificationScopesEachOptIn(t *testing.T) {
	t.Setenv(aliasJobEnv, "")
	cfg := &config.Config{Mode: "hybrid",
		SubscriptionSources: []config.SubscriptionSourceConfig{{URL: "https://provider.example", Headers: map[string]string{"X-Account": "a"}}},
		Profiles:            []config.ProfileConfig{{Name: "profile"}},
		Jobs: []config.JobConfig{
			{Name: "shared", Mode: "pinned", Selection: "manual", Profile: "profile", Ingress: "shared", PinContinuity: config.PinVerified},
			{Name: "dedicated", Mode: "pinned", Selection: "manual", Profile: "profile", Ingress: "endpoint", PinContinuity: config.PinVerified},
			{Name: "strict", Mode: "pinned", Selection: "manual", Profile: "profile", Ingress: "shared"},
		}}
	check := func(next *config.Config, n int) {
		t.Helper()
		policies := reloadAliasPolicies(cfg, next)
		if len(policies) != n || policies["strict"] != "" {
			t.Fatalf("wrong application scope: %v", policies)
		}
	}
	next := cfg.Clone()
	check(next, 2)
	next.Jobs[0].PinContinuity = config.PinRename
	check(next, 1)
	next.Jobs[1].SessionTTL = "1h"
	check(next, 0)
	next = cfg.Clone()
	next.SubscriptionSources[0].Headers["X-Account"] = "b"
	check(next, 0)
	next = cfg.Clone()
	next.SubscriptionSources = append(next.SubscriptionSources, config.SubscriptionSourceConfig{URL: "https://other.example"})
	check(next, 0)
	next = cfg.Clone()
	next.Profiles[0].NameRegex = "changed"
	check(next, 0)
}
