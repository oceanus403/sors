# Sors web

Vite's development and preview servers send anti-framing headers. This repository does not configure a production static host. When deploying the production build, configure the static host or reverse proxy to send these HTTP response headers on every app HTML response, including fallback routes:

```http
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
```

If the host already sends a Content Security Policy, add `frame-ancestors 'none'` to that response policy. Keep the built page's existing meta policy; browsers do not enforce `frame-ancestors` in a meta tag. Verify the deployed HTML response with `curl -I <app-url>`.
