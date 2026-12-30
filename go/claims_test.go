package forkex

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

// counting answers as the service does, but for its books. It refuses a list of more than 10,000, as the service does.
type counting struct {
	seq    int
	missed int
}

func (l *counting) RoundTrip(r *http.Request) (*http.Response, error) {
	var asked struct {
		Open   []string
		Missed int
	}
	if err := json.NewDecoder(r.Body).Decode(&asked); err != nil {
		return nil, err
	}
	status, body := http.StatusOK, `{"settled":"recorded"}`
	switch {
	case strings.HasSuffix(r.URL.Path, "/settle"):
	case len(asked.Open) > 10_000:
		status, body = http.StatusBadRequest, `{"error":"open must be a list"}`
	default:
		l.seq++
		l.missed = asked.Missed
		body = fmt.Sprintf(`{"granted":{"epoch":"many/0123456789abcdef01234567","seq":%d}}`, 10_001+l.seq)
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
}

// Settlements that the ledger refuses stay open for good. They must not end all counting.
func TestMoreOpenOperationsThanTheLedgerTakesHoldNoClaimBack(t *testing.T) {
	t.Parallel()
	l := &counting{}
	c := New(Options{URL: "http://ledger", Run: "many", HTTP: &http.Client{Transport: l}})
	c.epoch, c.last = "many/0123456789abcdef01234567", 10_001
	for seq := range int64(10_001) {
		op := &operation{epoch: c.epoch, seq: seq + 1}
		c.open[op.key()] = op
	}
	_, _ = Do(context.Background(), c, "chat", Describe[string]{}, func(_ context.Context, op Operation) (string, error) {
		if op.Key == "" {
			t.Error("the work ran without a claim, and the ledger can be reached")
		}
		return "", nil
	})
	if l.missed != 1 {
		t.Errorf("the ledger heard of %d missed operations, and one open one was not told", l.missed)
	}
}

type garbled struct{}

func (garbled) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("{}"))}, nil
}

// With 10,000 of each, the lists of open operations in the kept claims would take more than a gigabyte.
func TestAKeptClaimHoldsNoListOfOpenOperations(t *testing.T) {
	t.Parallel()
	c := New(Options{URL: "http://ledger", Run: "kept", HTTP: &http.Client{Transport: garbled{}}})
	c.epoch = "kept/0123456789abcdef01234567"
	op := &operation{epoch: c.epoch, seq: 1}
	c.open[op.key()] = op
	for range 3 {
		_, _ = Do(context.Background(), c, "chat", Describe[string]{}, func(context.Context, Operation) (string, error) { return "", nil })
	}
	if len(c.unanswered) != 3 {
		t.Fatalf("%d claims are kept, not 3", len(c.unanswered))
	}
	for kept := range c.unanswered {
		if kept.Open != nil {
			t.Errorf("a kept claim holds the list %v", kept.Open)
		}
	}
}
