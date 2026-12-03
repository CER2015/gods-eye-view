- Add an opt-in HTTPS password gateway for private evaluation, with Argon2id
  credentials and no published backend port. Keep forwarded paid, credential
  and MCP restrictions intact, and allow same-origin scene assets to use the
  private login without forwarding it to third parties. No provider keys are
  enabled. Patch Cesium's DOMPurify dependency to 3.5.1 (CER2015, #1).
