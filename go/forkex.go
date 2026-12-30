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
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	mostSends  = 8 // requests one claim may send, however often it is told that it is a copy
	mostTries  = 3 // of a request that gets no answer, while the agent waits
	mostFirsts = 2 // first claims of others that an operation waits for
	closeLimit = 30 * time.Second
)

// Options say where the ledger is and which run this machine works for.
type Options struct {
	// URL is the address of the Forkex service, such as http://10.64.255.201:4318.
	URL string
	// Run is the name of the run, the same on every machine that works for it.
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
	// Claims made in epoch that the ledger may have counted without this client hearing of it. While epoch has no name
	// there is one at most, for no other is sent before its answer has told the name.
	lost    []*claim
	running int // calls of Do under way
	missed  int // operations that ran without a claim. It only grows, so that no report of it can be lost to another
	// Whether a request that says this machine is done is on its way. No operation begins until that has ended.
	closing bool
	// Names the close under way, so that the ledger knows it when it arrives twice. An operation makes the next close another one.
	closeNonce string
	// The nonce of a close that nobody answered. If it arrived, it has begun an epoch, and a claim with it finds the same one.
	begunBy string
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

// claim is what identifies one, however often it is sent.
type claim struct {
	name, input, nonce string
	after              int64 // the latest operation known when it was first sent. What it is granted comes later
	over               bool  // its work ran without waiting for the grant
}

// New makes the client. It sends nothing yet.
func New(options Options) *Client {
	c := &Client{
		url:       strings.TrimSuffix(options.URL, "/"),
		run:       options.Run,
		onProblem: options.OnProblem,
		http:      options.HTTP,
		open:      map[string]*operation{},
		changed:   make(chan struct{}),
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
// close and has answered for each claimed operation. After an error it can be called again.
//
// In one case nil says too much: when the very first claim got no answer and no operation came after it, the ledger may
// have counted that one and keep the machine open. The run is unverified then, as after any operation without a claim.
//
// Call it when the work is over, and not from within the work. An operation after it opens the machine again, and then
// it takes another Close.
func (c *Client) Close(ctx context.Context) error {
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
				err = fmt.Errorf("forkex: the claim of %q is not answered: %w", lost.name, err)
				c.problem(err)
			}
		default:
			var unknown int
			if unknown, err = c.present(ctx); err == nil {
				if unknown > 0 {
					return fmt.Errorf("forkex: this machine said it is done, but the ledger did not acknowledge %d operation(s)", unknown)
				}
				return nil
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
// that is not in resent. When there is none, it holds back new operations until present has ended.
func (c *Client) quiet(ctx context.Context, resent map[any]bool) (*operation, *claim, error) {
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
		if c.epoch != "" { // or else present finds the epoch that the lost claim made
			for _, lost := range c.lost {
				if !resent[lost] {
					return nil, lost, nil
				}
			}
		}
		c.closing = true
		return nil, nil, nil
	}
	return nil, nil, fmt.Errorf("forkex: this machine was not closed, with %d operation(s) under way: %w", c.running, ctx.Err())
}

// present says once that this machine is done, and gives the number of operations that the ledger hasn't answered for.
func (c *Client) present(ctx context.Context) (unknown int, err error) {
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.closing = false
		c.wake()
	}()
	c.mu.Lock()
	switch {
	case c.closeNonce != "":
	case c.epoch == "" && len(c.lost) > 0:
		c.closeNonce = c.lost[0].nonce // names the epoch, if that claim made one
	default:
		c.closeNonce, err = newNonce()
	}
	from := c.epoch
	request := &presentRequest{common: common{Nonce: c.closeNonce, Last: c.last}, Epoch: orNull(from), Came: c.came}
	c.mu.Unlock()
	if err != nil {
		return 0, fmt.Errorf("forkex: close: %w", err)
	}
	a, err := c.send(ctx, "present", request)
	if err == nil && a.Epoch == "" {
		err = errors.New("the answer doesn't say which epoch is closed")
	}
	if err != nil {
		return 0, fmt.Errorf("forkex: close: %w", err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closeNonce = ""
	// The ledger leaves an epoch open that has more operations than it is told of. Another Close may have found one.
	if c.last != request.Last {
		return 0, errors.New("forkex: close: an earlier claim was answered meanwhile")
	}
	if c.epoch != a.Epoch {
		c.move(a.Epoch)
	}
	if from == "" {
		return len(c.open), nil // the answer doesn't tell whether a lost first claim was counted
	}
	return len(c.open) + len(c.lost), nil
}

// begin counts an operation as under way, once no close is.
func (c *Client) begin() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.closing {
		c.wait(context.Background())
	}
	c.running++
	if c.epoch == "" && c.closeNonce != "" {
		c.begunBy = c.closeNonce
	}
	c.closeNonce = ""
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
	lead, err := c.awaitEpoch()
	var op *operation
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

// ask sends a claim, and another under its new name each time the ledger says that this process is a copy.
func (c *Client) ask(ctx context.Context, name, input string) (*operation, error) {
	left := mostSends
	c.mu.Lock()
	var lost *claim
	if c.epoch == "" && len(c.lost) > 0 {
		lost = c.lost[0]
	}
	c.mu.Unlock()
	if lost != nil {
		// It may have made the epoch. Its own answer tells the name, and what it is granted stays its own.
		_, sent, err := c.submit(ctx, lost, mostTries)
		if err != nil {
			return nil, fmt.Errorf("the first claim is not answered: %w", err)
		}
		left -= sent
	}
	for left > 0 {
		nonce, err := newNonce()
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		if c.epoch == "" && c.begunBy != "" {
			nonce, c.begunBy = c.begunBy, ""
		}
		asked := &claim{name: name, input: input, nonce: nonce}
		c.mu.Unlock()
		op, sent, err := c.submit(ctx, asked, min(left, mostTries))
		if err != nil {
			return nil, err
		}
		if op != nil {
			return op, nil
		}
		left -= sent
	}
	return nil, fmt.Errorf("after %d requests the ledger still takes this process for another copy", mostSends)
}

// submit sends a claim until there is an answer, at most `tries` times. With no error it gives the granted operation, or
// nil when this process is a copy. A claim that may have been counted unheard is kept in lost.
func (c *Client) submit(ctx context.Context, asked *claim, tries int) (op *operation, sent int, err error) {
	c.mu.Lock()
	from := c.epoch
	if !asked.over {
		asked.after = c.last
	}
	request := &claimRequest{common: common{Nonce: asked.nonce, Last: c.last}, Epoch: orNull(from), Name: asked.name, Input: asked.input}
	c.mu.Unlock()
	a, err := c.post(ctx, "claim", request, tries)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil {
		op, err = c.accept(a, asked, from)
	}
	// Refused at once, it was not counted. After a request that got no answer, a refusal doesn't tell.
	var refused *refusal
	counted := err != nil && (asked.over || request.sent > 1 || !errors.As(err, &refused))
	c.lost = slices.DeleteFunc(c.lost, func(other *claim) bool { return other == asked })
	// In a copy, only what was claimed since it learned its name can be its own.
	if counted && c.epoch == from {
		asked.over = true
		c.lost = append(c.lost, asked)
	}
	return op, request.sent, err
}

// accept takes in the answer to a claim that was made in the epoch `from`. The caller holds mu.
func (c *Client) accept(a answer, asked *claim, from string) (*operation, error) {
	if to := a.Forked.Epoch; to != "" {
		if from == "" || to == from || a.Forked.Parent != from {
			return nil, errors.New("the answer names a fork of another epoch")
		}
		// Another claim beside this one may have learned it first.
		if c.epoch == from {
			c.move(to)
		}
		return nil, nil
	}
	op := &operation{epoch: a.Granted.Epoch, seq: a.Granted.Seq}
	if op.epoch == "" || op.seq < 1 {
		return nil, errors.New("the answer doesn't say what is granted")
	}
	// Such a grant was given to another claim: an answer that a proxy kept, for instance.
	if from != "" && op.epoch != from || op.seq <= asked.after || c.open[op.key()] != nil {
		return nil, fmt.Errorf("the answer grants %s, which this claim can't have", op.key())
	}
	if c.epoch == "" {
		c.epoch = op.epoch
	}
	if c.epoch == op.epoch {
		c.last = max(c.last, op.seq)
	}
	// Noted before the work starts, so that no fork can have sent the call and not know that it holds it.
	if !asked.over {
		c.open[op.key()] = op
	}
	return op, nil
}

// move goes on in the epoch that the ledger gave this process. The caller holds mu.
func (c *Client) move(epoch string) {
	if c.epoch != "" {
		c.came = &place{Epoch: c.epoch, Last: c.last}
		c.lost = nil // claimed under a name that isn't this machine's, so never counted as its own
	}
	c.epoch, c.last = epoch, 0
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
		a, err = c.post(ctx, "settle", request, tries)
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
