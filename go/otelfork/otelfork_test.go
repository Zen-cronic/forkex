package otelfork_test

import (
	"context"
	"crypto/rand"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"

	"github.com/Zen-cronic/forkex/go/otelfork"
)

func TestGO9_IDsAreValidAndDifferent(t *testing.T) {
	t.Parallel()
	const routines, each = 8, 500
	generator := otelfork.IDGenerator()
	var mu sync.Mutex
	traces, spans := map[trace.TraceID]bool{}, map[trace.SpanID]bool{}
	var all sync.WaitGroup
	for range routines {
		all.Add(1)
		go func() {
			defer all.Done()
			for range each {
				traceID, root := generator.NewIDs(context.Background())
				child := generator.NewSpanID(context.Background(), traceID)
				if !traceID.IsValid() || !root.IsValid() || !child.IsValid() {
					t.Error("an id is all zeros")
				}
				mu.Lock()
				traces[traceID], spans[root], spans[child] = true, true, true
				mu.Unlock()
			}
		}()
	}
	all.Wait()
	if len(traces) != routines*each || len(spans) != 2*routines*each {
		t.Errorf("%d trace ids and %d span ids, not %d and %d different ones", len(traces), len(spans), routines*each, 2*routines*each)
	}
}

func TestGO9_ATracerProviderTakesTheGenerator(t *testing.T) {
	t.Parallel()
	provider := sdktrace.NewTracerProvider(sdktrace.WithIDGenerator(otelfork.IDGenerator()))
	defer func() { _ = provider.Shutdown(context.Background()) }()
	ctx, parent := provider.Tracer("test").Start(context.Background(), "agent")
	_, child := provider.Tracer("test").Start(ctx, "chat")
	if !parent.SpanContext().IsValid() || !child.SpanContext().IsValid() {
		t.Error("a span's context is not valid")
	}
	if parent.SpanContext().TraceID() != child.SpanContext().TraceID() || parent.SpanContext().SpanID() == child.SpanContext().SpanID() {
		t.Error("a child is not another span of its parent's trace")
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// Not parallel: it takes the process's own source of random bytes away while it runs.
func TestGO9_IDsDoNotComeFromARandomSourceInTheProcess(t *testing.T) {
	real := rand.Reader
	rand.Reader = zeros{}
	defer func() { rand.Reader = real }()
	firstTrace, firstSpan := otelfork.IDGenerator().NewIDs(context.Background())
	secondTrace, secondSpan := otelfork.IDGenerator().NewIDs(context.Background())
	if firstTrace == secondTrace || firstSpan == secondSpan || !firstTrace.IsValid() || !firstSpan.IsValid() {
		t.Error("ids are made of crypto/rand.Reader, not read from /dev/urandom")
	}
}

var reads = regexp.MustCompile(`(?m)^syscr: (\d+)$`)

// readCalls is how many times this process has called read(2). getrandom(2) is not among them.
func readCalls(t *testing.T) int {
	t.Helper()
	text, err := os.ReadFile("/proc/self/io")
	if err != nil {
		t.Skipf("this system does not count a process's reads: %v", err)
	}
	found := reads.FindStringSubmatch(string(text))
	if found == nil {
		t.Skip("this system does not count a process's reads")
	}
	count, err := strconv.Atoi(found[1])
	if err != nil {
		t.Fatal(err)
	}
	return count
}

// A buffer of random bytes would be copied with the memory, and two machines would then draw the same ids.
// Not parallel, so that no other test's reads are counted.
func TestGO9_EachIDIsReadFromTheKernelWhenItIsAskedFor(t *testing.T) {
	const many = 1000
	generator := otelfork.IDGenerator()
	generator.NewIDs(context.Background())
	before := readCalls(t)
	for range many {
		generator.NewIDs(context.Background())
	}
	if made := readCalls(t) - before; made < many {
		t.Errorf("%d reads for %d pairs of ids: they come from a buffer, or not from a file", made, many)
	}
}

func TestGO9_NoConnectionOutlivesARequest(t *testing.T) {
	t.Parallel()
	const many = 5
	var mu sync.Mutex
	opened, left := 0, sync.WaitGroup{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		_, _ = io.WriteString(w, "{}")
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		mu.Lock()
		defer mu.Unlock()
		switch state {
		case http.StateNew:
			opened++
			left.Add(1)
		case http.StateClosed:
			left.Done()
		}
	}
	server.Start()
	defer server.Close()
	client := otelfork.HTTPClient()
	for range many {
		response, err := client.Post(server.URL+"/v1/traces", "application/json", strings.NewReader("{}"))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
	closed := make(chan struct{})
	go func() { left.Wait(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(20 * time.Second):
		t.Fatal("a connection outlives its request")
	}
	mu.Lock()
	defer mu.Unlock()
	if opened != many {
		t.Errorf("%d requests came over %d connections", many, opened)
	}
}
