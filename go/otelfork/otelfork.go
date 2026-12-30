// Package otelfork has what the OpenTelemetry SDK needs in a machine that may be forked: ids that differ between the
// copies, and an HTTP client whose connections don't outlive a request.
package otelfork

import (
	"context"
	"net"
	"net/http"
	"time"

	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"

	"github.com/Zen-cronic/forkex/go/internal/kernel"
)

// IDGenerator gives trace and span ids that are read from the kernel one by one, so that copies of a process never
// draw the same. Pass it to the tracer provider with [sdktrace.WithIDGenerator].
//
// If the kernel gives none, the ids are all zeros, which OpenTelemetry takes for invalid, and the error goes to its
// error handler.
func IDGenerator() sdktrace.IDGenerator { return idGenerator{} }

type idGenerator struct{}

func (idGenerator) NewIDs(context.Context) (traceID trace.TraceID, spanID trace.SpanID) {
	fill(traceID[:])
	fill(spanID[:])
	return traceID, spanID
}

func (idGenerator) NewSpanID(context.Context, trace.TraceID) (spanID trace.SpanID) {
	fill(spanID[:])
	return spanID
}

// fill leaves an id at zero only when the kernel can't be read.
func fill(id []byte) {
	for zero := true; zero; {
		if err := kernel.Read(id); err != nil {
			clear(id)
			otel.Handle(err)
			return
		}
		for _, b := range id {
			zero = zero && b == 0
		}
	}
}

// HTTPClient is for the OTLP exporter, as in otlptracehttp.WithHTTPClient. It opens a connection for each request: a
// fork has a new address, so a connection that its source kept open is dead in it, and the exporter would wait on it.
//
// It gives up on a request after 10 seconds, because the exporter's own timeout doesn't apply to a client it is given.
func HTTPClient() *http.Client {
	return &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			Proxy:               http.ProxyFromEnvironment,
			DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			TLSHandshakeTimeout: 5 * time.Second,
			DisableKeepAlives:   true,
		},
	}
}
