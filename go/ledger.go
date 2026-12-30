package forkex

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"

	"github.com/Zen-cronic/forkex/go/internal/kernel"
)

// errNoAnswer marks a request that may be sent again as it was: the ledger knows it by its nonce.
var errNoAnswer = errors.New("the ledger gave no answer")

// refusal is an answer with another status than 200. It is final, whatever its body says, but for the three that a
// gateway gives when it has no answer of the ledger.
type refusal struct {
	status int
	text   []byte
}

func (r *refusal) Error() string {
	if r.status >= 400 && r.status < 500 {
		return fmt.Sprintf("the ledger refused with %d: %.300s", r.status, r.text)
	}
	return fmt.Sprintf("the ledger answered %d: %.300s", r.status, r.text)
}

// provesUncounted says whether this is the service's own 400, which it gives before it counts a claim, never after: it
// looks for the claim's nonce before it turns anything down that depends on more than the request. A 400 of something in
// between, or another status, tells nothing about an earlier request that got no answer.
func (r *refusal) provesUncounted() bool {
	var body struct {
		Error string `json:"error"`
	}
	return r.status == http.StatusBadRequest && json.Unmarshal(r.text, &body) == nil && body.Error != ""
}

// What the service takes. A text's length is in UTF-16 units there.
const (
	mostRun  = 128
	mostName = 512
	mostOpen = 10_000
)

func checkText(what, text string, most int) error {
	length := 0
	for _, r := range text {
		length += utf16.RuneLen(r)
	}
	if length < 1 || length > most {
		return fmt.Errorf("the ledger takes %s of 1 to %d characters, and this one has %d", what, most, length)
	}
	return nil
}

// mostNumber is the largest number that the ledger, which counts in JavaScript, tells apart from the next.
const mostNumber = 1<<53 - 1

// mostAnswer is more than any answer of the ledger, in bytes.
const mostAnswer = 1 << 20

// common is what every request says.
type common struct {
	Run    string   `json:"run"`
	Nonce  string   `json:"nonce"`
	Last   int64    `json:"last"`
	Open   []string `json:"open"`
	Missed int      `json:"missed"`

	sent int // how often it was sent
}

func (r *common) shared() *common { return r }

type message interface{ shared() *common }

type claimRequest struct {
	common
	Epoch *string `json:"epoch"`
	Name  string  `json:"name"`
	Input string  `json:"input"`

	answered bool
}

type settleRequest struct {
	common
	Epoch    string  `json:"epoch"`
	Seq      int64   `json:"seq"`
	Current  string  `json:"current"`
	Outcome  string  `json:"outcome"`
	Response *string `json:"response"`
}

type presentRequest struct {
	common
	Epoch *string `json:"epoch"`
	Came  *place  `json:"came"`
}

// place is a point in an epoch: the last operation this memory knew of there.
type place struct {
	Epoch string `json:"epoch"`
	Last  int64  `json:"last"`
}

// answer holds the fields of every answer the ledger gives. Something else may answer at its address, so whoever asked
// must check that the ones it needs are there.
type answer struct {
	Granted *struct {
		Epoch string `json:"epoch"`
		Seq   int64  `json:"seq"`
	} `json:"granted"`
	Forked *struct {
		Epoch  string `json:"epoch"`
		Parent string `json:"parent"`
		At     *int64 `json:"at"`
	} `json:"forked"`
	Settled string `json:"settled"`
	Epoch   string `json:"epoch"`
	Error   any    `json:"error"`
}

// isFor says whether this is one answer, and to a request of this kind. Who says two things at once is not the ledger.
func (a *answer) isFor(path string) bool {
	var kinds []string
	for _, field := range []struct {
		path  string
		there bool
	}{{"claim", a.Granted != nil}, {"claim", a.Forked != nil}, {"settle", a.Settled != ""}, {"present", a.Epoch != ""}} {
		if field.there {
			kinds = append(kinds, field.path)
		}
	}
	return slices.Equal(kinds, []string{path})
}

