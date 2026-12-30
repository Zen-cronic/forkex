package forkex_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"

	forkex "github.com/Zen-cronic/forkex/go"
)

// service is the real one, run by Node with its ledger in memory.
type service struct {
	t                          *testing.T
	Agent, Peer, Host, Control string
}

// machine is one that a run is declared with. A copy has the machine it was forked from, and when its point was ready.
type machine struct {
	Machine string  `json:"machine"`
	From    *string `json:"from"`
	At      *int64  `json:"at,omitempty"`
}

type report struct {
	Verdict    string
	Count      int
	Operations []struct {
		Epoch, Machine, Name string
		Seq                  int
		Outcome, Response    *string
		From                 *string
	}
	Epochs []struct {
		ID, Machine string
		Parent      *string
		At          *int
		Closed      int
		Operations  int
		Lacks       []int
	}
	Problems []struct{ Kind, Detail string }
}

func (r report) kinds() []string {
	kinds := []string{}
	for _, problem := range r.Problems {
		kinds = append(kinds, problem.Kind)
	}
	return kinds
}

// answers are the provider's ids that the ledger counts, in order.
func (r report) answers() []string {
	ids := []string{}
	for _, operation := range r.Operations {
		if operation.Response != nil {
			ids = append(ids, *operation.Response)
		}
	}
	slices.Sort(ids)
	return ids
}

func newService(t *testing.T) *service {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed, and the real service needs it")
	}
	command := exec.Command(node, "testdata/service.mjs")
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		stdin.Close() // it ends when its input does
		_ = command.Wait()
	})
	line, err := bufio.NewReader(stdout).ReadBytes('\n')
	s := &service{t: t}
	if err == nil {
		err = json.Unmarshal(line, s)
	}
	if err != nil {
		stdin.Close()
		_ = command.Wait()
		t.Fatalf("the service did not start: %v\n%s", err, stderr.String())
	}
	s.isNow("source")
	return s
}

func (s *service) ask(method, address string, body any, into any) {
	s.t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		s.t.Fatal(err)
	}
	r, err := http.NewRequest(method, address, bytes.NewReader(raw))
	if err != nil {
		s.t.Fatal(err)
	}
	response, err := patient().Do(r)
	if err != nil {
		s.t.Fatal(err)
	}
	defer response.Body.Close()
	said, err := io.ReadAll(response.Body)
	if err != nil {
		s.t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		s.t.Fatalf("%s %s: %d %.200s", method, r.URL.Path, response.StatusCode, said)
	}
	if into != nil {
		if err := json.Unmarshal(said, into); err != nil {
			s.t.Fatal(err)
		}
	}
}

// isNow makes the process under test another machine from this moment on, as a copy is to the service.
func (s *service) isNow(name string) {
	s.t.Helper()
	s.ask("POST", s.Control+"/agent?machine="+url.QueryEscape(name), nil, nil)
}

// forked makes the process under test a copy, and says when that was by the service's clock.
func (s *service) forked(name string) (at int64) {
	s.t.Helper()
	var health struct{ Now int64 }
	s.ask("GET", s.Host+"/healthz", nil, &health)
	s.isNow(name)
	return health.Now
}

func (s *service) declare(run string, machines ...machine) {
	s.t.Helper()
	s.ask("POST", s.Host+"/forkex/expect?run="+run, machines, nil)
}

func (s *service) report(run string) (r report) {
	s.t.Helper()
	s.ask("GET", s.Host+"/forkex/report?run="+run, nil, &r)
	return r
}

type fact map[string]any

// goesOn is what the machine `name` does by itself after it was copied: it finishes what was under way and is done.
func (s *service) goesOn(name, run string, answers map[string]string) {
	s.t.Helper()
	s.ask("POST", s.Control+"/peer?machine="+url.QueryEscape(name), nil, nil)
	in, last := "", 0
	for _, operation := range s.report(run).Operations {
		if operation.Machine != name || operation.From != nil {
			continue
		}
		in, last = operation.Epoch, max(last, operation.Seq)
	}
	if in == "" {
		s.t.Fatalf("%s has claimed nothing", name)
	}
	for _, operation := range s.report(run).Operations {
		if operation.Machine != name || operation.Outcome != nil {
			continue
		}
		key := fmt.Sprintf("%d", operation.Seq)
		answer, ok := answers[key]
		if !ok {
			answer = "source-" + key
		}
		s.ask("POST", s.Peer+"/forkex/settle", fact{"run": run, "epoch": operation.Epoch, "seq": operation.Seq, "current": in, "last": last,
			"nonce": name + "-settles-" + key, "outcome": "ok", "response": answer}, nil)
	}
	s.ask("POST", s.Peer+"/forkex/present", fact{"run": run, "epoch": in, "last": last, "nonce": name + "-is-done", "missed": 0, "open": []string{}, "came": nil}, nil)
}

