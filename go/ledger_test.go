package forkex_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"

	forkex "github.com/Zen-cronic/forkex/go"
)

// patience is how long a test waits for something that must happen. It only ends tests that hang.
const patience = 60 * time.Second

// came is where a copy's memory was when it learned that it is one.
type came struct {
	Epoch string `json:"epoch"`
	Last  int    `json:"last"`
}

// request is one request as the ledger saw it. Which fields are set depends on the path.
type request struct {
	Path     string   `json:"-"` // claim, settle or present
	N        int      `json:"-"` // its number among the requests to this path, from 1
	Raw      string   `json:"-"`
	Run      string   `json:"run"`
	Epoch    *string  `json:"epoch"`
	Last     int      `json:"last"`
	Nonce    string   `json:"nonce"`
	Name     string   `json:"name"`
	Input    string   `json:"input"`
	Missed   int      `json:"missed"`
	Open     []string `json:"open"`
	Came     *came    `json:"came"`
	Seq      int      `json:"seq"`
	Current  string   `json:"current"`
	Outcome  string   `json:"outcome"`
	Response *string  `json:"response"`
}

func (r request) epoch() string {
	if r.Epoch == nil {
		return "null"
	}
	return *r.Epoch
}

func (r request) response() string {
	if r.Response == nil {
		return "null"
	}
	return *r.Response
}

// operation is the ledger's name for the operation that a settlement is about.
func (r request) operation() string { return fmt.Sprintf("%s#%d", r.epoch(), r.Seq) }

// fields are what each route insists on, as the service does.
var fields = map[string]map[string]string{
	"claim":   {"run": "text", "epoch": "text or null", "last": "count", "nonce": "text", "name": "text", "input": "text", "missed": "count", "open": "list"},
	"settle":  {"run": "text", "epoch": "text", "seq": "count", "current": "text", "last": "count", "nonce": "text", "outcome": "outcome", "response": "text or null"},
	"present": {"run": "text", "epoch": "text or null", "last": "count", "nonce": "text", "missed": "count", "open": "list", "came": "came or null"},
}

func isText(value any) bool {
	text, ok := value.(string)
	return ok && text != "" && len(utf16.Encode([]rune(text))) <= 512
}

func isCount(value any) bool {
	number, ok := value.(float64)
	return ok && number >= 0 && number == float64(int64(number))
}

// fits says whether the service would take this value.
func fits(value any, kind string) bool {
	switch kind {
	case "text":
		return isText(value)
	case "text or null":
		return value == nil || isText(value)
	case "count":
		return isCount(value)
	case "outcome":
		return value == "ok" || value == "error"
	case "list":
		list, ok := value.([]any)
		return ok && !slices.ContainsFunc(list, func(item any) bool { return !isText(item) })
	default:
		where, ok := value.(map[string]any)
		return value == nil || ok && isText(where["epoch"]) && isCount(where["last"])
	}
}

func parse(path string, raw []byte) (request, error) {
	known, ok := fields[path]
	if !ok {
		return request{}, errors.New("no such route")
	}
	var loose map[string]any
	if err := json.Unmarshal(raw, &loose); err != nil {
		return request{}, errors.New("the body is not a JSON object")
	}
	for name, kind := range known {
		if value, there := loose[name]; !there || !fits(value, kind) {
			return request{}, fmt.Errorf("%s must be there and be: %s", name, kind)
		}
	}
	seen := request{Path: path, Raw: string(raw)}
	return seen, json.Unmarshal(raw, &seen)
}

// move is what the stand-in does with a request instead of answering it as a ledger does.
type move struct {
	kind   string
	status int
	body   string
}

var (
	answer  = move{}                // as a ledger does
	lose    = move{kind: "lose"}    // the request never arrives, and the connection breaks
	unheard = move{kind: "unheard"} // the ledger does what was asked, and its answer is lost
)

func say(status int, body string) move { return move{kind: "say", status: status, body: body} }

type epoch struct {
	parent  string
	last    int
	grants  map[string]int    // by nonce
	settled map[string]string // the nonce by operation
}

// ledger stands in for the real one. It keeps the same books for one run, can play a machine that turns out to be a
// copy, and can lose, delay and garble what it is told to.
type ledger struct {
	URL string

	t           *testing.T
	mu          sync.Mutex
	epochs      map[string]*epoch
	here        map[string]bool
	branches    map[string]string
	begun       map[string]string // first epochs by nonce
	seen        []request
	counts      map[string]int // the requests to each path
	connections int
	restless    bool // each claim comes from yet another copy
	script      func(request) move
	form        func(run string, n int) string // how it names its epochs, epochOf unless a test says otherwise
}

