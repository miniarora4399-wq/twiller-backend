# Password recovery

The recovery page is available at `/forgot-password`. It verifies a six-digit
email code before allowing a Firebase password change. Requests are limited to one
per Firebase account per UTC calendar day. Codes and
single-use reset tokens expire after ten minutes. Passwords are never emailed.

## Configuration

Configure these server-side variables before enabling the feature:

- `PASSWORD_RESET_SECRET` — a randomly generated secret of at least 32 characters.
- `FIREBASE_SERVICE_ACCOUNT_JSON` — Firebase Admin service account JSON for the
  same project used by the frontend. Alternatively configure Google application
  default credentials with the required Firebase Authentication permissions.
- `BREVO_API_KEY` and `BREVO_SENDER_EMAIL` — transactional email delivery.
  The sender and server outbound IP must be authorized in Brevo.
- `MONGODB_URL` — the existing application database. Recovery records and
  rate-limit indexes must be writable.

Keep credentials on the server. Do not put them in frontend variables or commit
them to the repository. Configure Express's trusted proxy settings for the
actual deployment if per-client IP rate limiting is required behind a proxy.
The Firebase password policy must accept the generated 20-letter passwords.

Phone recovery is deferred. This flow requires no Twilio account or SMS service.

## Verification

Run `node --test tests/passwordRecovery.test.js` in the backend and
`node --test tests/passwordGenerator.test.cjs` in the frontend. Test email
delivery, Firebase password changes, expiration and daily limits in a
staging environment with test accounts before production deployment.
