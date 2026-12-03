# LiftNote sync server

Saves each person's LiftNote profile by a private sync key and serves the coach page at `/coach`.

Railway setup: deploy this repo with **Root Directory = `/server`**, add a PostgreSQL database,
and set these variables on the service:

- `DATABASE_URL` → reference `${{Postgres.DATABASE_URL}}`
- `COACH_PASSCODE` → any passcode you choose (used to open `/coach`)
- `ALLOWED_ORIGIN` (optional) → defaults to `https://yscabarney.github.io`
