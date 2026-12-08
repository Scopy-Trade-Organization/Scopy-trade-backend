# User statuses

- `pending`: waiting for email verification. Successful signup verification changes this to `active`.
- `active`: permitted to use the platform, including pro trade creation.
- `suspended`: barred from authenticated platform routes, login, refresh, and new automatic copies.

Registration creates unverified, pending accounts and sends a signup code through Google SMTP. Users must verify that code before signing in. Repeating registration for an unverified account sends a new code. Email verification never removes a suspension.

User discovery, copying, rank qualification, and finance eligibility use `active`. Exchange environment modes and exchange order states still use their own values, including `live` where applicable.

## Existing records

Stop the old application before applying the migration and deploy the updated application afterward.

Preview legacy `live` and `waitlist` user records:

```sh
npm run migrate:user-statuses
```

Apply the migration using `MONGO_URI` from the environment or `.env`:

```sh
npm run migrate:user-statuses -- --apply
```

Verified legacy accounts become `active`; unverified legacy accounts become `pending`. The migration preserves verification flags and existing `pending`, `active`, and `suspended` accounts. It can be rerun safely. Updating application code alone does not change stored statuses.
