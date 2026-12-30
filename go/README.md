# Forkex for Go

Forkex counts an agent's model calls when its machine is forked or rolled back. A fork copies the whole memory, so both copies believe they are the original, and calls get counted twice or not at all. This client claims each call at the Forkex service, outside the machine, before the call is made, and settles it afterwards. From the service it also learns when it is a copy, and goes on under a name of its own. It behaves like the [Node client](../README.md#count-the-calls), and the service is the same.

## Install

```sh
go get github.com/Zen-cronic/forkex/go
```

It needs Go 1.23 and `/dev/urandom`.

## Example

An illustration with the OpenAI SDK, which this module does not depend on:

```go
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"

	forkex "github.com/Zen-cronic/forkex/go"
	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
)

func main() {
	ctx := context.Background()
	// Share one client per machine and run.
	calls := forkex.New(forkex.Options{
		URL:       "http://10.64.255.201:4318",
		Run:       "nightly-review",
		OnProblem: func(err error) { log.Print(err) },
	})
	model := openai.NewClient(
		option.WithMaxRetries(0), // Forkex can't see a retry inside the SDK
		// A connection that is kept open is dead in a fork.
		option.WithHTTPClient(&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}),
	)
	question := openai.ChatCompletionNewParams{
		Model:    openai.ChatModelGPT4o,
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("Say hello")},
	}
	answer, err := forkex.Do(ctx, calls, "chat", forkex.Describe[*openai.ChatCompletion]{
		Input:      question, // only its hash leaves the machine
		ResponseID: func(a *openai.ChatCompletion) string { return a.ID },
	}, func(ctx context.Context, _ forkex.Operation) (*openai.ChatCompletion, error) {
		return model.Chat.Completions.New(ctx, question)
	})
	if err != nil {
		log.Print(err)
	} else {
		fmt.Println(answer.Choices[0].Message.Content)
	}
	if err := calls.Close(ctx); err != nil { // this machine is done
		log.Print(err)
	}
}
```

To retry, call `Do` again. If the service can't be reached, the call is still made and the run ends `UNVERIFIED`.

For traces, `otelfork.IDGenerator()` gives span ids that differ between copies, and `otelfork.HTTPClient()` is a client for the OTLP exporter that keeps no connection open.

## What it can't do

- It counts only calls made through `Do`, and takes each `Do` for one request.
- It can't fork or roll back a machine, declare the machines of a run or read the report. Use the [Node helper](../README.md#fork-the-machine) or [HTTP](../docs/HTTP.md) on the worker.
- A call under way at a fork is counted exactly only if each copy gets an answer with the provider's id.
- It can't tell whether the service counted a call whose claim got no answer. The call is made all the same, and the run ends `UNVERIFIED`. `Close` asks for the missing answer first, and fails if it gets none.
- It keeps up to 10,000 claims without an answer. If there were more, `Close` always returns an error. After a long outage, give `Close` more than its 30 seconds: it asks for them one by one.
- It tells the service of at most 10,000 operations that are open at once. Any more make the run `UNVERIFIED`.
- If the service loses its ledger while the agent runs, all later calls run uncounted.
- If you pass an HTTP client without a `Timeout`, a silent service can hold up the agent's calls.
- The service refuses an answer ID over 512 characters. That call stays unsettled, and `Close` always returns an error.
- It takes 502, 503 and 504 for no answer, and any other error status for the service's own refusal. If something in between answers with another one after the service counted the call, `Close` can return nil while the service still waits for that call.
- Work after `Close` that never reached the service goes unseen until the next `Close`.
- The service reads traces as JSON only. Go's OTLP exporter can send it from version 1.46 on, with `otlptracehttp.WithEncoding(otlptracehttp.EncodingJSON)`. An older one needs a collector between them.

[All limits](../docs/LIMITS.md)
