package config

import (
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/silencoo/proxyfleet/internal/probetarget"
)

// JobConfig separates a workload's candidate filter from its connection policy.
// Durations are strings in both YAML and the management JSON API.
type JobConfig struct {
	Name               string `yaml:"name" json:"name"`
	Mode               string `yaml:"mode" json:"mode"`
	Selection          string `yaml:"selection" json:"selection"`
	FailurePolicy      string `yaml:"failure_policy,omitempty" json:"failure_policy,omitempty"`
	PinContinuity      string `yaml:"pin_continuity,omitempty" json:"pin_continuity,omitempty"`
	Profile            string `yaml:"profile" json:"profile"`
	Ingress            string `yaml:"ingress,omitempty" json:"ingress,omitempty"`
	Password           string `yaml:"password,omitempty" json:"password,omitempty"`
	Endpoint           string `yaml:"endpoint,omitempty" json:"endpoint,omitempty"`
	TargetURL          string `yaml:"target_url" json:"target_url"`
	Size               int    `yaml:"size" json:"size"`
	Concurrency        int    `yaml:"concurrency" json:"concurrency"`
	Timeout            string `yaml:"timeout" json:"timeout"`
	RefreshInterval    string `yaml:"refresh_interval" json:"refresh_interval"`
	SessionIdleTimeout string `yaml:"session_idle_timeout,omitempty" json:"session_idle_timeout,omitempty"`
	SessionTTL         string `yaml:"session_ttl" json:"session_ttl"`
	MaxSessions        int    `yaml:"max_sessions" json:"max_sessions"`
	MaxAccountsPerNode int    `yaml:"max_accounts_per_node,omitempty" json:"max_accounts_per_node,omitempty"`
	ProbeBatchSize     int    `yaml:"probe_batch_size" json:"probe_batch_size"`
	ProbeConcurrency   int    `yaml:"probe_concurrency" json:"probe_concurrency"`
	MaxResponseBytes   int64  `yaml:"max_response_bytes" json:"max_response_bytes"`
	ExpectedStatus     int    `yaml:"expected_status" json:"expected_status"`
	BodyContains       string `yaml:"body_contains,omitempty" json:"body_contains,omitempty"`
}

const (
	JobSelectionManual = "manual"
	JobSelectionAuto   = "auto"
	PinRename          = "rename"
	PinVerified        = "verified"
	JobFailureStrict   = "strict"
	JobFailureFailover = "failover"
)

func (j JobConfig) EffectiveFailurePolicy() string {
	if j.FailurePolicy == "" {
		return JobFailureStrict
	}
	return j.FailurePolicy
}

func (j JobConfig) AutomaticFailover() bool {
	return j.Mode == "pinned" && (j.SharedIngress() || j.EffectiveIngress() == "endpoint") && j.EffectiveFailurePolicy() == JobFailureFailover
}

func (j JobConfig) EffectiveSelection() string {
	if j.Selection == "" {
		return JobSelectionManual
	}
	return j.Selection
}
func (j JobConfig) AutomaticSelection() bool { return j.EffectiveSelection() == JobSelectionAuto }

func (j JobConfig) RequestTimeout() time.Duration { d, _ := time.ParseDuration(j.Timeout); return d }
func (j JobConfig) RefreshEvery() time.Duration {
	d, _ := time.ParseDuration(j.RefreshInterval)
	return d
}
func (j JobConfig) IdleTimeout() time.Duration {
	d, _ := time.ParseDuration(j.SessionIdleTimeout)
	return d
}

func (j JobConfig) LeaseTTL() time.Duration { d, _ := time.ParseDuration(j.SessionTTL); return d }

// EffectiveIngress preserves pre-existing dedicated-endpoint and direct-node
// jobs. New clients explicitly choose shared; a password also opts YAML into it.
func (j JobConfig) EffectiveIngress() string {
	if j.Ingress != "" {
		return j.Ingress
	}
	if j.Endpoint != "" {
		return "endpoint"
	}
	if j.Password != "" {
		return "shared"
	}
	return "direct"
}
func (j JobConfig) SharedIngress() bool { return j.EffectiveIngress() == "shared" }
func (j JobConfig) DirectIngress() bool { return j.EffectiveIngress() == "direct" }

// This tag is only assigned by authenticated application ingress, never by
// client input. Unknown/retired tags must fail closed in the pool.
const SharedJobInboundPrefix = "app-auth/"

func SharedJobInboundTag(name string) string { return SharedJobInboundPrefix + name }

func ValidApplicationPassword(password string) bool {
	if len(password) < 16 || len(password) > 255 {
		return false
	}
	for _, r := range password {
		if r < 32 || r == 127 {
			return false
		}
	}
	return true
}

