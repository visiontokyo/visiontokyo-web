# D1 Migrations (LP Auto AB Test & Measurement)

## File Extension Note
This public repository blocks `*.sql` in `.gitignore` and `scripts/check_sensitive.py` to prevent accidental database dump commits.
Accordingly, schema-only DDL migrations are stored as `.ddl` files (pure SQLite / Cloudflare D1 DDL, zero data, zero PII).

## Applying (ONLY after owner approval)
```bash
wrangler d1 execute visiontokyo-lp-measurement --remote --file db/migrations/0001_lp_ab_events.ddl
```

## Strict Separation Policy
- `lp_ab_events`: anonymous LP funnel events (scroll, quiz, LINE click, HPB click).
- `salonboard_actual_bookings`: SALON BOARD actual bookings (salted SHA-256 reservation key, zero PII). Never mixed with HPB clicks.
