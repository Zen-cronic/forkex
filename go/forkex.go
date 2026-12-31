// Package forkex counts the model calls of an agent whose machine may be forked or rolled back.
//
// Each call is claimed at a ledger outside the machine before it is made, and settled there after it. A fork copies the
// whole memory, this client included, so the copy learns from the ledger that it is one, and goes on under a name of
// its own.
//
// The agent comes first: when the ledger can't be reached the work still runs, and the run is left unverified.
package forkex

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	mostSends      = 8 // requests one claim may send, however often it is told that it is a copy
	mostTries      = 3 // of a request that gets no answer, while the agent waits
	mostFirsts     = 2 // first claims of others that an operation waits for
	mostUnanswered = 10_000
	closeLimit     = 30 * time.Second
)

// Options say where the ledger is and which run this machine works for.
type Options struct {
	// URL is the address of the Forkex service, such as http://10.64.255.201:4318.
	URL string
	// Run is the name of the run, the same on every machine that works for it. It has 1 to 128 characters. With any other
	// nothing is counted, and Close returns an error.
	Run string
	// OnProblem is told what went wrong between this client and the ledger. None of it reaches the work. It may be nil,
	// and it may be called by several goroutines at once. A panic in it is dropped.
	OnProblem func(error)
	// HTTP sends the requests. It may be nil: then each request has 1 second. Give one of your own a Timeout, because
	// the work waits for the claim. No connection is kept with either.
	HTTP *http.Client
}

// Client is the connection of one machine to the ledger, for one run. Share it between goroutines: the ledger takes a
// second one for a process that was restarted. Make it with [New].
type Client struct {
	url, run  string
	wrongRun  error // why the ledger can't take run, or nil
	onProblem func(error)
	http      *http.Client

	// mu guards what follows. It is never held during a request or while code of the caller runs.
	mu    sync.Mutex
	epoch string // where the ledger counts this machine's operations. "" until it has named it
	last  int64  // the latest operation this memory knows of in epoch
	came  *place // where this memory was when it last learned that it is in a copy
	first *first // the claim under way that will name the epoch
	// Claimed operations whose settlement the ledger hasn't acknowledged, by key. A fork inherits them.
	open map[string]*operation
	// Claims that the ledger may have counted without this client hearing of it. One leaves only when the ledger has
	// answered it. While epoch has no name there is one at most: its answer tells the name, so no other goes before it.
	unanswered map[*claimRequest]bool
	dropped    int                 // unanswered claims beyond mostUnanswered
	granted    map[string]*numbers // what was granted to a claim of this process, by epoch. It has each one it was in
	running    int                 // calls of Do under way
	missed     int                 // operations that ran without a claim. It only grows, so that no report of it can be lost to another
	beyond     int                 // see overflow
	// Whether a request that says this machine is done is on its way. No operation begins until that has ended.
	closing bool
	// The latest close, until it is answered. Sent again, it is the same one to the ledger, so it goes when there is more
	// to tell. One without an epoch stays: it may have made the first one, and only its nonce finds that again.
	close   *presentRequest
	changed chan struct{} // closed, and made anew, when running or closing changes
}

// first is a claim that others wait for.
type first struct {
	done chan struct{}
	err  error // set before done is closed
}

// operation is one that the ledger granted. How it ended is set once, before its first settlement.
type operation struct {
	epoch                    string
	seq                      int64
	outcome, response, nonce string
}

func (o *operation) key() string { return fmt.Sprintf("%s#%d", o.epoch, o.seq) }

// New makes the client. It sends nothing yet.
func New(options Options) *Client {
	c := &Client{
		url:        strings.TrimSuffix(options.URL, "/"),
		run:        string([]rune(options.Run)), // as the ledger reads it, when it isn't UTF-8
		wrongRun:   checkText("a run's name", options.Run, mostRun),
		onProblem:  options.OnProblem,
		http:       options.HTTP,
		open:       map[string]*operation{},
		unanswered: map[*claimRequest]bool{},
		granted:    map[string]*numbers{},
		changed:    make(chan struct{}),
	}
	if c.http == nil {
		c.http = &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	}
	// The ledger never redirects. To follow one would send a request more often than it is counted.
	own := *c.http // the caller's stays as it is
	own.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.http = &own
	return c
}

