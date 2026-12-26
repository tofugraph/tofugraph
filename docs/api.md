# HTTP API

All endpoints are under `/api/v1` and take an API key as
`Authorization: Bearer <key>` (or as the password of Basic authentication),
except `GET /runner.js`, which needs none; the run claim also takes a
GitHub Actions OIDC token. The passkey pages under `/ui` are for browsers
and are not part of the API. Responses are JSON, except the runner. Errors look like `{"error": "..."}`, and conflicts add a
`conflicts` list of `{address, tx_id, reason, label}`, where `label` is the
other transaction's label when it has one.

Path segments are names and ids of letters, digits, `.`, `-` and `_`. The
path is checked as the URL parser leaves it, after it has resolved `.` and
`..` segments: a path with any other segment, including an encoded `/`,
`\`, `?` or `#`, or with malformed percent-encoding, gets 400. A path must
match an endpoint below exactly; a longer or shorter one gets 404. One
trailing slash is allowed, except on the run claim, the runner and the
agent endpoints. `GET /states/{t}/{s}/{w}/meta` is the same as
`GET /states/{t}/{s}/{w}`.

## Keys and roles

There are these kinds of key:

| Key | Looks like | Can |
| --- | --- | --- |
| Root key | `tga_...` | everything; created by `tofugraph deploy`, stored only as a SHA-256 hash in the Worker secret `TOFUGRAPH_ROOT_KEY_SHA256` |
| Admin key | `tga_...` | everything in every tenant, except creating tenants and admin keys |
| Tenant key | `tgk_<tenant>_...` | what its role allows, in one tenant, optionally only in states matching a list of globs |
| Agent key | `tgk_<tenant>_...` | only list and claim the pull request runs of repositories matching its globs; for `tofugraph agent` |
| Run token | `tgr_<tenant>_...` | what one pull request run needs: planner or applier rights on the run's state, until the run ends; see [pull-requests.md](pull-requests.md) |

Roles build on each other:

