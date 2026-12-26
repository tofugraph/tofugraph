# Architecture

Tofugraph is one Cloudflare Worker and three Durable Object classes, all
using the SQLite storage backend. It needs no other Cloudflare product.

```
 tofu / terraform / tofugraph CLI
              |
              v
   Worker (authentication, routing)
     |            |              |
     v            v              v
  StateDO      TenantDO        RootDO
  one per      one per         one, named "root"
  tenant/state/workspace
```

## Worker

The Worker authenticates each request and forwards it to the right Durable
Object. Keys are looked up by their SHA-256 hash in the tenant's (or the
root's) Durable Object and cached in the isolate for a minute. The root key
is compared with the `TOFUGRAPH_ROOT_KEY_SHA256` secret. Tenant-wide searches
fan out to the tenant's states a few at a time and page through them with a
cursor.

Path segments must be names of letters, digits, `.`, `-` and `_`; anything
else, encoded or not, is refused before routing. The check sees the path as
the URL parser leaves it, after `.` and `..` segments are resolved. A
StateDO's REST operations are matched against one route table, which the
Worker uses to check the caller's permission and the StateDO uses to pick
the operation it runs. The Worker passes the caller's role to the StateDO,
which checks it again against that operation, so a request cannot reach an
operation that needs more than the Worker checked.

## StateDO

One instance per `tenant/state/workspace`, addressed by name. Because a
Durable Object handles its requests one at a time and its SQLite
transactions are synchronous, locking, reservations and commits need no
further coordination. Its tables:

- `revisions` and `revision_chunks`: every revision, gzip-compressed and
  optionally encrypted, in 1 MiB chunks to stay under the row size limit.
- `instances`: one row per resource instance of the current revision, with
  its address, type, module, provider, attributes (optionally encrypted),
  sensitive paths and a fingerprint. Rows are updated only for instances
  whose fingerprint changed, which keeps writes small for large states.
  Removed instances are kept as tombstones while open transactions may need
  them.
- `edges`: dependencies between resources, for blast-radius queries.
- `outputs`, `lock`, `transactions`, `reservations`, `tx_state` and
  `tx_plan` (saved plan files of open transactions, optionally encrypted).

A daily alarm expires old transactions and applies the retention policy.
Audited actions on the state go into an `audit_outbox` table in the same
transaction as the change, and are sent to the tenant's audit log; the alarm
sends again what could not be sent.
A transaction that an apply may have changed is never expired or aborted
on its own; it is kept open and marked for a person.

## TenantDO

One instance per tenant. It holds the tenant's API keys, its retention
policy, a catalog of its states (updated by each StateDO after a write) and
its audit log.

It also runs the tenant's [pull requests](pull-requests.md): `pulls` (head
commit, parsed `.tofugraph.yml`, the comment and statuses last written),
`runs` (one row per plan or apply, with its executor, its transaction, a
hash of its run token and its deadline), `orch_config` (the tenant's
settings), `events` (webhook deliveries not handled yet), `deliveries` (ids
of the deliveries handled in the last three days, so a redelivery is
ignored) and `agents` (each agent key's repositories and when it was last
seen). Self-hosted agents hold hibernatable WebSockets to the TenantDO,
which pushes queued runs to them; an idle connection costs no Durable
Object duration.

