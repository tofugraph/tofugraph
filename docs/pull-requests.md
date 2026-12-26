# Pull requests

Tofugraph plans and applies OpenTofu and Terraform from GitHub pull
requests. Every plan is a [transaction](transactions.md) on its project's
state, so pull requests that change different resources plan and apply in
parallel, and there are no directory locks. Two pull requests wait for each
other only when their plans change the same resource instances. The comment
of the one that waits then names the other pull request, and it is planned
again by itself once the other lets go (see [What happens](#what-happens)).

The Worker never runs `tofu` itself. It hands each plan and apply to an
executor, which runs `tofugraph runner` and reports back:

- **GitHub Actions** (the default): the Worker starts a workflow in the
  repository, and cloud credentials stay in the workflow.
- **A self-hosted agent** (`runner: agent`): `tofugraph agent` runs on a
  machine of yours, which keeps working when GitHub Actions is down and can
  reach networks that Actions cannot. See [Self-hosted agents](#self-hosted-agents).

Both run the same code, and a run is claimed by exactly one of them.

## Setup

1. **Create the GitHub App** with the root key. The command prints a link
   that creates the App on GitHub from a manifest; open it within 10 minutes.

   ```sh
   tofugraph github setup --name tofugraph-acme [--org acme] [--public]
   ```

   A server has one App. Running setup again with `--replace` replaces it:
   the new App has none of the old one's installations, so each must be
   installed and linked again. An App made before Tofugraph kept its OAuth
   client cannot confirm who links an installation, and must be replaced
   before new installations can be linked. To replace it:

   1. Note what is linked: `tofugraph github status --tenant NAME` for each
      tenant lists its installations.
   2. Run `tofugraph github setup --replace` with a new `--name`, since the
      old App keeps its name until it is deleted. From then on, the old
      App's webhooks are refused and pull requests are not planned or
      applied until their installation is linked again; links that
      `github install` made for the old App stop working.
   3. For each installation, run `tofugraph github install` again with a
      tenant admin key, open the link, and install the new App on the same
      repositories.
   4. Check with `tofugraph github status` that every installation is
      listed again, then comment `tofugraph plan` on open pull requests.
   5. Delete the old App on GitHub, under Settings, Developer settings,
      GitHub Apps, so that it no longer has access to the repositories.

   The App's private key, webhook secret and OAuth client secret are
   stored in the deployment's Durable Objects, encrypted when
   `TOFUGRAPH_ENCRYPTION_KEY` is set. Use
   `--public` when tenants install the App in more than one GitHub account.

2. **Install it for a tenant** with a tenant admin key, and pick the
   repositories:

   ```sh
   tofugraph github install --tenant acme --account acme
   ```

   After the installation, GitHub asks you to sign in with the App, and
   Tofugraph shows the account and the tenant and asks you to confirm the
   link. The installation is linked only if it is on the named account and
   you administer that account: it is your own, or you are an owner of the
   organization. The sign-in and the confirmation must happen in the
   browser that opened the link, within 10 minutes. Each installation
   belongs to one tenant. `tofugraph github status` shows them.

   Then say which repositories may run, and on which states: nothing runs
   until the tenant's `repos` setting names one repository, or its
   `repo_states` setting names the states of each (see
   [Tenant settings](#tenant-settings)).

3. **Add the workflow** to each repository's default branch, or set up an
   [agent](#self-hosted-agents) instead:

   ```sh
   tofugraph github workflow --tenant acme > .github/workflows/tofugraph.yml
   ```

   Add steps that log in to your cloud before the step that runs the
   runner. When an apply fails or the job is cancelled and the server took
   no copy of the state it wrote, the last step keeps an encrypted copy as
   the artifact `tofugraph-recovery`; see [Transactions](transactions.md).
   The runner step stops after 345 minutes so that the last step still
   runs inside the job's 360-minute limit; your login steps count against
   that limit too, so keep them short. The job downloads the runner from your server and runs it only
   if its SHA-256 matches the one in the file, which is the runner of the
   server version that printed it; it checks the file again right before
   running it.

   After upgrading the server, print the workflow again, copy your login
   steps into it, and commit it. Until then, jobs stop at the download
   because the server's runner no longer matches; the server also refuses
   runners older than itself. Upgrade self-hosted agents with the server
   too. A workflow printed by an earlier version that runs
   `npx tofugraph@...` must be replaced too.

   See [What a plan can reach](#what-a-plan-can-reach) before you add the
   login steps.

   The workflow always runs from the default branch, whatever the pull
   request's base, and the server accepts claims only from that workflow
   file on that branch, and only from the workflow run it started for the
   run being claimed. So a pull request cannot change what its own plan or
   apply runs with, a workflow started on another branch cannot claim runs,
   or end a run by failing, and one run's job cannot claim another run.

4. **Describe the projects** in `.tofugraph.yml` at the repository root.

## .tofugraph.yml

```yaml
version: 1
runner: actions              # or agent
apply: before_merge          # or on_merge
require: [approved, mergeable, checks]
projects:
  - name: network
    dir: infra/network
    state: network           # a state in the tenant
    workspace: default
    when_modified: ["*.tf", "*.tfvars", "../modules/**"]
    autoplan: true
  - name: app-prod
    dir: infra/app
    state: app
    workspace: prod
    var_files: [prod.tfvars]
```

- Each project's backend block is `backend "http" {}` with no settings; the
  runner points it at the project's state. The runner passes the state's
  addresses to `init` on the command line, where they override any address
  in the block, and fails a project that uses another backend.
- `when_modified` globs are relative to `dir`, may use `**`, and a glob
  starting with `!` excludes. The default is `["**/*.tf", "**/*.tfvars",
  "**/*.tofu"]`. Here and in the tenant's settings, a glob is at most 256
  characters with at most 16 wildcards, and a list has at most 100 globs.
- `name` defaults to `dir`. `autoplan: false` plans only on request.
- `runner` picks the executor for every project of the repository; the
  default is the tenant's `runner` setting.
- `runner`, `apply` and `require` are read from the file on the
  repository's default branch, whatever the pull request's head or base, so
  a pull request cannot change how its own runs execute, or when and under
  what conditions they apply. The file at the pull request's head may only
  add requirements. A change to these settings takes effect once it is
  merged into the default branch. Projects are read from the head. While
  the file on the default branch is invalid, nothing is planned or applied;
  the settings last read at the same head are kept meanwhile, so that its
  plans stay listed and a merge after the file is fixed is still applied.
  A plan or apply run also starts only on the runner the default branch
  names when its job claims it.
- A `tofugraph plan` or `tofugraph apply` comment reads the default
  branch's file again once the commenter's access was checked. Each plan
  records the settings it was planned under: the runner, apply mode and
  requirements from the default branch, and the tenant's `require`,
  `apply_teams`, `apply_modes` and `runners`. A requirement the default
  branch drops changes them too, even when the head still names it.
  A plan applies, by comment or on merge, only while these are unchanged;
  otherwise it must be planned again. An apply run starts only while they
  are the ones its apply was approved under, so a requirement or apply
  team added after the approval stops it. When a runner claims an apply,
  the default branch's file is read again for this, on the branch the
  claim checked the workflow on, and the person's write access, the apply
  teams and the requirements are checked again. The claim is refused if
  that branch is no longer the default once the file is read, or if the
  pull request got a new head, or was closed or merged, while the
  requirements were checked. The default branch is read again after the
  requirements too, and the claim is refused if it changed, or if its file
  no longer gives the settings the apply was approved under. A change to the
  tenant's settings while a comment or merge is checked refuses it, even
  if the settings were changed back.
- Only a merge into the default branch applies. A pull request merged into
  another branch applies nothing and its plans are discarded, since the
  rules that protect the default branch, such as required reviews and
  statuses, need not protect that branch; its comment says so before the
  merge, and its `tofugraph/apply` status passes.
- On merge, the file is also read at the commit the merge made, and on the
  default branch as it is now: each must still say `apply: on_merge` with
  the runner the plans ran on, and their requirements are added to those
  read before the merge.
  This catches a change to the default branch that the server did not see
  while the pull request was open. A plan made before the default branch
  changed its runner, apply mode or requirements is not applied on merge,
  and is discarded.
- The `checks` requirement reads every commit status and check run of the
  head commit, up to 1,000 of each, and fails when there are more. Only
  statuses named `tofugraph/plan` and `tofugraph/apply` that the App set
  itself, or that an App it replaced set, are left out, before the newest
  status of each name is taken, so a newer one the App set cannot hide
  another producer's. Apps replaced by a server older than this are not
  known; a status they left on a commit counts as a check.
- When it applies, a pull request's projects must still be on states that
  `states` and `repo_states` allow. Each run is checked against `repos`,
  `states` and `repo_states` again when it is dispatched and when a runner
  claims it. Deliveries that arrive late cannot move a pull request back to
  an older commit: the pull request is read from GitHub as it is now. A
  late reopen does not discard plans made since the pull request was
  reopened, a late close of a pull request that was reopened and merged
  since is taken for the merge, and each close or merge is handled once.
  When GitHub cannot say how the pull request is now, a close is taken as
  its delivery says only if it is about the commit recorded last, and a
  merged pull request is never taken for closed. A close that a server
  before this one was still trying again when it was replaced is tried
  again by this one.
  An apply is refused if the pull request's head moved while it was
  checked, and a comment is dropped if the head moves while the comment
  reads the settings of a new head. A late event for the current head
  keeps a project planned by name listed, and so does a time when the
  settings cannot be read.
- Workflows are started on, and claimed from, the default branch as GitHub
  names it when the run starts and when it is claimed, not as a webhook
  named it. A claim checks the App, its installation and the tenant's
  settings again last, just before it issues the run's token; a change to
  the tenant's settings from when the claim began, the workflow file
  among them, refuses it. A run is bound to the App as the server's root
  holds it when the run is dispatched, so a run dispatched right after the
  App was replaced is claimed under the new App.
- A repository without `.tofugraph.yml` is ignored.

## Commands

Comment on the pull request:

| Comment | Does |
| --- | --- |
| `tofugraph plan [-p NAME]...` | plans every changed project, or the named ones |
| `tofugraph apply [-p NAME]...` | applies the plans made at the current commit |
| `tofugraph unlock` | discards the pull request's plans and releases their reservations |
| `tofugraph help` | lists the commands |

Planning and unlocking need write access to the repository; unlocking works
also while the settings cannot be read. Applying needs write access,
membership of one of the tenant's `apply_teams` when it has any, and the
apply requirements:

- `approved`: an approving review of the head commit and no outstanding
  change request, both counted only from reviewers with write access to the
  repository. An approval of an earlier commit does not count, so a push
  after the approval needs a new one.
- `mergeable`: no merge conflicts. It is read from GitHub again just
  before the apply starts, and the apply is refused if GitHub found
  conflicts then, or, before a workflow or agent claims the run, is still
  working them out.
- `checks`: every other commit status and check run of the head commit
  passed, and at least one has reported. Tofugraph's own statuses,
  `tofugraph/plan` and `tofugraph/apply`, are left out, so a repository
  without any other CI cannot meet this requirement.
- `confirmed`: a person confirmed exactly these plans with a
  [passkey](#passkey-confirmations), such as a fingerprint reader.

An apply comment applies the head it was first read at. If handling it
fails and it is tried again after a push, or GitHub sends it again after
its tries ran out, it is refused: comment again to apply the new head.

Comments on pull requests from forks are ignored.

### Passkey confirmations

GitHub lets nobody approve their own pull request, and an approval can come
from anything that holds a person's GitHub login. The `confirmed`
requirement asks instead for a passkey that the tenant registered: Touch
ID, Windows Hello, a phone or a security key. It can be used beside
`approved` or in its place.

**Set it up.** Register a passkey first, then require it:

```sh
tofugraph passkeys add --tenant acme --github alice --name alice-laptop
```

The command prints a link that works once, for 10 minutes. Open it in the
browser that will use the passkey, and keep it to yourself: with the root
key, it registers the passkey of whoever opens it first. A tenant's first
passkey needs the root key. With `--github`, the page first asks you to
sign in to GitHub as that user, and the passkey then
[belongs to that account](#passkeys-and-github-accounts); leave it out to
register a passkey that belongs to none. Then add `confirmed` to the tenant's `require`
[setting](#tenant-settings), or, for one repository, to `require` in the
`.tofugraph.yml` on its default branch. While `confirmed` is required and
the tenant has no passkey, every apply is refused. If the tenant has agent
keys, look at `tofugraph keys list` first and delete those you do not know:
whoever holds one decides what the plans of its repositories contain.

**Confirm.** When a plan has changes, the pull request's comment links to a
page on your server, and `tofugraph/apply` stays pending. The page shows the
pull request with its author and title, the commit, and each project's plan
output, with a link to the diff. It says in words what each plan changes,
with what it destroys first, and repeats the total above the button, which
comes after the plans. The server keeps the last 64 KiB of a plan's output,
and the page says when the start was cut. The button asks for the passkey.
After that, the comment says who confirmed the plans, with which passkey and
when, and the page says what is left to do, and later whether the plans were applied
or must be planned again. Confirming applies nothing:
comment `tofugraph apply`, or merge with `apply: on_merge`, as without it.
With `apply: on_merge`, confirm before you merge: after the merge, there is
nothing left to confirm. A pull request into another branch than the default
one is not asked for a confirmation then, since merging it applies nothing.

A confirmation covers the plans the page showed and nothing else: the
repository, the pull request, its head commit, and for each project the
transaction, the SHA-256 of the saved plan and the settings it was planned
under. After a push, a new plan, a change to those settings or the
passkey's removal, the plans must be confirmed again, and a plan whose
transaction expired or was discarded must be made again. This is checked
when the apply is asked for and again when a runner claims it. Plans made
while someone has the page open are not confirmed by it; the page shows them
and asks again.

**Manage passkeys** with a tenant admin key that reaches every state:

| Command | Does |
| --- | --- |
| `tofugraph passkeys list` | lists the tenant's passkeys, by whom they were added and when they were last used |
| `tofugraph passkeys add --github LOGIN --name NAME` | prints a link that registers one; give one of the two options or both |
| `tofugraph passkeys link ID` | prints a link that ties a registered one to its owner's GitHub account |
| `tofugraph passkeys invite --github LOGIN` | [invites a teammate](#invite-a-teammate) to make one |
| `tofugraph passkeys invitations` | lists the invitations that wait to be used or approved |
| `tofugraph passkeys remove ID` | removes one, or an invitation |
| `tofugraph passkeys admin ID` | with the root key, makes one an administrator's, for [the page that lists who has access](#see-and-change-who-has-access); `--remove` undoes it |

An admin key alone changes no passkey and does not drop the requirement.
With the root key, `add` needs only
the new passkey and `remove` acts at once. With any other key, both print a
link that asks for a registered passkey first. So does `tofugraph config set`
when the new settings drop `confirmed` from the tenant's `require` or change
its [`confirmations`](#who-must-confirm): its page
lists each setting that changes, as it is now and as it would be. Without a
registered passkey, that needs the root key. While the tenant's `require`
has `confirmed`, creating an [agent](#self-hosted-agents) key needs the root
key too. All of it, and every
confirmation, is in the tenant's audit log.

A passkey works only on the host name it was registered on. If the server
moves to another one, register passkeys there with the root key. The links
in comments use the address the GitHub App was set up with.

#### Passkeys and GitHub accounts

A passkey can belong to a GitHub account: the person signs in to GitHub on
the page that registers it. The comment then says who confirmed, such as
"confirmed by @alice with passkey alice-laptop", and so do the page and the
audit log. Such a passkey confirms plans only while its account can write to
the pull request's repository. This is checked when it confirms, when the
apply is asked for and when a runner claims it. If the account lost its
access after it confirmed, the apply is refused and someone else can confirm
the plans. The account is known by its id on GitHub, so it can change its
user name.

A passkey that belongs to no account keeps working as before. Its owner ties
it to theirs with the link of `tofugraph passkeys link ID`: they sign in to
GitHub and use that passkey. To give a passkey another account, remove it
and register a new one.

People sign in with the server's GitHub App. Tofugraph reads the user name
and id, and does not keep the access that GitHub gives it. GitHub lets
people sign in with a private App only if they are members of the
organization that owns it, or the user who owns it. If others confirm plans too,
such as outside collaborators, make the App public in its settings on
GitHub. Others can then install it, but an installation does nothing until
it is linked to a tenant.

#### Invite a teammate

`passkeys add` needs the new passkey and a registered one in the same
browser. To add someone who works elsewhere, invite them:

```sh
tofugraph passkeys invite --tenant acme --github bob
```

1. The command prints two links. Send the first to your teammate. It works
   once, for 24 hours, and only for that GitHub account.
2. They sign in to GitHub and create the passkey on their own device. Their
   page then shows a code, once. The passkey cannot do anything yet.
3. They tell you the code, in a call or in person.
4. Open the second link, within 24 hours of step 2. It shows their account
   and the code of the passkey that was made. If it is the same code,
   approve it with your own passkey.

If the codes differ, or your teammate says that the invitation was already
used, someone else made that passkey: remove the invitation with
`tofugraph passkeys remove ID`. An invitation needs a tenant admin key and
a registered passkey, not the root key.

#### See and change who has access

`https://<worker>/ui/access/TENANT` lists who has access to a tenant:

- the people who can write to its repositories or have a passkey, with their
  passkeys, the repositories, and what they can do with pull requests
- the open invitations
- the API keys, by name, role and what they reach, never the keys themselves

It also names what to look at, such as a passkey whose owner can no longer
write to any repository. Until a passkey of the tenant is used, the page
says nothing about the tenant, not even whether it exists. A passkey that
belongs to a GitHub account opens it only while that account can write to one of
the tenant's repositories. Nothing keeps you signed in: the list is gone when
you reload the page.

With an administrator's passkey, the page also has buttons to invite someone,
approve or withdraw an invitation, and remove a passkey. No API key is
needed, but each change asks for the passkey again. The root key says which
passkeys are an administrator's:

```sh
tofugraph passkeys admin --tenant acme ID
```

The command prints the page's address. `tofugraph passkeys list` shows the
ids, and which passkeys have the mark. A new passkey never has it, also when an
administrator invited its owner.

The repositories are those of the tenant's GitHub installations whose pull
requests may use one of its states, by its [settings](#tenant-settings). The
page makes at most 40 requests to GitHub, for the repositories with the
latest pull requests first, and at most the first 300 repositories of an
installation. It names what it did not read. While GitHub does not answer, only a passkey without an account opens the page; the
commands above still work.

#### Who must confirm

By default one passkey confirms a plan, whoever it belongs to. The tenant
setting `confirmations` says more for some states:

```json
{
  "require": ["confirmed", "mergeable"],
  "confirmations": [
    { "states": ["*"], "author": false },
    { "states": ["prod-*"], "people": 2, "from": ["acme/platform"] }
  ]
}
```

| Key | Default | Says |
| --- | --- | --- |
| `states` | | the states that the rule is for, as globs |
| `people` | `1` | how many people must confirm, from 1 to 20 |
| `from` | `[]` (anyone) | who counts: GitHub teams, such as `acme/platform`, and user names |
| `author` | `true` | whether whoever opened the pull request or pushed to its branch counts |

A person is a GitHub account: only passkeys that
[belong to one](#passkeys-and-github-accounts) count for a rule, and two of
the same account count once. Where several rules name a state, its plans need
all of them; one person can count for more than one. A state that no rule
names needs one passkey, as before. There can be 20 rules, each with up to
10 teams and names in `from`.

A rule goes by the state's name, and a pull request can name another state in
its `.tofugraph.yml`, also for a folder whose usual state has a strict rule.
So give every state a rule, with `"states": ["*"]`, and let it ask for what
you need of any pull request at all. With `states` and `repo_states` in the
[tenant settings](#tenant-settings), you can also limit which states
repositories may name.

The comment and the page say what each plan still needs, such as "1 of 2
confirmed, by @alice. One more person from acme/platform must confirm."
Someone whose confirmation would not count is told why. Where the page shows
several plans, theirs counts for those it can.

With `"author": false`, Tofugraph asks GitHub who changed the branch, from
the commit that is confirmed back to when the branch was made, also by a
force push. If GitHub's list has a gap or does not say who made a change,
such as one by a deploy key, or if there were more than 1,000, nobody can
confirm the plan. Open the pull request from a new branch then.

Leaving a team is checked as losing access is: when the apply is asked for
and when a runner claims it.

Tofugraph refuses rules that ask for more people than have a passkey that
belongs to an account. A change of the rules needs a registered passkey or
the root key, and plans that are open then must be made and confirmed again.

**Going back to a version without rules.** Tofugraph 0.1.13 and earlier
cannot read settings that have `confirmations`: every apply is refused, and
so are confirmations, until someone sets the settings again without them.
For that version an admin key is enough, without a passkey. After an upgrade
the rules are then gone, and must be set again. If nobody changed the
settings, the rules and the confirmations given before hold again.

#### What it does not protect against

- Rules do not stop someone with a tenant admin key and a passkey: they can
  change the rules, or invite an account that they control. Both are in the
  audit log. Anyone who holds such a key and a passkey, and can use someone
  else's GitHub session, can make a passkey that counts as that person.
- A pull request chooses which states it names, and so which rules it must
  meet. Where no rule covers the name, its author's own passkey is enough. A
  rule for `*` holds whatever the name is. An admin key alone, without a
  passkey, can change `states`, `repo_states` and `repos`, and so which names
  repositories may use.
- A user name in `from` goes by the name, not the account: if someone gives
  up their name and another account with a passkey takes it, that one counts.
  Prefer teams.
- `"author": false` looks at who pushed the branch, not at who wrote the
  commits. What someone pushed to another branch, and someone else then
  brought into this one, counts as the second one's. What a workflow or a bot
  pushed counts as the bot's, such as `github-actions[bot]`, and so does a
  pull request that it opened. Anyone who can write to the repository can
  make a workflow push their commit, and then confirm it themselves where one
  person is enough. Ask for two people where that matters.
- Plans still run a branch's code without a confirmation, with the same
  cloud credentials as applies; see
  [What a plan can reach](#what-a-plan-can-reach). That code can also change
  the output the page shows, so review the diff before you confirm.
- An applier key writes states and applies plans with the CLI, without any
  pull request. Give such keys only to what may apply unconfirmed.
- With `runner: agent`, whoever holds an agent key for the repository, or
  controls a machine that has one, decides what a plan contains and what the
  page shows, whatever the diff says.
- Whoever can deploy the Worker or holds the root key can change these
  rules. Where only a repository's `.tofugraph.yml` requires `confirmed`,
  so can whoever can push to its default branch, and a tenant admin key can
  still create agent keys.
- An administrator's passkey is enough to invite an account that its owner
  controls, and so to meet a rule that asks for two people. It is in the audit
  log. Make only those administrators whom you would give a tenant admin key.
- Removing someone's passkey does not end their access to the repositories.
  Whoever can still write to one can apply what others confirm: remove them
  on GitHub too. The [page that lists who has access](#see-and-change-who-has-access)
  shows people's access, not that of bots, deploy keys, or whoever can deploy the Worker.
- Losing access to a repository ends what an account's passkey can confirm
  there, but not what else a registered passkey can do: with links that an
  admin key makes, approve, add and remove passkeys, and change the settings.
  When someone leaves, remove their passkeys. The access of a passkey that belongs to no account is not
  checked at all.
- A passkey is as safe as where it is kept. One that a password manager
  syncs, such as iCloud Keychain, works on every device signed in to that
  account, and a device may take its password or PIN in place of a
  fingerprint. A security key keeps its passkey to itself.
- The page needs no login: whoever has the link from the comment can read
  the plans on it, whose output the comment may have had to cut. Only a
  registered passkey can confirm them.

### What a plan can reach

A plan runs the pull request's code before anyone approves it, and that
code can run programs, for example with the `external` data source or a
provider of its choosing. A pull request's plans and applies run the same
way: with GitHub Actions in the same workflow job, after the same login
steps, and on an agent as the same user. So a plan has the same cloud
credentials as an apply. Code in a pull request
that nobody approved can use them to change resources directly, outside
any transaction. It can also change what its own plan job reports, such as
the plan output in the comment, though not the saved plan that an apply
applies, which the server checks by its SHA-256.

So:

- Give the workflow job only credentials that you would trust with every
  pull request that someone with write access to the repository can open.
  Pull requests from forks are never planned.
- Review a pull request's code, not only its plan output, before you
  approve it.
- Keep projects whose credentials must not reach unapproved code in a
  repository that only people you trust with those credentials can push
  to.

## What happens

- **Opened, reopened or pushed:** the plans of older commits are discarded
  (never one that is being applied), and the changed projects are planned.
  A pull request recorded as closed is planned again by whichever event
  finds it open first, a push or a comment as much as its reopen.
- **Plan:** the runner opens the project's transaction, plans, reserves the
  instances the plan changes, and saves the plan file on the transaction. A
  plan with no changes ends its transaction at once.
- **Waiting:** a plan whose changes overlap another open plan reserves
  nothing and waits: the comment names what it waits for, and
  `tofugraph/plan` stays pending. It is planned again by itself, at the
  same commit, once the instances are free: when the other plan is applied,
  or discarded by an unlock, a close or its expiry, or when it no longer
  changes them. A pull request that lets go because it plans again goes
  first. Of several that wait on a state, the oldest plan is made again
  first, and the others after it, one at a time. A push or
  `tofugraph plan` plans at once instead, and `tofugraph unlock` or closing
  the pull request ends the wait. After 10 plans in a row that others got
  ahead of, the plan counts as failed until someone comments
  `tofugraph plan`.
- **Changes another pull request applied:** when a plan changes instances
  that another pull request was the last to apply, and the head does not
  have that pull request's commits, the comment and the
  [confirmation page](#passkey-confirmations) say that applying the plan
  may undo them. This is so while the other pull request is applied and not
  merged, and after its merge until the branch has the merge. It is a
  warning and refuses nothing. It is worked out when the plan is made: after
  merging the default branch into yours, the new plan says it no more. A
  merge that was taken off its branch again, by a reset or a force push,
  still counts as merged.
- **Apply:** the runner downloads the saved plan, applies it, and commits
  the transaction, which merges the changed instances into the latest state.
- **Merged:** with `apply: on_merge`, the plans made at the merged commit
  are applied, if the pull request was merged into the default branch, the
  person who merged it is a member of one of the tenant's `apply_teams`
  (when it has any) and the apply requirements are met, `mergeable` aside,
  and the pull request's other plans are discarded. Otherwise the comment says why nothing was applied, and the plans are
  discarded, as they are when a pull request is closed. With
  `apply: before_merge`, a merge applies nothing: plans that were not
  applied are discarded, and the comment names their projects, since the
  branch now has changes that are not live, unless they were applied another
  way, for example from a workstation. In both modes it also names the
  projects that had no finished plan, because it failed, still ran or
  waited, or was never made; with `apply: on_merge`, only after a merge into
  the default branch. Apply them from a new pull request that changes them,
  or comment `tofugraph plan -p NAME` on one that does not. A close or merge
  that cannot be handled, for example while GitHub does not answer, is
  tried again, as every webhook delivery is. A merge tried again goes on
  where it stopped: the applies it already started are kept, and while
  GitHub does not answer its checks, the plans are kept too, until the last
  try. Once a merge's checks pass, an earlier error reading
  `.tofugraph.yml` is no longer shown.

The pull request has one comment that Tofugraph keeps editing, with a row
per project and each plan's output, and two commit statuses:
`tofugraph/plan` and `tofugraph/apply`. Make `tofugraph/apply` a required
status to keep unapplied plans from being merged.

Outputs in the comment are in color: green for what a plan adds, orange for
what it changes and red for what it destroys or replaces. GitHub colors a
line by its first character, so the comment moves the plan's `+`, `~` and
`-` there and writes `~` as `!`. The
[confirmation page](#passkey-confirmations) colors the same lines and leaves
their text as it is, and a GitHub Actions job's log has the colors of `tofu`
itself, unless the job sets `NO_COLOR`. With colors, `tofu` and `terraform`
print a frame around errors and warnings, which the comment then shows too.

A pull request that changes no project gets passing statuses and no comment,
unless there is something to report, such as an invalid `.tofugraph.yml`. A
comment already posted stays and is kept up to date. With `confirmed` required,
`tofugraph/apply` stays pending until the plans are confirmed, also with
`apply: on_merge`. With `apply: on_merge`,
`tofugraph/apply` stays pending while a plan would not be applied on merge,
for example because the default branch changed how the pull request
applies since it was planned, or the tenant no longer lets the repository
use the plan's state; comment `tofugraph plan` to plan again. Each time the
statuses are updated, the default branch's `.tofugraph.yml` is read again
for this; while it cannot be read, the status stays pending and it is read
again later. A
pull request that had statuses keeps getting them on every new head, also
one that removes `.tofugraph.yml`: with no projects, both pass. Until
`.tofugraph.yml` is read at a new head, both stay pending, since the
projects it changes are not known; `tofugraph plan` reads it.

## Runs and timeouts

`tofugraph runs list --repo acme/infra --pr 12` shows a pull request's
runs. A run fails when:

- its workflow does not start within 15 minutes, or GitHub confirms none
  of 6 attempts to start it and no workflow claims it within 15 minutes of
  the last. A workflow that any attempt started may claim the run for 15
  minutes after the latest attempt, also while the run waits for the pull
  request's apply, and never after;
- it is for an agent, and no agent that covers the repository claims it
  within 15 minutes (the Worker variable `TOFUGRAPH_CLAIM_TIMEOUT_SECONDS`
  changes this). While every slot of such an agent is taken by runs in
  progress, a run waits for a free slot for up to 6 hours instead;
- its runner sends no heartbeat for 10 minutes (the Worker variable
  `TOFUGRAPH_HEARTBEAT_TIMEOUT_SECONDS` changes this), or it runs longer
  than 6 hours;
- its workflow run ends without reporting.

A failed plan's transaction is aborted. An apply that no runner claimed
yet is cancelled when its project is planned again or the pull request is
closed, even if its workflow was started. If an apply fails before any
runner claimed it, its plan is kept: comment `tofugraph apply` to try
again, or, once the pull request is merged or closed, drop the plan with
the `tofugraph tx abort` command in the message. Once an apply started,
its transaction is kept open on failure, because the apply may have changed
resources. A new push, `tofugraph unlock`, closing or merging the pull
request does not end it either, and `tofugraph apply` does not start it a
second time. The comment lists it under **Needs attention**, and the
`tofugraph/apply` status fails, until someone looks at the job and runs
`tofugraph tx commit ID`, or, if the apply changed nothing,
`tofugraph tx abort ID --discard-state` with an applier key. The comment
and the status are updated as soon as that happens. An apply counts as
successful only when its transaction was committed as a new revision: one
whose runner reported success but whose transaction is still open, was
discarded or cannot be read fails, and is listed the same way while its
transaction is open.

An apply that stops reporting before it told the server that its apply
started cannot start it any more: the server settles that with the state
object at once, so nothing is listed, its token stops working, and
`tofugraph apply` can try again. Applies that were running, or had failed
within the last day, when the server was upgraded to this check are
recorded as started in the state object, even if their job ended before
the server got to them, and are listed until someone commits or discards
their transaction. Of several attempts to apply the same transaction, only
the last is taken as applying it; the tokens of the earlier ones stop
working.

A new push, `tofugraph unlock` or closing the pull request discards the
plan of a listed transaction only once the server knows that nothing was
applied in it: the transaction is aborted then, which frees what it
reserved. When aborting the transaction of a discarded plan fails, the
server tries again each time it updates the pull request, until the state
object takes it.

A plan that reports no changes must reserve none; its transaction is then
closed. A plan whose transaction reserves changes fails instead.

When an update to the comment or the statuses fails, it is tried again
with growing pauses, up to 10 times. The statuses are sent even when the
comment cannot be. While the server cannot read a listed transaction, it
asks again every few minutes, up to an hour apart, until it can.

When a plan run reports, its plan is frozen: the plan file and the
reserved changes can no longer be replaced, and the apply run checks that
the plan file it downloads is the one that was planned and approved. A plan
made before an upgrade that added this check is refused at apply: comment
`tofugraph plan` to plan it again.

Transactions expire after `TOFUGRAPH_TX_TTL_HOURS` (24 by default), so a
plan that waits longer must be made again with `tofugraph plan`.

## How a job proves who it is

The workflow has `id-token: write`. The runner asks GitHub for an OIDC token
whose audience is the server's URL and claims its run with it. The server
checks the token's signature and issuer, that its repository is the pull
request's repository, and that it comes from the configured workflow file.
A run is claimed only while the GitHub App and the installation it was
dispatched under are still the tenant's, and while the tenant allows its
runner. A comment starts its runs through the installation that sent it.
A run can be claimed once. The claim returns a run token (`tgr_...`) that
reaches only the run's own transaction on the project's state and
workspace, with planner rights for a plan and applier rights for an apply,
and stops working when the run ends. The runner sends a heartbeat four
times per heartbeat timeout, at most every two minutes, as the claim says.
An apply that stopped sending heartbeats after it started its apply may
still be running, so its token keeps working for its own transaction for
24 hours after the run failed, or until GitHub reports that the job's
workflow run completed, successfully or not, even if the settings no longer
name its repository or workflow file. For that time the token can only
finish the apply its run started: the state server refuses it for anything
else, such as starting the apply, if the run had not started it. So can
the token of an apply run that a runner older than the server's run
protocol claimed before the server was upgraded. An apply
run from a runner older than the server's run protocol may have been
applying without saying so first; when it stops reporting, its transaction
is recorded as started and kept until someone commits or discards it.

## Self-hosted agents

An agent runs plans and applies on a machine you choose, for repositories
whose `.tofugraph.yml` on the default branch says `runner: agent`. It needs
`tofu` or `terraform`, `tar`, Node.js 22, the cloud credentials the
projects use, and outbound HTTPS to the Worker and to GitHub's API. Nothing
connects to it.

1. **Create an agent key** with a tenant admin key, or with the root key
   while the tenant requires
   [passkey confirmations](#passkey-confirmations). `--repos` limits the
   key to repositories matching up to 50 globs, compared without regard to
   case; the default is all of them.

   ```sh
   tofugraph keys create --tenant acme --name build-1 --agent --repos 'acme/*' > /etc/tofugraph/agent-key
   chmod 600 /etc/tofugraph/agent-key
   ```

   An agent key can only list and claim the runs of its repositories. It
   cannot read or write states.

2. **Run the agent.** It reads the key from a file, never from the command
   line or the environment:

   ```sh
   TOFUGRAPH_URL=https://tofugraph.example.com \
     tofugraph agent --key-file /etc/tofugraph/agent-key --run-as tofugraph-run --concurrency 2
   ```

The agent holds a WebSocket to the tenant's Durable Object, which sends it
new runs as they are queued and hibernates in between, and it also polls
once a minute in case a message was lost. Several agents can share a key
or have their own; whichever claims a run first runs it. For each run, the
claim returns a run token and a GitHub token that can only read that one
repository for an hour. The agent downloads the run's commit with it,
unpacks it into a fresh directory (under `--work-dir`, or the system's
temporary directory) and runs `tofugraph runner` there, passing the run
token on its standard input, then deletes the directory. If anything fails
after the claim, the agent reports the failure, so the run fails at once.

`--concurrency` (default 2) is how many runs the agent works on at once.
Runs beyond that wait for a free slot, for up to 6 hours, while the agents
that cover the repository have all their slots busy. If such an agent has a
free slot but does not claim the run, for example because its work
directory is unusable, the run fails after the claim timeout, and the
message says to check the agent's log. A free slot is checked twice, so an
agent that is between two runs is not taken for one that cannot run it. `tofugraph agents --tenant acme`
lists the agents with their open connections, the runs they are working on
and when they were last seen. When its key is deleted, an agent finishes
the runs in progress and exits with an error.

### Isolating runs

Plans run the pull request's code, which can run programs (for example
with the `external` data source), and plans run without approval. That
code can do anything the user it runs as can do. Without `--run-as`, that
is the agent's own user, so it can also read the agent key, for example
from the key file or the agent's memory, and take runs with it.

With `--run-as USER`, the agent, which must then run as root, starts each
run as `USER`, with a home directory inside the run's directory. That user
owns only the run's checkout, and cannot read the key file or the agent's
memory. The commit is unpacked and the checkout deleted as that user too.
When a run ends, the agent kills whatever is left in its process group.
Give the user the cloud credentials the projects need and nothing else, and
make sure it can run `tofu` and `tofugraph`. Pull requests from forks are
never run.

Runs under the same user are not isolated from each other: a run can start
a process that leaves its process group, and that process can read and
change the checkouts of later runs. Use a user that nothing else runs as,
and give each agent its own. Where one pull request's code must not be
able to touch another's, do not rely on `--run-as` alone: run agents in
containers or virtual machines that you replace regularly.

### Stopping

On SIGINT or SIGTERM the agent stops taking runs, waits for the runs in
progress and exits; a second signal makes it exit at once. Each run is in
its own process group, so a Ctrl-C in a terminal does not interrupt it, and
a run left behind finishes and reports on its own. Under systemd, signal
only the agent and give it time to drain:

```ini
[Service]
ExecStart=/usr/bin/env tofugraph agent --key-file /etc/tofugraph/agent-key --run-as tofugraph-run
Environment=TOFUGRAPH_URL=https://tofugraph.example.com
KillMode=mixed
TimeoutStopSec=6h
Restart=on-failure
```

## Tenant settings

`tofugraph config get` and `tofugraph config set FILE` (admin) read and
replace a tenant's settings, as JSON:

| Setting | Default | Repositories may |
| --- | --- | --- |
| `require` | `["approved", "mergeable"]`; also `checks` and `confirmed` | add requirements |
| `apply` | `"before_merge"` | choose a mode in `apply_modes` |
| `apply_modes` | `["before_merge", "on_merge"]` | nothing |
| `runner` | `"actions"` | choose `actions` or `agent`, if `runners` allows it |
| `runners` | `["actions", "agent"]` | nothing |
| `apply_teams` | `[]` (anyone with write access) | nothing |
| `repos` | `[]` (every repository of the installations) | nothing; globs such as `acme/*` |
| `states` | `[]` (every state) | nothing; projects on other states are refused |
| `repo_states` | `{}` | nothing; see below |
| `workflow` | `"tofugraph.yml"` | nothing |
| `confirmations` | none | nothing; [who must confirm](#who-must-confirm) the plans of which states, with `confirmed` in `require` |

`repo_states` maps repository globs to the state globs their projects may
use, such as `{"acme/network": ["network-*"], "acme/app-*": ["app-*"]}`.
A repository matched by an entry may use only the states its entries allow.
Once `repo_states` has any entry, a repository that no entry matches may
use no state. With no entries, a repository may use the states the tenant
allows only when `repos` names that one repository, without wildcards,
such as `{"repos": ["acme/infra"]}`; otherwise nothing runs. An
installation can cover more repositories than the one meant to run, and
write access to one of them must not give access to the states of all. A
pull request planned before the settings changed is checked against them
again when it applies.

## GitHub Enterprise Server

Set the Worker variables `TOFUGRAPH_GITHUB_URL`,
`TOFUGRAPH_GITHUB_API_URL` and `TOFUGRAPH_GITHUB_OIDC_ISSUER` to the
server's web URL, API URL and Actions token issuer.
