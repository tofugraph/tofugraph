# Resource-level transactions

The `http` backend locks a whole state, so two runs against one state wait
for each other even when they change unrelated resources. Tofugraph adds
transactions that work at the level of resource instances, while still
running the unmodified `tofu` or `terraform` binary.

## How a run works

`tofugraph plan` and `tofugraph apply` wrap the binary:

1. **Begin.** The CLI opens a transaction on the state. The transaction
   records the revision it starts from (its *base*).
2. **Plan.** The CLI runs `tofu plan -out=FILE` with the API key sent as
   `KEY#TXID`. The server routes this run's backend requests to the
   transaction: reads return the base state, locking always succeeds, and
   writes are kept in the transaction instead of the state. A password
   with a `#` that is not followed by a transaction id gets 400.
3. **Reserve.** The CLI reads the plan with `tofu show -json` and sends the
   addresses of the instances it creates, updates, deletes, replaces, moves
   or imports (its *intent*). Data source reads are left out. Whether the
   plan changes anything at all comes from the plan's exit code, so a plan
   that only changes root outputs is applied too, with an empty intent. The server refuses the
   intent with 409 if another open transaction has reserved one of these
   addresses, or if a commit since the base changed one of them. Otherwise
   the addresses are reserved for this transaction.
4. **Apply.** `tofugraph apply FILE` first asks the server whether the plan
   can still be committed: if a commit since the base changed a planned
   instance, or the state was replaced by one with another lineage, it
   stops before anything is changed. The server marks the transaction as
   being applied. Then the CLI runs `tofu apply FILE` in the
   same transaction. The state it writes is kept in the transaction, and
   each write moves the transaction's expiry out.
5. **Commit.** The CLI commits the transaction, even if apply failed part
   way, because the written state describes what now exists. A commit
   refused because a plain run holds the lock (423), or by a server error,
   is tried again for up to ten minutes (`TOFUGRAPH_COMMIT_RETRY_SECONDS`).

When the server refuses the state an apply writes, for example because it is
larger than `TOFUGRAPH_MAX_STATE_BYTES` or is not a state it can read,
OpenTofu and Terraform write it to `errored.tfstate` instead, and the
transaction would hold an older state than the resources that exist. The
server records the refusal on the transaction as soon as it knows of it,
before it reads the rest of a body that is too large, so the transaction
cannot be committed until a state written after the refusal replaces it,
even if the CLI is stopped before it can say so. The server numbers the
state writes to a transaction as they arrive: a write that arrives after a
later one was taken, kept or refused, such as a slow earlier write, is
refused with 409 and changes nothing. A write that the server began to read
for someone who may apply, but that never arrived whole (the connection was
lost) or failed in a way the server could not record, also keeps the
transaction from being committed until a full state is written to it again,
since the transaction may hold an older state than the apply made.
The CLI does not commit. It sends the file to the server, trying again after
lost connections and server errors for as long as it tries a commit, and the
server keeps it with the transaction (up to 64 MiB) and marks the
transaction for attention. The CLI leaves the file where it is.
`tofugraph tx state ID --unsaved` reads the kept state and checks the
download against the digest the server sends with it. The transaction can
be committed again once a state is written to it, for example once the
limit was raised, or it is discarded with `tofugraph tx abort ID
--discard-state`. If the server cannot keep the file either, the CLI says
that the file is the only copy and exits with code 3. When
`TOFUGRAPH_RECOVERY_DIR` is set, as the workflow sets it, the CLI also
leaves a copy there encrypted with a key the server made for the
transaction when its apply started. It writes that copy before it first
tries to send the state, so a job that is cancelled or runs out of time
while the CLI retries still has it, and deletes it once the server keeps
the state. The workflow keeps that directory as the artifact
`tofugraph-recovery`, also when the job is cancelled; the runner step ends
at 345 minutes so that this step still runs inside the job's 360. The server holds the key and gives it
only to those who may read the transaction's state: download the artifact
and run `tofugraph tx recover ID FILE`, which writes the state to
`recovered.tfstate` (`--out` names another file; it never writes over
one). Without such a copy, in a GitHub Actions job the message adds that
the machine's files may be deleted when the job ends. `tofugraph agent` keeps the run's directory instead of deleting it
whenever a failed apply leaves an `errored.tfstate`, whether or not the
runner could say so.

A commit is also refused with 413 when the merged state would be larger
than the server takes; the transaction stays open with its state.

`tofugraph apply` refuses to start when an `errored.tfstate` is already in
the directory, since it may be the only copy of a state an earlier apply
wrote: move it somewhere safe first. It also holds the directory while it
applies, in the file `.tofugraph-apply.lock`, and refuses to start while
another apply holds it, since one apply would send the `errored.tfstate`
of the other to its own transaction. The hold names the apply's process
and, while it runs, the OpenTofu or Terraform process it started; before
that process starts, the hold says that it is starting, and the apply does
not start it if the hold cannot say so. A hold left on the same machine by
processes that are no longer running is taken over, by one apply only when
several find it at once, but not one that says its OpenTofu or Terraform
process was starting; delete the file if no apply is running. It
applies a copy of the saved plan that it reads once, so the plan it checks
is the plan it applies even if the file is replaced meanwhile. `tofugraph
plan` likewise makes, shows and hashes the plan in a directory of its own
next to the path it was given, and moves it there once its changes are
reserved, so two plans into one path do not mix. It applies a saved plan only at the
state the plan was made for: the backend addresses in the plan must be that
state's (for the default workspace, either `/TENANT/STATE` or
`/TENANT/STATE/default`), and the apply is pointed at them whatever
`TF_HTTP_ADDRESS` and the other backend variables say. It also applies a
plan only in the transaction it was planned in: `tofugraph plan` records
the plan file's SHA-256 with the intent, and the server refuses to start an
apply of another file, for example one whose plan names no backend address
because the addresses came from the environment. When the server refuses
to start an apply, `tofugraph apply` without a plan file aborts the
transaction it planned in, so that its reservations do not stay.