[Passkey confirmations](pull-requests.md#passkey-confirmations) are kept
here too: `passkeys` (each passkey's public key, signature counter and host
name, with the id and login of the GitHub account it belongs to, if any, and
whether it is an administrator's),
`passkey_links` (the hashes of single-use links, with what each may do),
`passkey_signins` (who signed in to GitHub for a link, for ten minutes),
`passkey_invites` (invitations, each with the passkey made with it until that
is approved, so that `passkeys` holds only what counts), `passkey_challenges` (what browsers were asked, each answered at most
once and within five minutes) and `plan_confirmations` (each plan that a
passkey confirmed, by transaction, commit, SHA-256 and settings digest, with
what the tenant's rules ask of the passkey's account). A version before the
rules kept one for each plan in `confirmations`; they are moved. The Worker serves the
pages under `/ui` that ask for a passkey, with a policy that allows only
their own script and no framing. A confirmation is recorded only if, after
its signature was checked, the plans waiting are still the ones its
challenge was made for.

The page that lists who has access has an address that anyone can guess, so
asking it for a challenge stores nothing: the challenge carries its own end
and an HMAC over that and what it is for, made with the tenant's key in
`access_secret`. Once a registered passkey answered one, `access_used`
remembers it until its end, so each works once. For a tenant that does not exist, the
answers are the same and no storage is created. After GitHub was asked who
can write to the repositories, the passkey is read again before anything is
done.

A page that needs to know someone's GitHub account sends them to GitHub's
sign-in for the App, with a single-use state that the RootDO keeps and a
cookie that ties it to their browser. The Worker exchanges the code, reads
the account's id and login, and drops the token. What proves the sign-in to
the page is a second cookie, for that link only: were it part of the page's
address, someone could hand another person a page that is signed in already.

A webhook delivery is stored, with the alarm that picks it up, before the
server answers GitHub, then handled, at most 50 at a time; the alarm goes on
with the rest. Only the fields Tofugraph reads are stored, so every delivery fits
whatever GitHub sent. GitHub events for one tenant are handled one at a
time. A delivery that fails, for example because GitHub's API is down, or
whose handling was cut short, is tried again after 1, 2, 4 and up to 30
minutes, 8 times in all (the Worker variable `TOFUGRAPH_EVENT_RETRY_SECONDS`
sets the first wait). An attempt that moved a pull request to a new head
records that before it discards anything, so when it is tried again the
pull request is planned afresh even though its head is already the one
recorded; an attempt that found the head unchanged, or that planned the new
head, leaves an apply and the projects planned by name as they are. Later
deliveries about the same pull request wait for it, so they are handled in
the order they came. A delivery that still fails, or that GitHub refused
with 400, 404, 410 or 422, is dropped and logged; GitHub's Redeliver button
sends it again. One whose last attempt was cut short after it queued runs
counts as handled.

Starting a run's workflow is retried the same way, as the same run, up to 6
times, and never more: the attempt is counted before its request is sent.
The runs that one comment or merge starts are all recorded before the
first is dispatched, each with the delivery that queued them, so a
dispatch that was cut short is picked up by the alarm, and a delivery that
is handled again after it queued its runs, whether tried again or sent
again, only shows them. The plans that a comment's new head gets are not
the comment's own: a comment tried again after them still runs its command.
An apply comment records the head it was first read at, kept for as long
as deliveries are remembered, and when it is tried again after a push, or
sent again once its tries ran out, it is refused rather than applying the
new head.
A plan that waits for a pull request's apply is started when that apply
ends only if it was never sent; one whose dispatch is to be tried again,
or whose last attempt's workflow may still claim it, is left to the alarm,
and the alarm reads each due run again before it acts on it. A run whose
attempts are all sent is never sent again; once its last workflow had its
time to claim it, it fails, even when GitHub cannot be asked then. A request
whose answer was lost may have started the workflow anyway: that workflow
can still claim the run, and of two workflows started for one run the first
to claim it runs it. A workflow may claim its run for the claim time after
the latest attempt, also while the run waits to be tried again or for the
pull request's applies; this is kept apart from when the run is tried
again, and a claim after it is refused even before the alarm ends the run.
After the last attempt, a workflow it started has the full claim time. A workflow that ends
without claiming its run ends the run only when it was the only one started
for it; otherwise the claim deadline does. A run is bound to the App and
installation of its first attempt: if they change before it is sent again,
it fails. Before an apply is dispatched
again, and when a runner claims it, it is checked again as a comment or a
merge would be now, under the settings it was approved under: the person's
write access, the apply teams,
the requirements (for a merge, also those of the configuration at the merge
commit), and that the pull request is still open, or merged when it applies
on merge. Since the pull request can change while GitHub is asked, its
head, and whether it is open or merged, are read again after the
requirements. At the claim, a pull request whose mergeability GitHub is still
working out counts as mergeable, since the comment checked it. Plans that
wait for a pull request's applies are due as soon as the last of those
ends, however it ends, so the alarm starts them even if the object stops
first.

The object's alarm fires at the earliest run deadline or retry, fails runs
that stopped reporting, dispatches runs again and retries deliveries.

## RootDO

A single instance that lists tenants and holds admin keys, the GitHub App
(its private key and webhook secret, encrypted when a key is set), the map
from GitHub App installations to tenants, and the single-use tickets of the
App setup and install links.

## Deployment

`tofugraph deploy` uses the Cloudflare API through the official
[`cloudflare`](https://www.npmjs.com/package/cloudflare) TypeScript SDK. It
uploads the bundled Worker as an ES module, binds the three Durable Object
classes, applies any new Durable Object migrations listed in
`src/manifest.ts`, keeps existing secrets and the variables set in the
Cloudflare dashboard (such as `TOFUGRAPH_GITHUB_URL`), and turns on the
`workers.dev` route and Workers Logs, so server errors can be read in the
dashboard afterwards. Only what the Worker logs itself is kept: invocation
logs, which record each request's URL and headers, stay off, and query
strings are left out of logged URLs, since sign-in links and GitHub's
callbacks carry one-time codes there. Each deploy sets the logs setting
again: on, or off with `--no-logs`.

## Limits on the Workers Free plan

The Free plan allows 100,000 requests a day, 5 GB of Durable Object storage,
and 100,000 Durable Object rows written a day. A typical `tofu apply` makes a
handful of requests. Writes are incremental, so a revision of a state with
thousands of instances writes rows only for the instances that changed, plus
the revision chunks. See [Cloudflare's limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
for current numbers; the Workers Paid plan raises all of them.