// Operation is what the work learns about its claim.
type Operation struct {
	// Key names the operation in the ledger. It is "" when the work runs without a claim.
	Key string
}

// Describe says what the ledger may know about an operation that gives a T.
type Describe[T any] struct {
	// Input is what is asked. Only the SHA-256 of its JSON leaves the machine. A request that is already JSON can be
	// given as a [json.RawMessage].
	Input any
	// ResponseID finds the provider's own id for its answer, such as a message id. It may be nil, but a call that was
	// under way when the machine was forked can only be verified by its id.
	ResponseID func(T) string
}

// Do runs work as one counted operation: claimed before it starts and settled when it ends, also when it panics. It
// returns exactly what work returned.
//
// The work must send one request to the provider: turn off the retries of the SDK it calls, and retry around Do
// instead. When the ledger can't be reached the work still runs, once, with an empty Key.
//
// The name says what kind of work it is, in 1 to 512 characters. With any other the work runs without a claim.
//
// ctx is for the work alone. When it is cancelled the operation is still claimed and settled, and the work decides what
// that means.
func Do[T any](ctx context.Context, c *Client, name string, d Describe[T], work func(context.Context, Operation) (T, error)) (result T, err error) {
	c.begin()
	defer c.end()
	input := c.hash(d.Input) // may take its time, and Close must wait for it
	own := context.WithoutCancel(ctx)
	op := c.claim(own, name, input)
	if op == nil {
		return work(ctx, Operation{})
	}
	// It stays an error when the work never returns, because it panicked or ended its goroutine.
	outcome, response := "error", ""
	defer func() { c.finish(own, op, outcome, response) }()
	result, err = work(ctx, Operation{Key: op.key()})
	if err == nil {
		outcome = "ok"
		if d.ResponseID != nil {
			c.try("the answer's id can't be read", func() error { response = d.ResponseID(result); return nil })
		}
	}
	return result, err
}

// Close says that this machine is done, once the operations under way have ended. A run is verified only when every
// machine in it has said so, also one that did nothing since it was forked.
//
// It first sends again the claims and settlements that the ledger didn't answer, and then asks until the ledger
// confirms or ctx ends, or for 30 seconds when ctx has no deadline. It returns nil only when the ledger confirmed the
// close and has answered for each claimed operation. After an error it can be called again. Give it more time after a
// long outage, because it sends what is left one by one.
//
// A client keeps up to 10,000 claims that got no answer. If there were more, Close always returns an error.
//
// Call it when the work is over, and not from within the work. An operation after it opens the machine again, and then
// it takes another Close.
func (c *Client) Close(ctx context.Context) error {
	if c.wrongRun != nil {
		return fmt.Errorf("forkex: this machine was not closed: %w", c.wrongRun)
	}
	if _, has := ctx.Deadline(); !has {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, closeLimit)
		defer cancel()
	}
	resent := map[any]bool{} // once each, because what was refused is refused for ever
	var last error
	for try := 1; ; {
		// Looked for each time: an operation may have come and gone in a pause.
		op, lost, err := c.quiet(ctx, resent)
		if err != nil {
			if last != nil {
				err = fmt.Errorf("%w; before that, %w", err, last)
			}
			return err
		}
		switch {
		case op != nil:
			resent[op] = true
			err = c.settle(ctx, op, 0)
		case lost != nil:
			resent[lost] = true
			if _, _, err = c.submit(ctx, lost, 0); err != nil {
				err = fmt.Errorf("forkex: the claim of %q is not answered: %w", lost.Name, err)
				c.problem(err)
			}
		default:
			if _, err = c.present(ctx, 1); err != nil {
				err = fmt.Errorf("forkex: close: %w", err)
			}
			unknown := c.reopen()
			if err == nil {
				return unknown
			}
			if try == 1 {
				c.problem(err)
			}
			pause(ctx, try)
			try++
		}
		// An answer says more than the silence after it.
		if err != nil && (last == nil || !errors.Is(err, errNoAnswer)) {
			last = err
		}
	}
}

