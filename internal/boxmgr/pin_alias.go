package boxmgr

import (
	"context"
	"io"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	box "github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/adapter"
	M "github.com/sagernet/sing/common/metadata"
	"github.com/silencoo/proxyfleet/internal/builder"
	"github.com/silencoo/proxyfleet/internal/config"
	"github.com/silencoo/proxyfleet/internal/jobs"
	"github.com/silencoo/proxyfleet/internal/outbound/pool"
	"golang.org/x/net/publicsuffix"
)

// Preserve the original single-job environment opt-in for pool deployments.
// New opt-ins live on each job. Verification never changes global node keys.
const aliasJobEnv = "PROXYFLEET_VERIFY_PIN_ALIASES"

type aliasPair struct {
	old, next config.NodeConfig
	from, to  string
}

func aliasHost(uri string) (host, signature string) {
	u, err := url.Parse(uri)
	if err != nil || u.Scheme != "anytls" || u.User == nil || u.User.Username() == "" || u.Port() == "" || u.Query().Get("sni") == "" {
		return "", ""
	}
	host = strings.ToLower(u.Hostname())
	_, suffix, ok := strings.Cut(host, ".")
	if !ok || net.ParseIP(host) != nil || strings.HasPrefix(host, ".") {
		return "", ""
	}
	if _, err := publicsuffix.EffectiveTLDPlusOne(suffix); err != nil {
		return "", ""
	}
	// Preserve credentials, SNI, verification settings, port and all other
	// options. NodeKey strips only the display fragment and normalizes order.
	if _, err := url.ParseQuery(u.RawQuery); err != nil {
		return "", ""
	}
	u.Host = net.JoinHostPort("alias."+suffix, u.Port())
	n := config.NodeConfig{URI: u.String()}
	return host, n.NodeKey()
}

func aliasPairs(before, after []config.NodeConfig) map[string]aliasPair {
	index := func(nodes []config.NodeConfig) (map[string]config.NodeConfig, map[string]int) {
		names := make(map[string]config.NodeConfig)
		keys := make(map[string]int)
		for _, n := range nodes {
			keys["node-"+n.NodeKey()]++
			if _, dup := names[n.Name]; dup {
				names[n.Name] = config.NodeConfig{}
				continue
			}
			names[n.Name] = n
		}
		return names, keys
	}
	old, prev := index(before)
	next, current := index(after)
	out := make(map[string]aliasPair)
	for name, a := range old {
		b := next[name]
		if name == "" || a.Source != config.NodeSourceSubscription || b.Source != config.NodeSourceSubscription {
			continue
		}
		from, to := "node-"+a.NodeKey(), "node-"+b.NodeKey()
		if current[from] != 0 || prev[to] != 0 || prev[from] != 1 || current[to] != 1 {
			continue
		}
		x, p := aliasHost(a.URI)
		y, q := aliasHost(b.URI)
		if p == "" || p != q || x == y {
			continue
		}
		out[from] = aliasPair{a, b, x, y}
	}
	return out
}

func samePublicAddresses(a, b []netip.Addr) bool {
	clean := func(ips []netip.Addr) []netip.Addr {
		out := make([]netip.Addr, 0, len(ips))
		for _, ip := range ips {
			ip = ip.Unmap()
			if !ip.IsGlobalUnicast() || ip.IsPrivate() {
				return nil
			}
			out = append(out, ip)
		}
		slices.SortFunc(out, netip.Addr.Compare)
		return slices.Compact(out)
	}
	left, right := clean(a), clean(b)
	return len(left) > 0 && slices.Equal(left, right)
}

func verifiedAlias(ctx context.Context, pair aliasPair, lookup func(context.Context, string, string) ([]netip.Addr, error), exit func(context.Context, config.NodeConfig) netip.Addr) bool {
	a, err := lookup(ctx, "ip", pair.from)
	if err != nil {
		return false
	}
	b, err := lookup(ctx, "ip", pair.to)
	if err != nil || !samePublicAddresses(a, b) {
		return false
	}
	ip := exit(ctx, pair.old).Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && ip == exit(ctx, pair.next).Unmap() && ctx.Err() == nil
}

// The request goes through the exact outbound under test, never the pool or
// the host's default HTTP client. No application cookies or redirects.
func aliasExit(ctx context.Context, ob adapter.Outbound) netip.Addr {
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(c context.Context, network, addr string) (net.Conn, error) {
		return ob.DialContext(c, network, M.ParseSocksaddr(addr))
	}}
	defer transport.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.ipify.org/", nil)
	if err != nil {
		return netip.Addr{}
	}
	res, err := transport.RoundTrip(req)
	if err != nil {
		return netip.Addr{}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return netip.Addr{}
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 65))
	if err != nil || len(raw) > 64 {
		return netip.Addr{}
	}
	ip, _ := netip.ParseAddr(strings.TrimSpace(string(raw)))
	return ip
}

