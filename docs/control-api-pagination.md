# Control API list pagination

The bot-flow, action, action revision, routing version, and media asset lists
under `/v1/bot-flows` also return arrays with the `X-Next-Cursor` header. For
media, an initial page may also include explicitly requested ready assets.
Keep those `id` parameters on subsequent requests so those assets appear only
once. The no-query conversations response also includes the header when more
rows exist. Continue with its cursor and a `limit` from 1 to 100 to receive
the existing conversation page object.

`GET /v1/bot-flows/routing/:versionId/qualifications` uses the same array and
`X-Next-Cursor` format. Each qualification includes `integration_revision`
as a JSON number.

`GET /v1/session` discovers memberships for the verified bearer subject. Each
response contains up to 100 workspaces and fits within 256 KiB. When
`X-Next-Cursor` is present, pass it as `cursor` on the next request. Pages order
workspaces by name and ID. If the boundary workspace was removed, renamed, or
is no longer authorized, the continuation returns HTTP 409. Start from the first
page when this happens.

Session flows that already know the workspace use a direct `tenantId` lookup.
The signed-in portal picker uses `GET /api/workspaces`. Its initial response
includes the live current membership. Further pages use the same continuation
header and recheck that membership. The current workspace appears only on the
initial page. A continuation requires a control API version that confirms the
current workspace check. The portal returns HTTP 503 if that confirmation is
missing.

`GET /v1/connections` returns an array ordered by creation time and ID, newest first.
A page contains up to 200 rows by default. Set `limit` to an integer from 1 to 200
to request fewer rows. When the response includes `X-Next-Cursor`, pass that value
as `cursor` on the same route. An absent header marks the last page. Cursors are
relative to the authorized tenant and the current list. Start from the first page
when the cursor row has been removed.

The `GET /v1/team` response includes separate `members_next_cursor` and
`invitations_next_cursor` values. The first request returns both lists the caller
may read. Pass a cursor as `member_cursor` or `invitation_cursor` to continue
the corresponding list. A continuation only reads lists with a supplied cursor.
A null cursor marks the end of that list. The `limit` applies per list.

`GET /v1/team/workspace-access` (and `GET /api/team/workspace-access` in the
portal) returns up to 100 member projections by default (`limit` 1 to 200),
ordered by `user_id` ascending, with `next_cursor` in JSON when more exist.
Pass that UUID as `cursor` on the same route to continue. Only the returned
page is observed against the native workspace. `GET /v1/team/workspace-access/:userId/candidates`
(and `GET /api/team/workspace-access?userId=...`) orders adoption candidates by
numeric account ID ascending, returns up to 20 by default (`limit` 1 to 200),
and sets `next_cursor` to the last returned numeric account ID when more exist.
Invalid cursors or limits return HTTP 400. The Ticket workspace accounts panel
and adoption review dialog provide Load more controls, and reloading rereads as
many account pages as were shown.

`GET /v1/reviews` returns up to 100 reviews by default, with open and queued
reviews first. Pass the opaque `X-Next-Cursor` value and keep the same state
filter on later requests. The cursor retains the boundary item's original
priority if it is resolved between requests. Review states remain live, so
consumers can use review IDs to reconcile an item that moves to the resolved
section. Clients can restart from the first page to refresh the ordering.

`GET /v1/reviews/summary` (and `GET /api/reviews/summary` in the portal)
returns `{ open, attention }` from a single tenant-scoped SQL aggregate under
row-level security. `open` counts every open review in the workspace, and
`attention` counts open reviews whose own delivery is not already in a failed
or unknown state. Overview attention totals and the To check badge use
this aggregate instead of counting the first page of `/v1/reviews`.

`GET /platform/v1/operations/tenants/:tenantId/meta/account-transitions`
returns up to 50 currency-transition plans, newest first and then by plan ID,
with `nextCursor` in the JSON body when more exist. Pass it as `cursor` on the
same route (the platform console proxy accepts only that one UUID query
parameter on the list). A cursor that is not a plan of that workspace returns
HTTP 404. The plan selector's Load more control follows it, and Refresh plans
rereads as many pages as were shown.

The [portal operations](portal-operations.md) of the redesign use `next_cursor` in the response body instead.
