# Untitled backend

Express, MongoDB and Socket.IO API for a client–freelancer project workspace.

## Local setup

Use Node.js 22+ and pnpm 11. Install dependencies with `pnpm install`, then run
`pnpm dev`. The canonical entry point is [src/index.ts](src/index.ts), not the
legacy JavaScript compatibility shims. Production: `pnpm build`, then `pnpm start`.

Required environment:

- `MONGODB_URI`: database shared with the frontend's Better Auth installation.
- `PORT`: use `8000` for the documented local frontend/backend pairing.
- `INTERNAL_API_SECRET`: a strong random shared gateway secret; configure the
	**same value** as frontend `BACKEND_INTERNAL_API_SECRET`.
- `CORS_ORIGIN`: exact frontend origin, e.g. `http://localhost:3001`.
- `NODE_ENV`: `development`, `test`, or `production`.

Never expose secrets in browser variables. Production requires the internal
secret. Requests fail closed without it. `ALLOW_INSECURE_DEV_AUTH=true` is an
explicit nonproduction-only escape hatch, **not a deployment setting**.

The Next.js gateway verifies Better Auth sessions and supplies trusted identity
headers; the backend authenticates that gateway with a constant-time shared-secret
check. Browser requests should use the same-origin Next API, not forge identity
headers or call backend REST directly. Socket tokens are signed and short-lived.

## Project lifecycle (pilot, not billing)

- New projects default to **3 seats and 30 days**. Owners count toward capacity.
- Creation accepts `seatLimit` (1–100) and `accessExpiresAt` (future ISO date).
- Owners can change capacity, expiry and status. These are configurable pilot
	controls, **not payment-backed entitlements**.
- Pending invitations do not reserve seats. Acceptance atomically checks live
	capacity, project status and expiry in MongoDB, preventing over-allocation.
- Accepting an invitation is retryable; an interrupted `accepting` state can be
	resumed by the invitee. Owners cannot be created through invitation roles.
- Expired, on-hold, completed and archived projects reject content writes.
	Existing members retain read access for handover. This is intentional, not
	deletion or unlimited active use.
- Legacy projects without lifecycle fields remain compatible and are explicitly
	shown as unconfigured; there is no destructive automatic migration.
- Public document links now still require project membership. This deliberately
	closes an access path around project-bound membership.

## Delivery desk API

All endpoints are under `/api/v1` and require authenticated project membership:

| Method | Route | Behaviour |
| --- | --- | --- |
| GET | `/projects/:id/deliverables` | List up to 500 items, newest update first |
| POST | `/projects/:id/deliverables` | Create with `title`, optional `description`, `dueDate` |
| PATCH | `/projects/:id/deliverables/:deliverableId` | Change `status`, optional `note` |

Creators with owner/admin/member roles submit planned work or requested revisions.
Owners and clients review submitted work. Self-approval is forbidden; requesting
changes requires a note. Reviews use a revision predicate to reject conflicting
decisions and append actor, timestamp and note to history. This is a product audit
history, not a cryptographically signed or legally certified acceptance record.

## Calendar API

Project events live in `calendar_events` and share the same project gate:

| Method | Route | Behaviour |
| --- | --- | --- |
| GET | `/projects/:id/events?from&to` | Events overlapping an ISO range (at most 400 days), including repeating series |
| POST | `/projects/:id/events` | Create; optional `operationId` makes retries return the original event |
| PATCH | `/projects/:id/events/:eventId` | Edit with the current `revision`; a stale revision returns 409 |
| DELETE | `/projects/:id/events/:eventId` | Soft delete |
| POST | `/projects/:id/events/:eventId/rsvp` | Invitee answers `accepted`, `tentative` or `declined` |

Timed events store UTC instants; all-day events store dates with an exclusive end.
Repeats (`daily`, `weekdays`, `weekly`, `monthly`, optional inclusive `until`) keep
the organizer's IANA `timeZone`, and clients expand them on that zone's wall clock.
Owners, admins and members schedule events; organizers manage their own events and
owners/admins manage any. Clients may only answer invitations; viewers are read-only.
Moving an event asks invitees to respond again. Answers do not bump the revision.
Changes are broadcast to the project room as `calendar-event-updated` and
`calendar-event-deleted`. Reminders and notification delivery are not implemented;
they depend on the planned durable scheduler.

## Validation

- `pnpm typecheck`: backend types.
- `pnpm build`: production compilation.
- `pnpm test`: policy, gateway, socket, automation and real-MongoDB lifecycle tests.

The integration suite starts an isolated `mongodb-memory-server` instance and
never uses the configured application database. First run needs network access
to download a MongoDB binary; later runs reuse its cache. Optional installation
scripts are explicitly disabled in the pnpm workspace policy.

See the frontend [product readiness report](../untitled/docs/PRODUCT_READINESS.md)
for launch gaps. This repository is not yet a production billing system.

## Persistent local development database

`pnpm db:local` starts MongoDB bound to `127.0.0.1:27017`, storing data under
`.local-data/mongodb` and logs in `.local-data/mongodb.log`. It uses `MONGOD_BINARY`,
an already cached MongoDB executable, or `mongod` on PATH. It does not download
software or use an ephemeral database. Keep it running while using `pnpm dev`.

In development, `.env.local` overrides values from `.env`; explicit process
variables take precedence. Production reads `.env` and process variables, not
`.env.local`. Use the same MongoDB URI in frontend and backend for authentication
and project records. The current local override points to `untitled_local`;
original remote connection settings remain in `.env`.