func aliasPolicies(cfg *config.Config) map[string]string {
	if cfg == nil || (cfg.Mode != "pool" && cfg.Mode != "hybrid") || len(cfg.EnabledSubscriptionURLs()) != 1 {
		return nil
	}
	policies := map[string]string{}
	legacyJob := os.Getenv(aliasJobEnv)
	for _, j := range cfg.Jobs {
		legacy := cfg.Mode == "pool" && j.SharedIngress() && j.Name == legacyJob && legacyJob != "" && j.PinContinuity == ""
		if (!legacy && j.PinContinuity != config.PinVerified) || j.Mode != "pinned" || j.DirectIngress() || j.EffectiveFailurePolicy() != config.JobFailureStrict || j.AutomaticSelection() || j.LeaseTTL() != 0 {
			continue
		}
		for _, p := range cfg.Profiles {
			if p.Name == j.Profile {
				policies[j.Name] = jobs.PolicyWithCertVerifyMode(j, p, cfg.SkipCertVerify, cfg.CertVerifyModeOrDefault())
				break
			}
		}
	}
	return policies
}

// A provider or policy change cannot authorize migration of another job's pins.
func reloadAliasPolicies(before, after *config.Config) map[string]string {
	next := aliasPolicies(after)
	if len(next) == 0 || before == nil {
		return nil
	}
	old := aliasPolicies(before)
	if len(old) == 0 {
		return nil
	}
	active := func(c *config.Config) config.SubscriptionSourceConfig {
		for _, s := range c.EffectiveSubscriptionSources() {
			if s.EnabledValue() {
				return s
			}
		}
		return config.SubscriptionSourceConfig{}
	}
	a, b := active(before), active(after)
	if a.URL != b.URL || !maps.Equal(a.Headers, b.Headers) {
		return nil
	}
	for job, policy := range next {
		if old[job] != policy {
			delete(next, job)
		}
	}
	return next
}

// Startup can finish after only a small sample of the new nodes has been
// probed. Check an unknown replacement through the normal health machinery
// before asking the controller to admit it. Never retry a known failure here.
func (m *Manager) aliasHealthy(ctx context.Context, tag string) bool {
	if m.monitorMgr == nil || ctx.Err() != nil {
		return false
	}
	for _, node := range m.monitorMgr.Snapshot() {
		if node.Tag != tag {
			continue
		}
		if node.Blacklisted || node.CoolingDown {
			return false
		}
		if node.InitialCheckDone {
			return node.Available
		}
		_, err := m.monitorMgr.Probe(ctx, tag)
		return err == nil
	}
	return false
}

// Called under reloadMu, after the new pool is committed and health applied,
// before the outgoing transports drain. MigrateJob rechecks capacity, health
// and revision and persists the change atomically. Failures leave pins paused.
func (m *Manager) reconcileAliases(ctx, runtimeCtx context.Context, instance *box.Box, cfg *config.Config, before []config.NodeConfig, startup bool, policies map[string]string) {
	if len(policies) == 0 || m.jobStore == nil || len(before) == 0 {
		return
	}
	controller, ok := m.jobController().(jobs.BindingController)
	if !ok {
		return
	}
	pairs := aliasPairs(before, cfg.Nodes)
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	attempted, moved := 0, 0
	// Multiple accounts often share one exit. Probe each pair at most once
	// within this reload, while checking each lease and its capacity separately.
	checked := map[string]bool{}
	for _, l := range m.jobStore.Leases() {
		pair, match := pairs[l.Node]
		policy, optedIn := policies[l.Job]
		if !match || !optedIn || l.Policy != policy || !l.Permanent || ctx.Err() != nil {
			continue
		}
		target := "node-" + pair.next.NodeKey()
		if pool.ProtectedFromRouting(l.Node, time.Now()) || pool.ProtectedFromRouting(target, time.Now()) {
			continue
		}
		attempted++
		exit := func(c context.Context, n config.NodeConfig) netip.Addr {
			tag := "node-" + n.NodeKey()
			ob, found := instance.Outbound().Outbound(tag)
			if !found && startup && tag == l.Node {
				// At startup the old definition exists only in the last committed
				// subscription cache. This probe-only outbound is never in the pool.
				probeTag := "alias-check-" + n.NodeKey()
				opt, err := builder.AliasProbeOutbound(probeTag, n, cfg)
				if err != nil || createRuntimeOutbound(runtimeCtx, instance, opt) != nil {
					return netip.Addr{}
				}
				defer instance.Outbound().Remove(probeTag)
				ob, found = instance.Outbound().Outbound(probeTag)
			}
			if !found {
				return netip.Addr{}
			}
			return aliasExit(c, ob)
		}
		verified, known := checked[l.Node]
		if !known {
			check, stop := context.WithTimeout(ctx, 7*time.Second)
			verified = verifiedAlias(check, pair, net.DefaultResolver.LookupNetIP, exit) && m.aliasHealthy(check, target) && check.Err() == nil
			stop()
			checked[l.Node] = verified
		}
		if !verified || ctx.Err() != nil || pool.ProtectedFromRouting(l.Node, time.Now()) {
			continue
		}
		_, err := controller.MigrateJob(l.Job, jobs.Migration{Session: l.Session, Node: target, ExpectedRevision: l.Version()})
		if err == nil {
			moved++
		}
	}
	if attempted > 0 {
		m.logger.Infof("verified DNS alias migrations: %d/%d; unverified pins left unchanged", moved, attempted)
	}
}

func startupAliasNodes(cfg *config.Config) []config.NodeConfig {
	if len(aliasPolicies(cfg)) == 0 {
		return nil
	}
	old, err := config.LoadSubscriptionCache(cfg.NodesFile)
	if err != nil {
		return nil
	}
	for i := range old {
		old[i].Name = config.ExtractNodeName(old[i].URI)
		old[i].Source = config.NodeSourceSubscription
	}
	return old
}
