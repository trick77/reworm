package httpcache

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGet_headersStatusAndLimit(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "Reworm/test" || r.Header.Get("Accept") != "application/json" {
			t.Errorf("headers %v", r.Header)
		}
		w.WriteHeader(http.StatusTeapot)
		_, _ = io.WriteString(w, "0123456789")
	}))
	defer srv.Close()
	status, body, err := Get(context.Background(), srv.Client(), "Reworm/test", srv.URL, 4)
	if err != nil || status != http.StatusTeapot || string(body) != "0123" {
		t.Errorf("Get = %d, %q, %v", status, body, err)
	}
	if _, _, err := Get(context.Background(), &http.Client{Transport: Offline{}}, "", srv.URL, 4); !errors.Is(err, ErrOffline) {
		t.Errorf("offline: %v", err)
	}
}

func TestSleep(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Sleep(ctx, nil, time.Hour); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
	if err := Sleep(context.Background(), nil, time.Millisecond); err != nil {
		t.Errorf("slept: %v", err)
	}
	seamErr := errors.New("seam")
	if err := Sleep(context.Background(), func(_ context.Context, d time.Duration) error {
		if d != time.Hour {
			t.Errorf("seam got %v", d)
		}
		return seamErr
	}, time.Hour); !errors.Is(err, seamErr) {
		t.Errorf("seam: %v", err)
	}
}