| Role | Can |
| --- | --- |
| `querier` | list states, search resources, and read outputs, metadata and history, never with a [secret](#keys-that-never-see-a-secret) |
| `viewer` | also read state files and their revisions, and what pull request runs printed |
| `planner` | also lock states, open transactions and reserve plans |
| `applier` | also write states, commit transactions, and see sensitive values |
| `admin` | also delete states, set retention, manage the tenant's keys and read its audit log |

Outputs and resource queries mask sensitive values unless an applier asks
for them, so they are not shown by accident. For a viewer and the roles
above it, masking is not access control: any such key can download the state
file and its old revisions, which hold the sensitive values in plain text.
Give a key that role only for states whose secrets its holder may see, and
make it a querier otherwise.

Keys are stored as SHA-256 hashes. A deleted key may keep working for up to
a minute, because lookups are cached.

A tenant key limited to some states reaches only those states, and only
their pull request runs. It cannot read or change the tenant's retention or
pull request settings, list its agents, install the GitHub App, read its
installations or workflow file, manage passkeys, or read the audit log,
because those cover every state. An admin key limited to some states sees, creates
and deletes only keys limited to states within its own: each of their globs
must be one of its globs, or a plain state name that one of them matches.
It cannot create agent keys.

### Keys that never see a secret

A `querier` key is for AI agents, dashboards and anyone else who needs to
know what exists but not its secrets. It cannot read a state file, a
revision, a plan or a run's output, so OpenTofu and Terraform cannot use it.
What it can query leaves out or shows as `(sensitive)`:

- outputs and attributes that the state records as sensitive;
- elsewhere in the same resource instance, copies of such an attribute's
  value, and its MD5, SHA-1, SHA-256 and SHA-512 hashes in lowercase
  hexadecimal or in standard base64. For a value that is base64 itself, with
  or without line breaks, the hashes of what it decodes to are hidden too;
- every attribute of a data source. OpenTofu does not record which of them the
  provider marks as sensitive, and neither tool marks the sensitive outputs
  that `terraform_remote_state` reads from another state;
- attributes whose name says they are a secret, such as `db_password`,
  `apiToken` or `private_key_pem`, and all attributes of a resource whose
  type says so, such as `random_password`, when the state records nothing as
  sensitive for it;
- every attribute and output of a state last written by a version before
  1.8. Those versions of OpenTofu and Terraform do not record which attributes
  of a resource the provider marks as sensitive, a generated password for
  example;
- what a run printed and its error, a transaction's log, and the hashes of
  state and plan files, which would confirm a guess.

A filter sees the same masked values, so it cannot be used to guess one. It
still sees the names of states, resources and outputs, the size of a state,
who changed what and when, and every other value, so:

- A value that nothing marks as sensitive is shown, whatever it is: a password
  in an instance's `user_data`, one passed through `nonsensitive()`, or a
  sensitive output of another state that a resource gets through
  `terraform_remote_state`. Wrap such a value in `sensitive()` where the
  resource or output uses it.
- A secret that a provider returns in an attribute it does not mark cannot be
  marked in the configuration. The same goes for what a provider derives from
  a secret in any way not named above, such as a CRC32C checksum or another
  encoding: it can confirm a guess. Keep a state that has one of these away
  from the key with `--states`.
- After you upgrade OpenTofu or Terraform from a version before 1.8, run one
  full apply in each state, not only with `-target`. Until then resources that
  were not part of a run can stay without their marks, and only the names
  above hide their secrets.

## AI agents

`POST /api/v1/mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server with which AI agents query states. It takes a tenant key as a bearer
token. For Claude Code:

```sh
AGENT_KEY=$(tofugraph keys create --tenant acme --name agents --role querier)
claude mcp add --transport http tofugraph "$TOFUGRAPH_URL/api/v1/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

Its tools only read: `list_states`, `get_state`, `search_resources`,
`summarize_resources`, `blast_radius`, `list_outputs`, `list_revisions`,
`diff_revisions`, `list_transactions`, `get_transaction`, `list_runs` and
`get_run`. They return what a `querier` key may see, even when the key has a
stronger role. Still, give an agent a `querier` key: it holds the key, and
with a stronger one it could use the rest of this API. `--states` limits the
key to some states.

The server speaks the Streamable HTTP transport, in the protocol versions
2026-07-28, 2025-11-25 and 2025-06-18, and keeps no session. It refuses admin
keys, the root key and run tokens, and requests with an `Origin` header of
another site. An answer holds at most about 100,000 characters:
`search_resources` continues on another page, and other tools say that the
answer was cut off.

## Endpoints

| Method and path | Role | Does |
| --- | --- | --- |
| `GET /whoami` | any | the key in use |
| `GET /tenants` | any | tenants the key can reach |
| `POST /tenants` `{name}` | root | create a tenant |
| `GET, POST /admin-keys`, `DELETE /admin-keys/{id}` | root | manage admin keys |
| `GET, POST /tenants/{t}/keys` `{name, role, states}`, `DELETE /tenants/{t}/keys/{id}` | admin | manage tenant keys; the secret is returned once. Role `agent` with `repos` (1 to 50 OWNER/REPO globs, matched case-insensitively) makes an agent key, which needs the root key while the tenant's `require` has `confirmed` |
| `GET, PUT /tenants/{t}/retention` | viewer, admin | the tenant's retention policy `{keep_days, keep_versions, max_days}`; a PUT replaces it, and fields left out or null are not set; a revision's age counts from when it [stopped being current](../README.md#retention) |
| `GET /tenants/{t}/states[?deleted=true]` | querier | the tenant's states and workspaces |
| `GET /tenants/{t}/audit[?limit=&before=]` | admin | audit log, newest first; see below |
| `GET /tenants/{t}/resources` | querier | search every state; see below |
| `GET /tenants/{t}/resources/summary[?state=GLOB][&after=S/W]` | querier | instance counts by type, module, provider and state, from the tenant's catalog; states that could not be counted are listed under `incomplete` (up to 100, the rest counted in `incomplete_more`). A large tenant answers in pages: `next` names the last state counted, and the same request with `after` set to it counts the states after it; the CLI adds the pages up |
| `GET /states/{t}/{s}/{w}` | querier | metadata of one state |
| `GET /states/{t}/{s}/{w}/revisions[?limit=&before=]` | querier | revisions, newest first |
| `GET /states/{t}/{s}/{w}/revisions/{n}` | viewer | the state file of revision n |
| `GET /states/{t}/{s}/{w}/outputs[?show_sensitive=true]` | querier; applier with `show_sensitive=true` | root outputs, sensitive values masked unless `show_sensitive=true` |
| `GET /states/{t}/{s}/{w}/resources` | querier | search one state |
| `GET /states/{t}/{s}/{w}/summary` | querier | instance counts |
| `GET /states/{t}/{s}/{w}/diff?from=&to=` | querier | instances that changed between two revisions |
| `GET /states/{t}/{s}/{w}/blast-radius?address=` | querier | resources that depend on a resource, directly or not |
| `GET /states/{t}/{s}/{w}/lock` | querier | the lock holder, or 404 |
| `GET, PUT /states/{t}/{s}/{w}/retention` | viewer, admin | the state's retention override, or null; a PUT needs a JSON body, and `null` removes the override; fields left out or null follow the tenant, and `keep_days` and `max_days` may not be lower than the tenant's `keep_days`; a key limited to some states is not told the tenant's numbers |
| `POST /states/{t}/{s}/{w}/prune` `{keep_days, keep_versions, max_days}` | admin | apply the state's retention policy now, with the fields given replaced for this run; returns the policy used (left out for a key limited to some states) and the deleted revisions |
| `GET /states/{t}/{s}/{w}/transactions[?status=]` | querier | transactions, newest first |
| `POST /states/{t}/{s}/{w}/transactions` `{label}` | planner | open a transaction owned by the calling key, with an optional label shown in conflicts |
| `GET /states/{t}/{s}/{w}/transactions/{id}` | querier | a transaction, with its log for a viewer; `applied` says whether an apply may have changed it (see below) |
| `PUT /states/{t}/{s}/{w}/transactions/{id}/intent` `{addresses, plan_sha256}` | owner or applier | reserve planned changes; `plan_sha256`, optional, is the SHA-256 of the plan file they come from, which `applying` then requires |
| `PUT, GET /states/{t}/{s}/{w}/transactions/{id}/plan` | owner or applier | save or download the transaction's plan file (raw bytes, up to 64 MiB, stored and sent in 1 MiB chunks); a download carries the file's sha256 in `x-tofugraph-sha256`, and fails part way if the file is replaced while it is read |
| `GET /states/{t}/{s}/{w}/transactions/{id}/state` | owner or applier | the state the transaction holds: what was written to it, else its base revision, or once committed the revision it committed; 410 once that is gone |
| `PUT /states/{t}/{s}/{w}/transactions/{id}/unsaved-state` (raw bytes, up to 64 MiB) | applier | keep the state an apply wrote but the server refused, for example for its size; the transaction stays open and cannot be committed until a state is written to it again |
| `GET /states/{t}/{s}/{w}/transactions/{id}/unsaved-state` | owner or applier | that kept state, with its sha256 in `x-tofugraph-sha256` (also `unsaved_sha256` on the transaction); 404 if there is none |
| `GET /states/{t}/{s}/{w}/transactions/{id}/recovery-key` | owner or applier | `{recovery_key}`: the base64 key that decrypts a copy of the state a runner kept because the server took none (see `tofugraph tx recover`); 404 if the apply was not started with `applying` |
| `POST /states/{t}/{s}/{w}/transactions/{id}/applying` `{plan_sha256}` | applier | check that the plan can still be committed, and mark the apply as started; returns the transaction with its `recovery_key`; see below |
| `POST /states/{t}/{s}/{w}/transactions/{id}/commit` | applier | commit; committing a committed transaction again returns it unchanged |
| `POST /states/{t}/{s}/{w}/transactions/{id}/abort` `{reason, discard_state}` | owner or applier | abort; see below |
| `POST /states/{t}/{s}/{w}/transactions/{id}/freeze` `{plan_sha256, intent_sha256}` | admin | freeze the plan and intent; the orchestrator calls this when a plan run reports. Returns the transaction with `last_changed_by`, a list of `{tx_id, address, count}`: the committed transactions that were the last to change the instances of the intent, newest first, each with the first of those instances and how many there are |
| `POST /states/{t}/{s}/{w}/transactions/{id}/blockers` | admin | `{blockers}`: null unless the intent of a pull request's run was last refused with a conflict, else a list of `{tx_id, label, address, count}`, the open transactions that reserve instances of that intent now, which is empty once all are free. While it is not empty, the orchestrator is told when reservations are released; it calls this when a plan run fails |
| `POST /states/{t}/{s}/{w}/transactions/{id}/fence` `{principal, legacy}` | admin | say whether run `principal` (`run:ID`) started the apply, and if no apply started, stop that run from starting one; with `legacy: true` (a run from a runner that does not call `applying` first), record the apply as started by that run instead; the orchestrator calls this when an apply run stops reporting |
| `GET, PUT /tenants/{t}/orchestration` | viewer, admin | the tenant's pull request settings. If the saved settings can no longer be read, GET answers 409 with `error` and the `stored` text, and pull request runs stop until an admin sets them again. While `confirmed` is required, a PUT that drops it from `require` or changes `confirmations` changes nothing unless the root key sends it: it answers 403, with `confirm_url`, a single-use link that makes the change once a registered passkey is used, if there is one |
| `GET /tenants/{t}/passkeys` | admin | the [passkeys](pull-requests.md#passkey-confirmations) that confirm the tenant's applies |
| `POST /tenants/{t}/passkeys` `{name, github}` | admin | returns 201 with `{url}`, a single-use link that registers a passkey; 403 for any key but the root key while there is none. With `github`, a GitHub user's login, that person must sign in to GitHub first, the passkey belongs to them, and `name` defaults to the login |
| `POST /tenants/{t}/passkeys/{id}/link` | admin | returns 201 with `{url}`, a single-use link that ties a passkey to the GitHub account its owner signs in with; 409 if it belongs to one already |
| `PUT /tenants/{t}/passkeys/{id}/admin` `{admin}` | root key | makes a passkey an administrator's, or with `false` no longer one; returns `{passkey, url}`, where `url` is the [page that lists who has access](pull-requests.md#see-and-change-who-has-access), on which it invites and removes people |
| `GET /tenants/{t}/passkeys/invitations` | admin | the invitations that wait to be used or approved, as `{invitations}`; `used` says whether the passkey was made |
| `POST /tenants/{t}/passkeys/invitations` `{github, name}` | admin | [invites a GitHub user](pull-requests.md#invite-a-teammate) to make a passkey: returns 201 with `{id, url, approve_url, expires_at}`, where `url` is for them and `approve_url` for whoever approves it with a registered passkey; 403 while none is registered |
| `DELETE /tenants/{t}/passkeys/{id}` | admin | withdraws an invitation and answers 204; removes a passkey and answers 204 for the root key; for any other key, 202 with `{url}`, a single-use link that removes it once a registered passkey is used |
| `GET /tenants/{t}/github` | admin | the GitHub App and the tenant's installations |
| `POST /tenants/{t}/github/install` `{account}` | admin | a link that installs the App on a GitHub account for the tenant |
| `GET /tenants/{t}/github/workflow` | admin | the workflow file for repositories |
| `GET /tenants/{t}/runs[?repo=&pr=&limit=]`, `GET /tenants/{t}/runs/{id}` | querier | pull request runs, newest first, with the `state` and `workspace` each runs on; a list leaves out each run's `output`, which reading the run gives; a querier gets `(sensitive)` for `output` and `error` |
| `POST /mcp` | querier | the [Model Context Protocol](#ai-agents) server |
| `GET, HEAD /runner.js` | none | the runner that pull request jobs run with `node`, as JavaScript with its dependencies bundled; the `x-tofugraph-sha256` header gives its SHA-256 and `x-tofugraph-version` the server version |
| `POST /tenants/{t}/runs/{id}/claim` `{protocol}` | GitHub OIDC token or agent key | claim a run; returns a run token, how often to send heartbeats (`heartbeat_seconds`), and for an agent a read-only GitHub token and tarball URL for the run's commit; a runner whose `protocol` is older than the server's gets 426. With an OIDC token, the workflow run the token names must be the one the server started for this run (its title is `tofugraph TENANT/ID`), or the claim gets 403 |
| `GET /agent/runs` | agent key | the runs waiting for this agent |
| `GET /agent/connect` | agent key | a WebSocket on which the server sends `{"type": "runs", "runs": [...]}` as runs are queued; send `ping` to keep it open |
| `GET /tenants/{t}/agents` | viewer | the tenant's agents: open connections, runs in progress, last seen |
| `POST /tenants/{t}/runs/{id}/heartbeat`, `POST /tenants/{t}/runs/{id}/report` | the run's token | keep a run alive, report its result |
| `GET /github`, `POST /github/setup` `{name, org, public, replace}` | root | the GitHub App; a link that creates it, or with `replace` one that replaces the App this server has |

### Transaction owners

A transaction belongs to the key that opened it. Its plan and pending
state can be written and read, its intent changed, and it can be aborted,
only by that key or by an applier or admin key. Its metadata, the intent
(the instance addresses it reserves) and its log included, can be read by
any key of the tenant, except that a querier is not shown the log and the hashes. A pull request run's token (`tgr_...`)
is bound to its run's state, workspace and transaction, and can use nothing
else. A transaction opened before owners were recorded has none, so only
applier and admin keys can use it.

When a plan run reports, its plan and intent are frozen: from then on
neither can change, and its owner can no longer change the transaction. The
freeze needs the SHA-256 of the plan file and of the intent as the run saw
it (the JSON list the intent endpoint returned), so a plan or intent that
someone changed in between is refused. A transaction that holds state
written before its apply started cannot be frozen or applied. The apply run
checks that the plan file it downloads has the frozen plan's SHA-256; a pull
request planned before plans were frozen must be planned again.

`applying` is called right before `tofu apply`. It refuses with 409 when a
commit since the transaction's base changed a planned instance, when the
state was deleted since the transaction began (`"deleted": true`), even if
it was written again since, when the state now has another lineage than
the transaction's base (one that began on an empty state takes the new
lineage instead), or when an apply of the transaction already
started (`"applied"`), so a plan is applied once. When the intent was set
with a `plan_sha256`, it also refuses with 409 unless `plan_sha256` names
the same plan file. Otherwise it marks the
apply as started, records who started it (`apply_started_by`) and moves the
expiry out. An applier or admin that writes state to a transaction marks
its apply as started too. A run token writes or keeps state only for an
apply it started itself. A run that `fence` stopped cannot start the apply either
way. The token of an apply run that stopped reporting may use only a
transaction whose apply that run started (`apply_started_by`); anything
else gets 409. A run from before runners told the server that they started
is taken as applying its own transaction when it uses it, unless someone
else started an apply in it.

A transaction that holds state written by an apply, or whose apply
started, may stand for resources that now exist. `abort` refuses it with
409 and `"applied": "state"` or `"applied": "apply"`, unless
`discard_state` is true and the caller is an applier or admin. `commit`
refuses one whose apply started but wrote no state with 409 and
`"applied": "apply"`, even while the state is locked: check what exists,
then discard it. Discarded state
stays readable for 30 days; after that the state endpoint answers 410. Such
a transaction never expires either: once its time is up it is kept open,
with its reservations, and its `attention` field says why. A finished
transaction's record is removed 400 days after it ended; the record of a
state's delete also stays while the revision it ended is kept.

### Audit log

The tenant's audit log records changes to the tenant (keys, retention, pull
request settings, GitHub installations, passkeys as `passkey.add`, `passkey.link` and
`passkey.remove`, invitations as `passkey.invite`, `passkey.invite.use` and
`passkey.invite.cancel`, an administrator's mark as `passkey.admin` and
`passkey.admin.remove`, whoever opened the page that lists who has access as
`access.view`, `tofugraph unlock` and `tofugraph apply` comments,
plans confirmed with a passkey as `pull.confirm`, and confirmations that
ended because the account lost its access or left the team as `pull.unconfirm`) and these actions on its states, with the state and
workspace as the target: `state.delete`, `state.prune`, `state.retention`,
`state.force_unlock` (a lock released by a key that did not take it) and `tx.abort` (a transaction aborted by a key other
than its owner, or with what an apply left discarded). A revision deleted by
the daily retention run is recorded as `state.prune` by `retention`.

A state object records each of these actions in its own outbox, in the same
transaction as the change, and sends the outbox to the tenant's log before
it answers. When the tenant cannot be reached, the change still succeeds and
the state object sends the events again every minute until the tenant has
them; each is recorded once. Its time is the time of the change.

## Searching resources

The resource endpoints return `{resources: [...], next}`. Pass `next` back as
`after` (one state) or `cursor` (tenant) for the next page. Parameters:

- `type`, `module`, `mode`, `provider`: exact matches. The provider of an
  instance is written as in the state file; with `for_each` on the provider
  it ends in the key, as in
  `provider["registry.opentofu.org/hashicorp/aws"].by_region["eu"]`.
- `address`: a glob on the instance address. Only `*` and
  `?` are wildcards; brackets match themselves, so `aws_instance.web[*]`
  matches every instance of `aws_instance.web`.
- `state`, `workspace`: a glob on state names and an exact workspace (tenant only).
  Globs here are at most 256 characters with at most 16 wildcards (`*` or
  `?`); the globs of a key's `states` or `repos` at most 200 characters.
- `where`: a [CEL](https://cel.dev) expression over each instance.
- `limit`: page size, up to 1000 (default 100).
- `show_sensitive=true`: unmask sensitive attributes (applier).

Each instance has `tenant`, `state`, `workspace`, `key`, `address`,
`resource`, `module`, `mode`, `type`, `name`, `provider`, `index`,
`deposed`, `status`, `attrs` and `dependencies`, and the `where` expression
can use all of them:

```
type == "aws_s3_bucket" && !has(attrs.versioning)
module.startsWith("module.network") && attrs.tags.env == "prod"
attrs.ingress.exists(r, r.cidr_blocks.exists(c, c == "0.0.0.0/0"))
```

An expression that fails on an instance (for example a missing attribute)
does not match it.
