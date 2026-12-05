- Add an optional keyless Open Waters ship feed for personal use, with bounded
  map areas, shared request budgets, timestamp-preserving snapshots, local
  tracks, provider attribution and explicit coverage limits (CER2015, #1).
- Observe ground-model exit checks after a rendered camera update and the
  fleet's normal update-and-dissolve interval, retaining the five-second
  deadline and assertions on incorrect visuals (CER2015, #1).
- Add an opt-in HTTPS password gateway for private evaluation, with Argon2id
  credentials and no published backend port. Keep forwarded paid, credential
  and MCP restrictions intact, and allow same-origin scene assets to use the
  private login without forwarding it to third parties. No provider keys are
  enabled automatically. Permit the authenticated OpenAQ feed through a
  route-scoped gateway boundary while preserving cross-site checks, its
  process-local free-tier request budgets and all other forwarded refusals.
  Patch Cesium's DOMPurify dependency to 3.5.1 (CER2015, #1).
