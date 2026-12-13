package main

import (
	"fmt"
	"net/http"
	"net/http/httptrace"
	"sync"
	"time"
)

// The gateway makes sequential requests for a lookup, redirect or token
// refresh. Time the actual HTTP transport, including reused connections.
// Never capture a host, path, header value, request body or file identifier.
type driveTiming struct {
	http.ResponseWriter
	started time.Time
	sent    bool

	// ClientTrace callbacks can run on a different goroutine, even after
	// cancellation. Only the serving goroutine touches the ResponseWriter.
	mu                 sync.Mutex
	dialing, connected time.Time
	calls, fresh       int
	acquire, firstByte time.Duration
}

func (d *driveTiming) trace() *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GetConn: func(string) {
			d.mu.Lock()
			defer d.mu.Unlock()
			d.dialing = time.Now()
		},
		GotConn: func(info httptrace.GotConnInfo) {
			d.mu.Lock()
			defer d.mu.Unlock()
			d.connected = time.Now()
			if !d.dialing.IsZero() {
				d.acquire += d.connected.Sub(d.dialing)
			}
			d.calls++
			if !info.Reused {
				d.fresh++
			}
		},
		GotFirstResponseByte: func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			if !d.connected.IsZero() {
				d.firstByte += time.Since(d.connected)
			}
		},
	}
}

// One fixed-format loopback header. A zero count distinguishes a local
// response from an upstream round trip. Durations are in microseconds.
func (d *driveTiming) publish() {
	if d.sent {
		return
	}
	d.sent = true
	d.mu.Lock()
	defer d.mu.Unlock()
	d.Header().Set("X-Replay-Drive-Timing", fmt.Sprintf("%d %d %d %d %d",
		d.calls, d.fresh, d.acquire.Microseconds(), d.firstByte.Microseconds(), time.Since(d.started).Microseconds()))
}

func (d *driveTiming) WriteHeader(status int) {
	d.publish()
	d.ResponseWriter.WriteHeader(status)
}

func (d *driveTiming) Write(data []byte) (int, error) {
	d.publish()
	return d.ResponseWriter.Write(data)
}

func (d *driveTiming) Unwrap() http.ResponseWriter { return d.ResponseWriter }

func withDriveTiming(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d := &driveTiming{ResponseWriter: w, started: time.Now()}
		ctx := httptrace.WithClientTrace(r.Context(), d.trace())
		next.ServeHTTP(d, r.WithContext(ctx))
	})
}