// quiet waits until no operation is under way. Then it gives a settlement or a claim that the ledger didn't answer and
// that is not in resent. When there is none, it holds back new operations until reopen.
func (c *Client) quiet(ctx context.Context, resent map[any]bool) (*operation, *claimRequest, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for ctx.Err() == nil {
		if c.closing || c.running > 0 {
			c.wait(ctx)
			continue
		}
		for _, op := range c.open {
			if !resent[op] {
				return op, nil, nil
			}
		}
		for lost := range c.unanswered {
			if !resent[lost] {
				return nil, lost, nil
			}
		}
		if c.epoch == "" && len(c.unanswered) > 0 {
			return nil, nil, errors.New("forkex: this machine was not closed: its first claim is not answered")
		}
		c.closing = true
		return nil, nil, nil
	}
	return nil, nil, fmt.Errorf("forkex: this machine was not closed, with %s under way: %w", calls(c.running), ctx.Err())
}

func calls(many int) string {
	if many == 1 {
		return "1 call"
	}
	return fmt.Sprintf("%d calls", many)
}

// reopen lets operations begin again after a close, and says what the ledger hasn't answered for.
func (c *Client) reopen() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closing = false
	c.wake()
	if c.dropped > 0 {
		return fmt.Errorf("forkex: this machine said it is done, but more than %d claims got no answer, and %d of them were not kept", mostUnanswered, c.dropped)
	}
	if unknown := len(c.open) + len(c.unanswered); unknown > 0 {
		return fmt.Errorf("forkex: this machine said it is done, but the ledger did not acknowledge %s", calls(unknown))
	}
	return nil
}

// present says that this machine is done, at most `tries` times. The answer names the epoch.
func (c *Client) present(ctx context.Context, tries int) (sent int, err error) {
	c.mu.Lock()
	if c.close == nil {
		nonce, err := newNonce()
		if err != nil {
			c.mu.Unlock()
			return 0, err
		}
		c.close = &presentRequest{common: common{Nonce: nonce, Last: c.last}, Epoch: orNull(c.epoch), Came: c.came}
	}
	request := c.close
	c.mu.Unlock()
	a, sent, err := c.post(ctx, "present", request, tries)
	if err != nil {
		return sent, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.namesEpoch(a.Epoch) {
		return sent, errors.New("the answer doesn't name an epoch of this run")
	}
	// The ledger leaves an epoch open that has more operations than it is told of. Another Close may have found one.
	if c.close != request {
		return sent, errors.New("an earlier claim was answered meanwhile")
	}
	if c.epoch != a.Epoch {
		if c.granted[a.Epoch] != nil {
			return sent, errors.New("the answer names an epoch that this process has left")
		}
		c.move(a.Epoch)
	}
	c.close = nil
	return sent, nil
}

// begin counts an operation as under way, once no close is.
func (c *Client) begin() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.closing {
		c.wait(context.Background())
	}
	c.running++
	if c.epoch != "" {
		c.close = nil
	}
}

func (c *Client) end() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.running--
	c.wake()
}

// wait gives up mu until something changed or ctx ended.
func (c *Client) wait(ctx context.Context) {
	changed := c.changed
	c.mu.Unlock()
	defer c.mu.Lock()
	select {
	case <-changed:
	case <-ctx.Done():
	}
}

