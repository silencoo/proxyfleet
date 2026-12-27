package pool

import (
	"errors"
	"testing"

	"github.com/silencoo/proxyfleet/internal/config"
	"github.com/silencoo/proxyfleet/internal/jobs"
)

func TestAutoPinnedUsesHealthySpareBeforeSizeLimit(t *testing.T) {
	for _, state := range []string{"unknown", "failed"} {
		p := assignmentHealthPool(t, "auto", true)
		j := &p.options.Jobs[1]
		j.Size = 1
		for _, tag := range []string{"a", "b", "c"} {
			setAssignmentHealth(p, tag, "healthy")
		}
		if p.jobStatus(*j).Selected[0].Node != "a" {
			t.Fatal("expected a cached best measurement")
		}
		setAssignmentHealth(p, "a", state)
		a, err := p.AcquireJob("accounts", "browser")
		if err != nil || a.Node != "b" {
			t.Fatalf("best node %s, want b, got %q: %v", state, a.Node, err)
		}
	}
}

func TestFailoverRechecksLatestTargetBenchmark(t *testing.T) {
	p, ctx := failoverPool(t, true)
	j := &p.options.Jobs[1]
	j.Selection = "auto"
	a, err := p.AcquireJob("accounts", "browser")
	if err != nil {
		t.Fatal(err)
	}
	p.memberByTag[a.Node].outbound = &scriptedOutbound{fail: true}
	p.memberByTag["b"].outbound = &transactionalOutbound{hook: func() {
		p.jobStore.Record("accounts-policy", jobs.Measurement{Node: "b", Success: false, StatusCode: 503})
	}}
	node, dialErr := dialTestJob(t, p, ctx)
	b, e := p.AcquireJob("accounts", "browser")

	if dialErr == nil || node != "" || e != nil || b.Node != a.Node || b.Revision != a.Revision || b.FailoverCount != 0 {
		t.Errorf("failed benchmark changed the pin: %s -> %s, dial err %v", a.Node, b.Node, dialErr)
	}
}

func TestStrictPinAfterSubscriptionRename(t *testing.T) {
	for _, shared := range []bool{true, false} {
		p, ctx := failoverPool(t, shared)
		j := &p.options.Jobs[1]
		j.FailurePolicy = config.JobFailureStrict
		applyName := func(name string) {
			p.options.Metadata["a"] = MemberMeta{Name: name, Source: string(config.NodeSourceSubscription), Protocol: "anytls"}
			var err error
			p.profiles, err = compileProfiles([]ProfileOptions{{Name: "fast", NameRegex: "^old", TagRules: config.ProfileTagRules{MustNot: []string{"blocked"}}}}, p.options.Metadata)
			if err != nil {
				t.Fatal(err)
			}
		}
		applyName("old - 1")
		a, err := p.AcquireJob("accounts", "browser")
		if err != nil || a.Node != "a" || a.State != "ready" {
			t.Fatal("initial assignment", err)
		}
		assertPin := func(state, reason string) {
			t.Helper()
			v, e := p.AcquireJob("accounts", "browser")
			rows := p.ListJobSessions()
			if e != nil || v.State != state || v.BindingReason != reason || v.Node != a.Node || v.Revision != a.Revision || len(rows) != 1 || rows[0].BindingReason != reason || rows[0].State != state || (v.ProxyURL != "") != (state == "ready") {
				t.Fatalf("want %s/%s, got %s/%s: %v", state, reason, v.State, v.BindingReason, e)
			}
		}
		applyName("old - 2")
		assertPin("ready", "")
		applyName("renamed")
		assertPin("paused", "name_mismatch")
		if _, err := dialTestJob(t, p, ctx); err == nil {
			t.Fatal("strict session escaped the profile")
		}
		j.PinContinuity = config.PinRename
		assertPin("ready", "name_retained")
		if tag, err := dialTestJob(t, p, ctx); err != nil || tag != "a" {
			t.Fatalf("renamed node did not route: %s %v", tag, err)
		}
		j.MaxAccountsPerNode = 0
		if _, err := p.AcquireJob("accounts", "second"); !errors.Is(err, jobs.ErrUnavailable) {
			t.Fatal("new session bypassed name filter")
		}
		p.memberByTag["a"].shared.blacklistedFast.Store(true)
		assertPin("paused", "blacklisted")
		p.memberByTag["a"].shared.blacklistedFast.Store(false)
		applyName("renamed blocked")
		assertPin("paused", "profile_mismatch")
		applyName("renamed")
		p.profiles["fast"].minQuality = 101
		assertPin("paused", "quality")
		delete(p.memberByTag, "a")
		assertPin("paused", "node_missing")
	}
}