func alone(name string) machine { return machine{Machine: name} }

func copyOf(source, name string, at int64) machine {
	return machine{Machine: name, From: &source, At: &at}
}

// verified says that the run is, with exactly these answers of the provider counted.
func (s *service) verified(run string, answers ...string) report {
	s.t.Helper()
	r := s.report(run)
	if r.Verdict != "VERIFIED" {
		s.t.Errorf("the run is %s: %v", r.Verdict, r.Problems)
	}
	slices.Sort(answers)
	if r.Count != len(answers) || !slices.Equal(r.answers(), answers) {
		s.t.Errorf("the ledger counts %d calls, %v, not %d, %v", r.Count, r.answers(), len(answers), answers)
	}
	return r
}

func numbered(prefix string, many int) []string {
	var ids []string
	for i := range many {
		ids = append(ids, fmt.Sprintf("%s-%d", prefix, i))
	}
	return ids
}

func TestGO8_OneMachineIsVerifiedWithEachCallCounted(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, told := newClient(s.Agent, "one-machine")
	allClaimed(t, callAll(t, c, "msg", 40))
	closed(t, c)
	s.declare("one-machine", alone("source"))
	r := s.verified("one-machine", numbered("msg", 40)...)
	if len(r.Epochs) != 1 || r.Epochs[0].Operations != 40 || r.Epochs[0].Closed != 1 {
		t.Errorf("the machine has %d epochs, not one closed one with 40 operations", len(r.Epochs))
	}
	if told.count() != 0 {
		t.Errorf("%d problems told", told.count())
	}
}

func TestGO8_ACopyIsVerifiedWithEachCallCountedOnce(t *testing.T) {
	t.Parallel()
	for name, closes := range map[string]bool{"of a machine at work": false, "of a machine that was done": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			c, _ := newClient(s.Agent, "copy")
			call(t, c, "source-a")
			call(t, c, "source-b")
			if closes {
				closed(t, c)
			}
			at := s.forked("child")
			if !closes {
				s.goesOn("source", "copy", nil)
			}
			allClaimed(t, callAll(t, c, "child", 10))
			closed(t, c)
			s.declare("copy", alone("source"), copyOf("source", "child", at))
			r := s.verified("copy", append(numbered("child", 10), "source-a", "source-b")...)
			if len(r.Epochs) != 2 {
				t.Fatalf("%d epochs, not one for each machine", len(r.Epochs))
			}
			child := r.Epochs[1]
			if child.Machine != "child" || child.Parent == nil || *child.Parent != r.Epochs[0].ID || child.At == nil || *child.At != 2 || child.Operations != 10 {
				t.Errorf("the copy's epoch is not one of 10 operations that left its source's after 2")
			}
		})
	}
}

// Both machines finish a call that was open at the capture. Two answers of the provider are two calls, and one is one.
func TestGO8_ACallThatWasOpenAtTheCaptureIsFinishedByBoth(t *testing.T) {
	t.Parallel()
	for name, same := range map[string]bool{"with an answer each": false, "with the same answer": true} {
		for order, sourceFirst := range map[string]bool{"the source first": true, "the copy first": false} {
			t.Run(name+", "+order, func(t *testing.T) {
				t.Parallel()
				s := newService(t)
				c, told := newClient(s.Agent, "open")
				call(t, c, "before")
				finish := open(t, c) // the source's second operation
				at := s.forked("child")
				want, childs := []string{"before", "source-2", "child-2", "after"}, "child-2"
				if same {
					want, childs = []string{"before", "source-2", "after"}, "source-2"
				}
				if sourceFirst {
					s.goesOn("source", "open", nil)
				}
				finish(childs)
				call(t, c, "after")
				closed(t, c)
				if !sourceFirst {
					s.goesOn("source", "open", nil)
				}
				s.declare("open", alone("source"), copyOf("source", "child", at))
				s.verified("open", want...)
				if told.count() != 0 {
					t.Errorf("%d problems told", told.count())
				}
			})
		}
	}
}

