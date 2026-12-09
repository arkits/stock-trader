# Editable risk limits

**Why:** the owner wants to tune the risk limits from the dashboard Settings page instead of redeploying with new `RISK_*` env vars.

**Approach (approved):** defaults stay in code (`src/risk/settings.ts`); the owner's changes are stored in the database as one `settings` row, `risk`, holding only the fields that differ from the defaults. Precedence is saved value, then code default. `RISK_*` env vars no longer set limits. Rejected: env > DB > defaults (env would silently pin fields the UI shows as editable).

**Design**
- `getRisk(db)` is read once at the start of every run, so a change applies from the next run and never mid-run. The limits in force are logged on `run.started`.
- `config.risk` query returns values, defaults, overrides and allowed ranges; `config.setRisk` replaces the overrides, validates with the same ranges startup used to enforce (above 0, max per field, whole numbers for counts, min stop below max stop), refuses invalid input whole with `BAD_REQUEST`, and logs a `settings.changed` event listing each field's old and new value.
- Migration: on start, if no `risk` row exists, any `RISK_*` env values are validated and copied in once (the row is written even when empty), then env is ignored. An invalid value still stops startup. After the prod import, the `RISK_*` vars are unset in Dokku.
- UI: the Risk limits panel shows the values with a "changed" tag, and an Edit form with percents entered as percents, each field's default, and a per-field reset.
- No new auth: the dashboard stays reachable only over Tailscale, as before.
