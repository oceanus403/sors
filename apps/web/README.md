# Sors web

## GitHub Pages (Devnet)

The [Pages workflow](../../.github/workflows/pages.yml) publishes the static demo to <https://oceanus403.github.io/sors/>. In repository **Settings → Pages**, select **GitHub Actions** as the source. The workflow runs on pushes to `main` and can be run manually from `main` once Pages is enabled. It builds with Vite's `/sors/` base and copies the built HTML to `404.html`. Share market links in the app's hash format (`/sors/#/markets/<address>`): they reload with HTTP 200. Unknown paths served through the custom fallback still have HTTP 404, and only the hash selects an app route.

The demo is Devnet-only and uses the program's tUSDC test collateral. The build uses the optional repository variable `VITE_DEVNET_RPC`, or the repository secret of the same name if the variable is unset. If neither is set it uses `https://api.devnet.solana.com`, which may rate-limit requests. Use a browser-accessible Devnet HTTPS RPC URL. **The full URL is public in the built JavaScript even if set as a GitHub secret.** Never use confidential credentials in it.

## Framing and content security

GitHub Pages does not let this repository set arbitrary HTTP response headers, including `Content-Security-Policy` and `X-Frame-Options`. The production build retains the meta Content Security Policy, including the configured RPC allowlist. Browsers do not enforce `frame-ancestors` in a meta policy. The application and its early discovery entry refuse to run in a frame via a top-level window check; this keeps the app from rendering or initializing, but does not stop the browser from loading the HTML and is not equivalent to header-level frame protection.

Vite's development and preview servers send anti-framing headers. When deploying to a host that supports custom headers, configure the static host or reverse proxy to send these HTTP response headers on every app HTML response, including fallback routes:

```http
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
```

If the host already sends a Content Security Policy, add `frame-ancestors 'none'` to that response policy. Keep the built page's existing meta policy; browsers do not enforce `frame-ancestors` in a meta tag. Verify the deployed HTML response with `curl -I <app-url>`.