// orNull is nil for an empty text, which the ledger wants as null.
func orNull(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

// namesEpoch says whether id can be an epoch of this run: RUN/ and what the service puts after it, a hash or the machine
// and a hash. An epoch of a run named RUN/more passes too, but only a service that mixes up two runs would send it.
// The service must take it back, also as the name of an operation.
func (c *Client) namesEpoch(id string) bool {
	if checkText("a key", (&operation{epoch: id, seq: mostNumber}).key(), mostName) != nil {
		return false
	}
	rest, ours := strings.CutPrefix(id, c.run+"/")
	return ours && rest != "" && !strings.ContainsFunc(rest, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) })
}

// newNonce is a name that no copy of this process draws as well.
func newNonce() (string, error) {
	var raw [16]byte
	if err := kernel.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// send makes one request. What is open and missed is told as it is now, not as it was when the request was first sent:
// this may be a copy, sending again what its source wrote. The list isn't kept, because the request may be.
func (c *Client) send(ctx context.Context, path string, m message) (a answer, err error) {
	c.mu.Lock()
	r := m.shared()
	r.Run, r.Missed = c.run, c.missed+c.overflow()
	r.Open = slices.AppendSeq([]string{}, maps.Keys(c.open)) // never nil: the ledger wants a list
	// The service would refuse a longer list, and with it every claim.
	r.Open = r.Open[:min(len(r.Open), mostOpen)]
	body, err := json.Marshal(m) // with mu held, because two closes may send the same request
	r.Open = nil
	c.mu.Unlock()
	if err != nil {
		return a, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/forkex/"+path, bytes.NewReader(body))
	if err != nil {
		return a, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Close = true // a kept connection would be dead in a fork
	c.mu.Lock()
	r.sent++
	c.mu.Unlock()
	status, text, err := c.exchange(request)
	switch status {
	case 0, http.StatusOK:
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return a, fmt.Errorf("%w, only a %d: %.300s", errNoAnswer, status, text)
	default:
		return a, &refusal{status, text}
	}
	if err != nil {
		return a, fmt.Errorf("%w: %w", errNoAnswer, err)
	}
	if len(text) > mostAnswer {
		return a, fmt.Errorf("the answer is not the ledger's: it is longer than %d bytes", mostAnswer)
	}
	if err := json.Unmarshal(text, &a); err != nil {
		return answer{}, fmt.Errorf("the answer is not the ledger's: %w: %.300s", err, text)
	}
	// An answer that also names an error may not have reached the ledger, whatever else it says.
	if a.Error != nil {
		return answer{}, fmt.Errorf("the ledger answered with an error: %.300s", text)
	}
	if !a.isFor(path) {
		return answer{}, fmt.Errorf("the answer is not one to a %s: %.300s", path, text)
	}
	return a, nil
}

// overflow is how many open operations a request couldn't name, at the most there ever were. They count as missed, and
// it never shrinks: the ledger reads it from claims and closes only, and by the next one they may have ended. The caller
// holds mu.
func (c *Client) overflow() int {
	c.beyond = max(c.beyond, len(c.open)-mostOpen)
	return c.beyond
}

// exchange gives the status 0 when there is none. A panic in the caller's HTTP client is no answer either: it must not
// reach the work, nor leave others waiting.
func (c *Client) exchange(request *http.Request) (status int, text []byte, err error) {
	defer func() {
		if caught := recover(); caught != nil {
			err = fmt.Errorf("the HTTP client panicked: %v", caught)
		}
	}()
	response, err := c.http.Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	text, err = io.ReadAll(io.LimitReader(response.Body, mostAnswer+1))
	return response.StatusCode, text, err
}

// post sends a request until there is an answer, at most `tries` times, or until ctx ends when tries is 0. It also says
// how often it did.
func (c *Client) post(ctx context.Context, path string, m message, tries int) (a answer, sent int, err error) {
	for sent = 1; ; sent++ {
		a, err = c.send(ctx, path, m)
		if err == nil || !errors.Is(err, errNoAnswer) || sent == tries || !pause(ctx, sent) {
			return a, sent, err
		}
	}
}

// pause waits after a try that failed: 50 ms after the first, then twice as long each time, up to 1 s. It is false
// when ctx ended first.
func pause(ctx context.Context, try int) bool {
	timer := time.NewTimer(min(50*time.Millisecond<<min(try-1, 5), time.Second))
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}
