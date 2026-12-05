- Support five separately passworded private viewer logins while keeping `owner`
  as the only privileged gateway identity. Enforce viewer route and method
  restrictions without disabling normal map queries or radio playback, and
  prepare credentials with private Argon2id storage and fail-closed password
  validation (Replit, #2).