func (c *Config) NormalizeJobs() error {
	if len(c.Jobs) > 64 {
		return fmt.Errorf("at most 64 jobs are supported")
	}
	profiles := make(map[string]bool)
	for _, p := range c.Profiles {
		profiles[p.Name] = true
	}
	endpoints := make(map[string]EndpointConfig)
	for _, e := range c.EffectiveEndpoints() {
		endpoints[e.Name] = e
	}
	passwords := make(map[string]bool)
	for _, endpoint := range endpoints {
		if endpoint.Password != "" {
			passwords[endpoint.Password] = true
		}
	}
	seen, usedEndpoints := make(map[string]bool), make(map[string]bool)
	for i := range c.Jobs {
		j := &c.Jobs[i]
		j.Name = strings.ToLower(strings.TrimSpace(j.Name))
		j.Mode = strings.ToLower(strings.TrimSpace(j.Mode))
		j.Selection = strings.ToLower(strings.TrimSpace(j.Selection))
		j.Selection = j.EffectiveSelection()
		j.FailurePolicy = strings.ToLower(strings.TrimSpace(j.FailurePolicy))
		j.FailurePolicy = j.EffectiveFailurePolicy()
		if j.FailurePolicy != JobFailureStrict && j.FailurePolicy != JobFailureFailover {
			return fmt.Errorf("job %q failure_policy must be strict or failover", j.Name)
		}
		if j.Selection != JobSelectionManual && j.Selection != JobSelectionAuto {
			return fmt.Errorf("job %q selection must be manual or auto", j.Name)
		}
		j.PinContinuity = strings.ToLower(strings.TrimSpace(j.PinContinuity))
		switch j.PinContinuity {
		case "":
		case PinRename, PinVerified:
			if j.Mode != "pinned" || j.FailurePolicy != JobFailureStrict || j.AutomaticSelection() {
				return fmt.Errorf("job %q pin_continuity requires strict, manually selected pinned mode", j.Name)
			}
		default:
			return fmt.Errorf("job %q invalid pin_continuity (use rename or verified)", j.Name)
		}
		j.Profile = strings.ToLower(strings.TrimSpace(j.Profile))
		j.Endpoint = strings.ToLower(strings.TrimSpace(j.Endpoint))
		j.Ingress = strings.ToLower(strings.TrimSpace(j.Ingress))
		if j.FailurePolicy == JobFailureFailover && !j.AutomaticFailover() {
			return fmt.Errorf("job %q failover requires pinned mode with shared or endpoint ingress", j.Name)
		}
		if !profileNamePattern.MatchString(j.Name) || seen[j.Name] {
			return fmt.Errorf("job %d has an invalid or duplicate name", i)
		}
		seen[j.Name] = true
		if !profiles[j.Profile] {
			return fmt.Errorf("job %q requires an existing profile", j.Name)
		}
		if j.Mode != "pooled" && j.Mode != "pinned" {
			return fmt.Errorf("job %q mode must be pooled or pinned", j.Name)
		}
		if j.Password != "" {
			if !ValidApplicationPassword(j.Password) {
				return fmt.Errorf("job %q application password must be 16-255 bytes without control characters", j.Name)
			}
			if passwords[j.Password] {
				return fmt.Errorf("job %q application password must be unique and different from endpoint passwords", j.Name)
			}
			passwords[j.Password] = true
		}
		switch j.EffectiveIngress() {
		case "shared":
			primary := c.PrimaryEndpoint()
			if j.Endpoint != "" || (c.Mode != "pool" && c.Mode != "hybrid") || !primary.EnabledValue() || primary.Profile != "" {
				return fmt.Errorf("shared job %q requires an enabled unfiltered primary endpoint in pool/hybrid mode and no dedicated endpoint", j.Name)
			}
			if primary.Username == "" || primary.Password == "" {
				return fmt.Errorf("shared job %q requires authentication on the primary endpoint; anonymous fallback is not allowed", j.Name)
			}
			if !ValidApplicationPassword(j.Password) {
				return fmt.Errorf("job %q requires a unique application password (16-255 bytes)", j.Name)
			}
		case "endpoint":
			e, ok := endpoints[j.Endpoint]
			if (c.Mode != "pool" && c.Mode != "hybrid") || !ok || !e.EnabledValue() || e.Profile != j.Profile || usedEndpoints[j.Endpoint] {
				return fmt.Errorf("job %q requires its own enabled endpoint bound to the same profile in pool/hybrid mode", j.Name)
			}
			if j.Mode == "pinned" && !ValidSessionCredentials(e.Username, e.Password) {
				return fmt.Errorf("pinned job %q endpoint requires a username (1-118 bytes, no colon/control characters) and password (1-255 bytes)", j.Name)
			}
			usedEndpoints[j.Endpoint] = true
		case "direct":
			if j.Mode != "pinned" || j.Endpoint != "" || (c.Mode != "multi-port" && c.Mode != "hybrid") {
				return fmt.Errorf("direct job %q requires pinned mode and multi-port/hybrid with no endpoint", j.Name)
			}
		default:
			return fmt.Errorf("job %q ingress must be shared, endpoint or direct", j.Name)
		}
		j.TargetURL = strings.TrimSpace(j.TargetURL)
		if j.AutomaticSelection() || j.TargetURL != "" {
			u, err := url.Parse(j.TargetURL)
			if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Fragment != "" || len(j.TargetURL) > 4096 {
				return fmt.Errorf("job %q requires an HTTP(S) target_url without credentials or fragment for automatic selection", j.Name)
			}
			if _, ready, err := probetarget.Parse(j.TargetURL); err != nil || !ready {
				return fmt.Errorf("job %q has an invalid target_url", j.Name)
			}
		}
		if j.AutomaticSelection() && j.Size == 0 {
			j.Size = 5
		}
		if j.Concurrency == 0 {
			j.Concurrency = 8
		}
		if j.MaxSessions == 0 {
			j.MaxSessions = 1024
		}
		if j.MaxAccountsPerNode < 0 || j.MaxAccountsPerNode > 4096 {
			return fmt.Errorf("job %q max_accounts_per_node must be between 0 (unlimited) and 4096", j.Name)
		}
		if j.ProbeBatchSize == 0 {
			j.ProbeBatchSize = 32
		}
		if j.ProbeConcurrency == 0 {
			j.ProbeConcurrency = 4
		}
		if j.MaxResponseBytes == 0 {
			j.MaxResponseBytes = 2 << 20
		}
		if j.ExpectedStatus == 0 {
			j.ExpectedStatus = 200
		}
		if j.Size < 0 || j.Size > 64 || j.Concurrency < 1 || j.Concurrency > 1024 || j.MaxSessions < 1 || j.MaxSessions > 4096 || j.ProbeBatchSize < 1 || (j.AutomaticSelection() && j.ProbeBatchSize < j.Size) || j.ProbeBatchSize > 256 || j.ProbeConcurrency < 1 || j.ProbeConcurrency > 16 || j.MaxResponseBytes < 1 || j.MaxResponseBytes > 8<<20 || j.ExpectedStatus < 200 || j.ExpectedStatus > 299 || len(j.BodyContains) > 4096 {
			return fmt.Errorf("job %q has out-of-range limits (probe_batch_size must also be >= size)", j.Name)
		}
		for _, field := range []struct {
			value    *string
			fallback string
			min, max time.Duration
		}{
			{&j.Timeout, "15s", 100 * time.Millisecond, 2 * time.Minute},
			{&j.RefreshInterval, "10m", time.Minute, 24 * time.Hour},
			{&j.SessionTTL, "0", time.Minute, 7 * 24 * time.Hour},
			{&j.SessionIdleTimeout, "0", time.Minute, 30 * 24 * time.Hour},
		} {
			if *field.value == "" {
				*field.value = field.fallback
			}
			d, err := time.ParseDuration(*field.value)
			if (field.value == &j.SessionTTL || field.value == &j.SessionIdleTimeout) && err == nil && d == 0 {
				*field.value = "0"
				continue
			}
			if err != nil || d < field.min || d > field.max {
				return fmt.Errorf("job %q has an invalid duration", j.Name)
			}
		}
		if j.PinContinuity == PinVerified && (j.LeaseTTL() != 0 || j.DirectIngress()) {
			return fmt.Errorf("job %q verified continuity requires permanent shared or endpoint bindings", j.Name)
		}
		if j.IdleTimeout() > 0 && (j.Mode != "pinned" || j.DirectIngress()) {
			return fmt.Errorf("job %q: session_idle_timeout requires pinned shared or endpoint ingress", j.Name)
		}
	}
	return nil
}

const SessionUsernameSeparator = "-session-"

// Session IDs are portable across HTTP Basic auth, SOCKS5, and proxy URLs.
func ValidProxySessionID(session string) bool {
	if len(session) < 1 || len(session) > 128 {
		return false
	}
	for _, c := range session {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func ProxySessionID(base, username string) (string, bool) {
	session, ok := strings.CutPrefix(username, base+SessionUsernameSeparator)
	return session, ok && base != "" && ValidProxySessionID(session)
}

func ValidSessionCredentials(username, password string) bool {
	if len(username) == 0 || len(username)+len(SessionUsernameSeparator)+128 > 255 || len(password) == 0 || len(password) > 255 || strings.Contains(username, ":") {
		return false
	}
	for _, c := range username + password {
		if c < 32 || c == 127 {
			return false
		}
	}
	return true
}
