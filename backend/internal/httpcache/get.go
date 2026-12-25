package httpcache

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/trick77/ship/kit/run"
)

// Get is one GET of a JSON API, tried once: status and at most limit bytes of the body, or the error. As with
// http.Client that error can be a *url.Error, which names the URL: a caller with a secret in it unwraps it.
func Get(ctx context.Context, client *http.Client, userAgent, u string, limit int64) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return 0, nil, fmt.Errorf("read: %w", err)
	}
	return resp.StatusCode, body, nil
}

// Sleep waits d between two tries, or until ctx ends (its error); a client's test seam, when set, waits instead.
func Sleep(ctx context.Context, seam func(context.Context, time.Duration) error, d time.Duration) error {
	if seam != nil {
		return seam(ctx, d)
	}
	if !run.Sleep(ctx, d) {
		return ctx.Err()
	}
	return nil
}
