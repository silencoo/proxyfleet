package config

import (
	"encoding/base64"
	"testing"
)

func TestSubscriptionClashHeadersAndWebProxies(t *testing.T) {
	single := "proxies:\n  - {name: Test, type: trojan, server: sample.example, port: 443, password: dummy}\n"
	for _, c := range []struct {
		n, s string
		want int
	}{
		{"normal", single, 1},
		{"comment", "proxies: # included nodes" + single[8:], 1},
		{"web", "proxies:\n  - {name: first, type: http, server: sample.example, port: 8080}\n  - {name: second, type: https, server: sample.example, port: 443}\n", 2},
		{"base64", base64.StdEncoding.EncodeToString([]byte(single)), 1},
	} {
		nodes, err := ParseSubscriptionContent(c.s)
		if len(nodes) != c.want || err != nil {
			t.Errorf("%s parsed=%d want=%d err=%v", c.n, len(nodes), c.want, err)
		}
	}
}
