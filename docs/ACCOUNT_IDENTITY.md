# Account Settings - sign-in-method-aware identity

## authProvider
`User.authProvider` = `google | manual | phone`, written only by the server at account creation
(`config/passport.js`, `signUp.js`, `phoneAuthController.js`). No endpoint accepts it from a client.
Older accounts have no value; `utils/authProvider.js` derives it (password -> manual, googleId -> google,
phone -> phone) and `GET /user/profile` pins it on first read. Optional bulk backfill:
`node scripts/backfillAuthProvider.js [--dry-run]`.

## Rules (enforced on the server)
- **Password**: `PUT /user/change-password` returns 403 `PASSWORD_CHANGE_NOT_ALLOWED` unless
  `authProvider === "manual"` and a password hash exists. Account recovery (`/auth/forgot-password`) is
  unchanged; it now pins `authProvider` first so a Google/phone account that recovers by email is not
  reclassified as manual.
- **Mobile number**: `PUT /user/profile` can no longer change it (400 `PHONE_VERIFICATION_REQUIRED`).
  `POST /user/request-phone-change {phone}` -> SMS via the existing Twilio Verify service;
  `POST /user/verify-phone-change {phone, otp}` saves it only after Twilio approves that exact pair
  (also re-checks uniqueness and syncs the Donor mobile number). Nothing is stored before verification,
  so expiry/cancel/failure leave the current number active. Phone-login accounts cannot clear their number.
- **Email**: existing 2-step flow (`request-email-change` / `verify-email-change`) is reused for both
  *change* and *add* (phone-only accounts start with no email). The new address is stored only after the OTP.
- Identity routes are rate-limited per user and per IP.

## Linking behaviour (already in the repo, documented)
Google sign-in links to an existing account with the same email (sets `googleId`, keeps the password).
Such an account keeps `authProvider: "manual"` and its password section. Google lookup is now by `googleId`
first, then email, so a Google user who changed their account email can still sign in.

## Not changed / limits
Google does not supply a phone number here, so none is assumed. Account deletion still requires a password
in `DELETE /user/delete-account` (unchanged; the app uses `donorApi.deleteAccount`).