func newLedger(t *testing.T) *ledger {
	t.Helper()
	l := &ledger{t: t, epochs: map[string]*epoch{}, here: map[string]bool{}, branches: map[string]string{}, begun: map[string]string{}, counts: map[string]int{}, form: epochOf}
	server := httptest.NewUnstartedServer(http.HandlerFunc(l.serve))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			l.mu.Lock()
			l.connections++
			l.mu.Unlock()
		}
	}
	server.Start()
	t.Cleanup(server.Close)
	l.URL = server.URL
	return l
}

func cut(w http.ResponseWriter) {
	connection, _, err := w.(http.Hijacker).Hijack()
	if err == nil {
		connection.Close()
	}
}

func (l *ledger) serve(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return // the client gave up while it was sending
	}
	path := strings.TrimPrefix(r.URL.Path, "/forkex/")
	seen, err := parse(path, raw)
	if err != nil || r.Method != http.MethodPost {
		l.t.Errorf("the service would refuse %s %s: %v", r.Method, r.URL.Path, err)
		http.Error(w, `{"error":"refused"}`, http.StatusBadRequest)
		return
	}
	l.mu.Lock()
	l.counts[path]++
	seen.N = l.counts[path]
	l.seen = append(l.seen, seen)
	script := l.script
	l.mu.Unlock()

	next := answer
	if script != nil {
		next = script(seen) // may wait
	}
	switch next.kind {
	case "lose":
		cut(w)
		return
	case "say":
		w.WriteHeader(next.status)
		_, _ = io.WriteString(w, next.body)
		return
	}
	said, err := l.work(seen)
	if err != nil {
		l.t.Errorf("the ledger refuses a %s: %v", path, err)
		http.Error(w, `{"error":"refused"}`, http.StatusBadRequest)
		return
	}
	if next.kind == "unheard" {
		cut(w)
		return
	}
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(said)
}

// epochOf is the name of the nth epoch of a run, in the form of the service: the run, a slash and 24 hexadecimal digits.
func epochOf(run string, n int) string { return fmt.Sprintf("%s/%024x", run, n) }

func (l *ledger) newEpoch(run, parent string) string {
	name := l.form(run, len(l.epochs)+1)
	l.epochs[name] = &epoch{parent: parent, grants: map[string]int{}, settled: map[string]string{}}
	l.here[name] = true
	return name
}

// own is the epoch of this machine that a request belongs to, and whether it is another than the request names.
func (l *ledger) own(r request) (name string, forked bool, err error) {
	if r.Epoch == nil {
		if l.begun[r.Nonce] == "" {
			l.begun[r.Nonce] = l.newEpoch(r.Run, "")
		}
		return l.begun[r.Nonce], false, nil
	}
	if l.epochs[*r.Epoch] == nil {
		return "", false, fmt.Errorf("no epoch %s", *r.Epoch)
	}
	if l.here[*r.Epoch] {
		return *r.Epoch, false, nil
	}
	if l.branches[*r.Epoch] == "" {
		l.branches[*r.Epoch] = l.newEpoch(r.Run, *r.Epoch)
	}
	return l.branches[*r.Epoch], true, nil
}

func (l *ledger) work(r request) (any, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	type object map[string]any
	if r.Path == "settle" {
		of := l.epochs[*r.Epoch]
		if of == nil || r.Seq < 1 || r.Seq > of.last {
			return nil, fmt.Errorf("%s was never claimed", r.operation())
		}
		if l.epochs[r.Current] == nil {
			return nil, fmt.Errorf("no epoch %s", r.Current)
		}
		before, settled := of.settled[r.operation()]
		if settled && before != r.Nonce {
			return nil, fmt.Errorf("%s was settled twice, with two nonces", r.operation())
		}
		of.settled[r.operation()] = r.Nonce
		if settled {
			return object{"settled": "copy"}, nil
		}
		return object{"settled": "recorded"}, nil
	}
	if r.Path == "claim" && l.restless && r.Epoch != nil {
		l.here, l.branches = map[string]bool{}, map[string]string{}
	}
	name, forked, err := l.own(r)
	if err != nil {
		return nil, err
	}
	if r.Path == "present" {
		return object{"epoch": name}, nil
	}
	if forked {
		return object{"forked": object{"epoch": name, "parent": *r.Epoch, "at": r.Last}}, nil
	}
	in := l.epochs[name]
	if in.grants[r.Nonce] == 0 {
		in.last++
		in.grants[r.Nonce] = in.last
	}
	return object{"granted": object{"epoch": name, "seq": in.grants[r.Nonce]}}, nil
}

// becomeCopy makes every caller a machine that was forked at this moment from the one it was.
func (l *ledger) becomeCopy() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.here, l.branches = map[string]bool{}, map[string]string{}
}

// onEach says what to do with each request from now on. The function may wait, which delays the answer.
func (l *ledger) onEach(script func(request) move) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.script = script
}