func TestGO8_ManyCallsAreOpenAtTheCaptureWhileOthersBegin(t *testing.T) {
	t.Parallel()
	const many = 8
	s := newService(t)
	c, _ := newClient(s.Agent, "many-open")
	var finishes []func(string)
	for range many {
		finishes = append(finishes, open(t, c))
	}
	at := s.forked("child")
	s.goesOn("source", "many-open", nil)
	var all sync.WaitGroup
	for i, finish := range finishes {
		all.Add(1)
		go func() { defer all.Done(); finish(fmt.Sprintf("inherited-%d", i)) }()
	}
	allClaimed(t, callAll(t, c, "new", many))
	all.Wait()
	closed(t, c)
	s.declare("many-open", alone("source"), copyOf("source", "child", at))
	want := append(numbered("inherited", many), numbered("new", many)...)
	for i := range many {
		want = append(want, fmt.Sprintf("source-%d", i+1))
	}
	s.verified("many-open", want...)
}

func TestGO8_ACopyThatDoesNothingOnlyCloses(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, _ := newClient(s.Agent, "quiet")
	call(t, c, "msg-1")
	at := s.forked("child")
	s.goesOn("source", "quiet", nil)
	closed(t, c)
	s.declare("quiet", alone("source"), copyOf("source", "child", at))
	if r := s.verified("quiet", "msg-1"); len(r.Epochs) != 2 {
		t.Errorf("%d epochs, not one for each machine", len(r.Epochs))
	}
}

func TestGO8_ACopyOfACopyIsVerified(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, _ := newClient(s.Agent, "generations")
	allClaimed(t, callAll(t, c, "source", 3))
	closed(t, c)
	first := s.forked("child")
	call(t, c, "child-0")
	closed(t, c)
	second := s.forked("grandchild")
	allClaimed(t, callAll(t, c, "grandchild", 2))
	closed(t, c)
	s.declare("generations", alone("source"), copyOf("source", "child", first), copyOf("child", "grandchild", second))
	r := s.verified("generations", append(numbered("source", 3), "child-0", "grandchild-0", "grandchild-1")...)
	if len(r.Epochs) != 3 || r.Epochs[2].At == nil || *r.Epochs[2].At != 1 {
		t.Errorf("the last of %d epochs did not leave the one before it after its one operation", len(r.Epochs))
	}
}

// relay stands between the client and the service. It passes each request on, and drops the answers it is told to.
func relay(t *testing.T, to string, drops func(path string) bool) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return
		}
		response, err := patient().Post(to+r.URL.Path, "application/json", bytes.NewReader(body))
		if err != nil {
			t.Errorf("the service did not answer the relay: %v", err)
			cut(w)
			return
		}
		defer response.Body.Close()
		said, _ := io.ReadAll(response.Body)
		if drops(strings.TrimPrefix(r.URL.Path, "/forkex/")) {
			cut(w)
			return
		}
		w.WriteHeader(response.StatusCode)
		_, _ = w.Write(said)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// The machine is copied when the ledger has done what it was asked and its answer is still on the way. The copy
// never hears it, and sends the same request again under its own name.
func TestGO8_TheCaptureFallsBetweenARequestAndItsAnswer(t *testing.T) {
	t.Parallel()
	for name, at := range map[string]struct {
		path  string
		n     int
		want  []string
		lacks []int
	}{
		"of the first claim":  {"claim", 1, []string{"source-1", "msg-1", "msg-2"}, []int{}},
		"of a later claim":    {"claim", 2, []string{"msg-1", "source-2", "msg-2"}, []int{2}},
		"of a settlement":     {"settle", 1, []string{"msg-1", "msg-2"}, []int{}},
		"of the source's end": {"present", 1, []string{"msg-1", "msg-2"}, []int{}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			var mu sync.Mutex
			heard, ready := map[string]int{}, int64(0)
			between := relay(t, s.Agent, func(path string) bool {
				mu.Lock()
				defer mu.Unlock()
				heard[path]++
				if path != at.path || heard[path] != at.n {
					return false
				}
				ready = s.forked("child")
				return true
			})
			c, _ := newClient(between, "between")
			call(t, c, "msg-1")
			call(t, c, "msg-2")
			closed(t, c)
			if at.path != "present" {
				s.goesOn("source", "between", nil)
			}
			mu.Lock()
			defer mu.Unlock()
			s.declare("between", alone("source"), copyOf("source", "child", ready))
			r := s.verified("between", at.want...)
			if len(r.Epochs) != 2 {
				t.Fatalf("%d epochs, not one for each machine", len(r.Epochs))
			}
			if !slices.Equal(r.Epochs[1].Lacks, at.lacks) {
				t.Errorf("the copy sent the claims of %v again, and not of %v", r.Epochs[1].Lacks, at.lacks)
			}
		})
	}
}