A runner that applied and committed but could not report the result to the
server exits with code 4. The agent then reports nothing either, since a
failure report would mark a finished run as failed, and the server times
the run out instead.

The plan file's transaction is recorded next to it in
`FILE.tofugraph.json`, so plan and apply can run in different jobs. It
also records the plan's digest. When another plan is saved to the same
file while `tofugraph apply FILE` reads it, the apply stops without
changing anything, and it removes the `.tofugraph.json` file only while
that file still names the transaction it applied. While a plan and its
`.tofugraph.json` file are moved into place, or that file is removed, the
path is held in `FILE.tofugraph.lock`, so that two plans saved to one path
move their files one plan at a time. The hold lasts only as long as the
moves; another `tofugraph plan` waits up to ten seconds for it, and a hold
left on the same machine by a process that is no longer running is taken
over. A
transaction can also hold the plan file itself (`PUT
.../transactions/{id}/plan`), which is how pull request runs pass plans
from the plan job to the apply job. It is deleted when the transaction
ends.

A transaction belongs to the key that opened it: only that key, or an
applier or admin key, can change it, read its plan and pending state, or
abort it.

A transaction can carry a label, such as the pull request that opened it.
Conflicts name the other transaction's label, so `tofugraph plan` reports
`reserved by acme/infra#12 (network)` rather than only a transaction id. A
[pull request's plan](pull-requests.md#what-happens) that conflicts is made
again by itself once the instances are free.

## How a commit is merged

The server compares the transaction's state with its base and merges each
changed instance into the latest revision:

- An instance in the intent that another commit also changed since the base
  is a conflict. The commit is refused with 409 and a list of the
  conflicting addresses; the applied state stays in the transaction and can
  be downloaded with `tofugraph tx state ID`.
- Other instances in the intent take the transaction's version.
- Instances changed outside the intent (refresh drift) take the
  transaction's version, unless another commit changed them or another open
  transaction reserved them. Then the current version is kept, and one
  warning for each of the two cases, listing the first of those instances,
  is logged on the transaction.
- A resource's provider configuration and `for_each` mode belong to all its
  instances. Only the key of a provider with `for_each`, such as `["eu"]` in
  `aws.by_region["eu"]`, belongs to a single instance and is merged with it.
  When taking the transaction's instances would change them for an instance
  the transaction did not take, the commit is refused with 409 and those
  instances are listed as conflicts: plan the resource's instances together,
  or after the other transactions finish.
- A transaction without an intent counts every instance it changed as
  planned, so changing one that another open transaction reserved is a
  conflict too.
- Root outputs are merged three ways: outputs the transaction changed take
  its version, all others keep the latest.

If nothing was committed since the base and nothing was kept back, the
transaction's state becomes the next revision as written. Otherwise the
merged state gets a serial one higher than both inputs. Commits are
serialised per state, so each one sees the result of the one before.

A transaction that began on an empty state takes the lineage of whatever
was committed since, so two runs that create the first resources of a state
can both commit. A transaction that began before the state was deleted
cannot apply or commit, even once the state is written again; a
transaction that begins after the delete starts from an empty state.
Deleting a state releases every reservation, so the transactions that began
before it hold up none that begin after; the state such a transaction holds
stays readable with `tofugraph tx state ID`. A server upgraded from a
version that did not count deletes treats the transactions that were open
before the last delete it has a record of the same way, and also those
that began more than 400 days before the upgrade: that version removed a
delete's record 400 days after the delete, so a delete after such a
transaction began may have left nothing to tell by. A transaction that a
version counting deletes placed after the last delete stays. A state that
is deleted at the upgrade keeps nothing of what it held, tombstones of
earlier applies included, so a transaction that starts it over conflicts
with none of them.

## Interplay with plain runs

Plain `tofu apply` runs keep working and use the state lock. A commit waits
for no one: it is refused with 423 while a plain run holds the lock. Plain
writes do not check reservations, so a plain run can change a reserved
instance; the transaction that reserved it then fails to commit with a
conflict instead of overwriting the change.

## Expiry and aborting

Open transactions expire after `TOFUGRAPH_TX_TTL_HOURS` (24 unless set) and
release their reservations. `tofugraph tx list` shows them and
`tofugraph tx abort ID` ends one early.

A transaction whose apply started, or that holds state an apply wrote, is
never ended on its own, because the resources it changed may exist without
being in the state. It does not expire: it stays open, with its
reservations, and `tofugraph tx list` shows why in its `attention` column.
A server upgraded from a version that did not record when an apply started
treats every open transaction that holds state this way; the pull request
apply run of such a transaction is taken as the one that applied it. An
open transaction without state may be in an apply that has not written its
first state yet: it gets its full time-to-live again from the upgrade, and
before it expires, or anyone commits, aborts or applies it, the server asks
whether an apply run from before the upgrade, running or failed, used it. If
one did, the transaction is kept for a person in the same way; if the server
cannot tell, an expiry asks again ten minutes later, and a commit, abort or
apply is refused with 503 and can be tried again.
Commit it with `tofugraph tx commit ID`. If the apply changed nothing, an
applier can discard it with `tofugraph tx abort ID --discard-state`; the
state it held stays readable with `tofugraph tx state ID` for 30 days.
Ids never start with `-`; one made by an earlier version that does goes
last, after `--`, for example `tofugraph tx commit --state T/S/W -- ID`.