// on does the same for the requests to one path, and answers the others.
func (l *ledger) on(path string, script func(request) move) {
	l.onEach(func(r request) move {
		if r.Path == path {
			return script(r)
		}
		return answer
	})
}

func (l *ledger) at(path string) []request {
	var found []request
	for _, r := range l.seen {
		if r.Path == path {
			found = append(found, r)
		}
	}
	return found
}

// all are the requests so far, in the order they arrived.
func (l *ledger) all() []request {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.seen)
}

func (l *ledger) claims() []request   { l.mu.Lock(); defer l.mu.Unlock(); return l.at("claim") }
func (l *ledger) settles() []request  { l.mu.Lock(); defer l.mu.Unlock(); return l.at("settle") }
func (l *ledger) presents() []request { l.mu.Lock(); defer l.mu.Unlock(); return l.at("present") }

// books are how many epochs there are, and how many operations of one were granted and settled.
func (l *ledger) books(name string) (epochs, granted, settled int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if in := l.epochs[name]; in != nil {
		granted, settled = in.last, len(in.settled)
	}
	return len(l.epochs), granted, settled
}

// lastOf is the last of some requests, of which there must be one.
func lastOf(t *testing.T, requests []request) request {
	t.Helper()
	if len(requests) == 0 {
		t.Fatal("the ledger got no such request")
	}
	return requests[len(requests)-1]
}

// Clients

// problems keeps what the client tells OnProblem.
type problems struct {
	mu   sync.Mutex
	told []error
}

func (p *problems) add(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.told = append(p.told, err)
}

func (p *problems) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.told)
}

// patient waits longer for an answer than any computer needs, so that no test depends on its speed.
func patient() *http.Client { return patientFor(patience) }

func patientFor(limit time.Duration) *http.Client {
	return &http.Client{Timeout: limit, Transport: &http.Transport{DisableKeepAlives: true}}
}

func newClient(url, run string) (*forkex.Client, *problems) {
	told := &problems{}
	return forkex.New(forkex.Options{URL: url, Run: run, OnProblem: told.add, HTTP: patient()}), told
}

// reply is what the provider answers.
type reply struct{ ID, Text string }

func idOf(r reply) string { return r.ID }

var chat = forkex.Describe[reply]{Input: map[string]string{"prompt": "Summarize the meeting"}, ResponseID: idOf}

// call does one operation that gets this answer id, and says which key the work was given.
func call(t *testing.T, c *forkex.Client, id string) (key string) {
	t.Helper()
	runs := 0
	got, err := forkex.Do(context.Background(), c, "chat", chat, func(_ context.Context, op forkex.Operation) (reply, error) {
		runs++
		key = op.Key
		return reply{ID: id, Text: "Done"}, nil
	})
	if want := (reply{ID: id, Text: "Done"}); got != want || err != nil {
		t.Errorf("Do returned %v and %v, not what the work returned", got, err)
	}
	if runs != 1 {
		t.Errorf("the work ran %d times, not once", runs)
	}
	return key
}

// callAll does this many operations at once, and gives their keys.
func callAll(t *testing.T, c *forkex.Client, prefix string, many int) []string {
	t.Helper()
	keys := make([]string, many)
	var all sync.WaitGroup
	for i := range many {
		all.Add(1)
		go func() {
			defer all.Done()
			keys[i] = call(t, c, fmt.Sprintf("%s-%d", prefix, i))
		}()
	}
	all.Wait()
	return keys
}

// open starts an operation that stays under way until finish is called with its answer id. finish waits for Do to return.
func open(t *testing.T, c *forkex.Client) (finish func(id string)) {
	t.Helper()
	started, answers, done := make(chan struct{}), make(chan string, 1), make(chan struct{})
	go func() {
		defer close(done)
		_, err := forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) {
			close(started)
			return reply{ID: <-answers}, nil
		})
		if err != nil {
			t.Errorf("Do returned %v, and the work did not fail", err)
		}
	}()
	await(t, started, "the work to start")
	var once sync.Once
	finish = func(id string) {
		once.Do(func() {
			answers <- id
			await(t, done, "Do to return")
		})
	}
	t.Cleanup(func() { finish("never-asked") })
	return finish
}

func await(t *testing.T, done <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(patience):
		t.Errorf("waited in vain for %s", what)
	}
}

// closed closes the client, which must work.
func closed(t *testing.T, c *forkex.Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	if err := c.Close(ctx); err != nil {
		t.Fatalf("Close returned %v, and the ledger can be reached", err)
	}
}

// allClaimed says that every key is there and none is given twice.
func allClaimed(t *testing.T, keys []string) {
	t.Helper()
	known := map[string]bool{}
	for _, key := range keys {
		if key == "" {
			t.Error("work ran without a claim, and the ledger can be reached")
		} else if known[key] {
			t.Errorf("two operations have the key %s", key)
		}
		known[key] = true
	}
}