func TestGO8_LostAnswersChangeNothing(t *testing.T) {
	t.Parallel()
	s := newService(t)
	var mu sync.Mutex
	heard := 0
	between := relay(t, s.Agent, func(string) bool {
		mu.Lock()
		defer mu.Unlock()
		heard++
		return heard%2 == 1 // every other one, so that each request is answered at its second try
	})
	c, _ := newClient(between, "lossy")
	for i := range 6 {
		call(t, c, fmt.Sprintf("msg-%d", i))
	}
	closed(t, c)
	s.declare("lossy", alone("source"))
	s.verified("lossy", numbered("msg", 6)...)
}

// The ledger counted the first claim, and the client never heard so. That claim made the epoch, so the close belongs in it.
func TestGO8_AFirstClaimCountedUnheardIsClosedInItsOwnEpoch(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("unheard-only", alone("source"))
	c, _ := newClient(unheardClaims(t, s, 1, 3), "unheard-only") // a claim is tried 3 times
	if key := call(t, c, "msg-1"); key != "" {
		t.Fatalf("the work was given the key %s, and no answer arrived", key)
	}
	if r := s.report("unheard-only"); len(r.Epochs) != 1 || r.Epochs[0].Operations != 1 {
		t.Fatalf("the ledger has %d epochs, not one with the lost claim", len(r.Epochs))
	}
	closed(t, c)
	r := s.report("unheard-only")
	if slices.Contains(r.kinds(), "unclosed") || slices.Contains(r.kinds(), "restarted") {
		t.Errorf("Close returned nil, and the report has %v", r.kinds())
	}
	if len(r.Epochs) != 1 {
		t.Fatalf("one process has %d epochs", len(r.Epochs))
	}
	if r.Epochs[0].Closed != 1 {
		t.Errorf("Close returned nil, and the epoch has closed: %d", r.Epochs[0].Closed)
	}
}

func TestGO8_WorkAfterCloseCountsOnceTheMachineIsClosedAgain(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("reopened", alone("source"))
	c, _ := newClient(s.Agent, "reopened")
	call(t, c, "msg-0")
	closed(t, c)
	s.verified("reopened", "msg-0")
	call(t, c, "msg-1")
	if r := s.report("reopened"); r.Verdict != "UNVERIFIED" || !slices.Contains(r.kinds(), "unclosed") {
		t.Errorf("the run is %s with %v, and the machine works again", r.Verdict, r.kinds())
	}
	closed(t, c)
	s.verified("reopened", "msg-0", "msg-1")
}

func TestGO8_AMachineThatDidNothingIsVerifiedAndMayStillBegin(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("idle", alone("source"))
	c, _ := newClient(s.Agent, "idle")
	closed(t, c)
	s.verified("idle")
	call(t, c, "msg-1")
	closed(t, c)
	s.verified("idle", "msg-1")
}

func TestGO2_ARunWithAMissedOperationIsNotVerified(t *testing.T) {
	t.Parallel()
	for name, others := range map[string]int{"beside others": 2, "the only one": 0} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("missed", alone("source"))
			c, _ := newClient(s.Agent, "missed")
			s.ask("POST", s.Control+"/agent", nil, nil) // the service knows no machine at this address, and refuses it
			if key := call(t, c, "unseen"); key != "" {
				t.Errorf("the work was given the key %s, and the claim was refused", key)
			}
			s.isNow("source")
			for i := range others {
				call(t, c, fmt.Sprintf("msg-%d", i))
			}
			closed(t, c)
			r := s.report("missed")
			if r.Verdict != "UNVERIFIED" || r.Count != others || !slices.Equal(slices.Compact(r.kinds()), []string{"missed"}) {
				t.Errorf("the run is %s with %d calls and %v, not UNVERIFIED with %d for a missed one", r.Verdict, r.Count, r.kinds(), others)
			}
		})
	}
}

func TestGO1_FailedWorkLeavesTheRunUncertain(t *testing.T) {
	t.Parallel()
	for name, work := range map[string]func(context.Context, forkex.Operation) (reply, error){
		"an error": func(context.Context, forkex.Operation) (reply, error) { return reply{}, errProvider },
		"a panic":  func(context.Context, forkex.Operation) (reply, error) { panic("out of cheese") },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("uncertain", alone("source"))
			c, _ := newClient(s.Agent, "uncertain")
			func() {
				defer func() { _ = recover() }()
				_, _ = forkex.Do(context.Background(), c, "chat", chat, work)
			}()
			closed(t, c)
			r := s.report("uncertain")
			if r.Verdict != "UNVERIFIED" || r.Count != 1 || !slices.Equal(r.kinds(), []string{"uncertain"}) {
				t.Errorf("the run is %s with %d calls and %v, not UNVERIFIED with one uncertain", r.Verdict, r.Count, r.kinds())
			}
		})
	}
}
