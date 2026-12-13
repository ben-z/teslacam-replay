package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestReplayTiming(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(3 * time.Millisecond)
		w.Header().Set("Content-Range", "bytes 1-3/4")
		w.WriteHeader(http.StatusPartialContent)
		io.WriteString(w, "abc")
	}))
	defer upstream.Close()

	// Two requests, one connection. A cache hit uses implicit status 200.
	client := upstream.Client()
	for _, count := range []int{2, 0, 1} {
		handler := withDriveTiming(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if count == 0 {
				io.WriteString(w, "cached")
				return
			}
			for n := 1; n <= count; n++ {
				req, err := http.NewRequestWithContext(r.Context(), "GET", upstream.URL+"/private", nil)
				if err != nil {
					t.Fatal(err)
				}
				res, err := client.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				body, err := io.ReadAll(res.Body)
				res.Body.Close()
				if err != nil {
					t.Fatal(err)
				}
				if n == count {
					w.Header().Set("Content-Range", res.Header.Get("Content-Range"))
					w.WriteHeader(res.StatusCode)
					w.Write(body)
				}
			}
		}))
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest("GET", "/unused", nil))
		res := recorder.Result()
		res.Body.Close()
		if count > 0 {
			if res.StatusCode != http.StatusPartialContent || res.Header.Get("Content-Range") != "bytes 1-3/4" || recorder.Body.String() != "abc" {
				t.Fatal("gateway changed a media response")
			}
		} else if res.StatusCode != http.StatusOK || recorder.Body.String() != "cached" {
			t.Fatal("gateway changed a local response")
		}
		value := res.Header.Get("X-Replay-Drive-Timing")
		var calls, fresh, acquire, firstByte, elapsed int
		n, err := fmt.Sscan(value, &calls, &fresh, &acquire, &firstByte, &elapsed)
		if err != nil || n != 5 || len(strings.Fields(value)) != 5 || calls != count ||
			(count == 2 && fresh != 1) || (count != 2 && fresh != 0) ||
			acquire < 0 || firstByte < count*2000 || elapsed < acquire+firstByte {
			t.Fatalf("bad transport timing for %d calls: %q", count, value)
		}
	}
}