func (c *Client) wake() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// claim is nil when nothing was granted. The work then runs all the same, and every later request tells of it.
func (c *Client) claim(ctx context.Context, name, input string) *operation {
	var op *operation
	var lead *first
	// What the ledger can never take isn't sent: kept without an answer, it would hold back the others.
	err := cmp.Or(c.wrongRun, checkText("a name", name, mostName))
	if err == nil {
		lead, err = c.awaitEpoch()
	}
	if err == nil {
		op, err = c.ask(ctx, name, input)
	}
	c.mu.Lock()
	if op == nil {
		c.missed++
	}
	if lead != nil {
		c.first, lead.err = nil, err
		close(lead.done)
	}
	c.mu.Unlock()
	if err != nil {
		c.problem(fmt.Errorf("forkex: %q runs without a claim: %w", name, err))
	}
	return op
}

// awaitEpoch waits while another operation makes the first claim, for a second one beside it would begin a second epoch.
// When no other does, this one must, and lead is what the others wait for. After two that failed it gives up, so that
// a crowd doesn't queue for a ledger that is away.
func (c *Client) awaitEpoch() (lead *first, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for range mostFirsts {
		if c.epoch != "" {
			return nil, nil
		}
		if c.first == nil {
			c.first = &first{done: make(chan struct{})}
			return c.first, nil
		}
		other := c.first
		c.mu.Unlock()
		<-other.done
		c.mu.Lock()
		err = other.err
	}
	if c.epoch != "" {
		return nil, nil
	}
	return nil, fmt.Errorf("others asked in vain: %w", err)
}

func (c *Client) finish(ctx context.Context, op *operation, outcome, response string) {
	c.mu.Lock()
	op.outcome, op.response = outcome, response
	c.mu.Unlock()
	_ = c.settle(ctx, op, mostTries) // told, and tried again by Close
}

// settle tells the ledger how an operation ended. Until the ledger has acknowledged it, the operation stays open.
func (c *Client) settle(ctx context.Context, op *operation, tries int) error {
	c.mu.Lock()
	var err error
	if op.nonce == "" {
		op.nonce, err = newNonce()
	}
	request := &settleRequest{common: common{Nonce: op.nonce, Last: c.last}, Epoch: op.epoch, Seq: op.seq, Current: c.epoch, Outcome: op.outcome, Response: orNull(op.response)}
	c.mu.Unlock()
	var a answer
	if err == nil {
		a, _, err = c.post(ctx, "settle", request, tries)
	}
	if err == nil {
		switch a.Settled {
		case "recorded", "copy", "separate", "unresolved", "conflict":
			c.mu.Lock()
			delete(c.open, op.key())
			c.mu.Unlock()
			return nil
		}
		err = errors.New("the answer doesn't say how it is settled")
	}
	err = fmt.Errorf("forkex: %s is not settled: %w", op.key(), err)
	c.problem(err)
	return err
}

// hash is the SHA-256 of the input's JSON, in hex. The Node client gives the same for the same JSON, so <, > and & stay
// as they are.
func (c *Client) hash(input any) string {
	sum := "unreadable"
	c.try("the input can't be hashed", func() error {
		var text bytes.Buffer
		encoder := json.NewEncoder(&text)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(input); err != nil {
			return err
		}
		raw := sha256.Sum256(bytes.TrimSuffix(text.Bytes(), []byte("\n")))
		sum = hex.EncodeToString(raw[:])
		return nil
	})
	return sum
}

// try runs code of the caller. What goes wrong in it is a problem to tell, and never one of the work.
func (c *Client) try(what string, run func() error) {
	defer func() {
		if caught := recover(); caught != nil {
			c.problem(fmt.Errorf("forkex: %s: panic: %v", what, caught))
		}
	}()
	if err := run(); err != nil {
		c.problem(fmt.Errorf("forkex: %s: %w", what, err))
	}
}

func (c *Client) problem(err error) {
	if c.onProblem == nil {
		return
	}
	defer func() { _ = recover() }()
	c.onProblem(err)
}
