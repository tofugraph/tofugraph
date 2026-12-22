// The home page.
import { code, copyBlock } from "./code.mjs";
import { heroGraph } from "./hero.mjs";

export const REPO = "https://github.com/tofugraph/tofugraph";

export const home = () => `
<section class="hero band">
  <div class="hero-text">
    <h1><span>One shared state.</span> <span>Parallel runs.</span></h1>
    <p class="lede">Tofugraph is a free, open-source state server for OpenTofu and Terraform. With the Tofugraph CLI, two pull requests can plan and apply in parallel when they change different resources in the same state.</p>
  </div>
  <form class="demo" aria-label="How two pull requests share one state">
    ${heroGraph()}
    <p class="outcome"><span class="when-share">Both pull requests can apply in parallel</span><span class="when-clash">#15 conflicts with #12 over the web server</span><span class="when-lock">#15 must wait for #12 to finish</span></p>
    <fieldset>
      <legend>Two pull requests, one state</legend>
      <div class="modes">
        <input type="radio" name="mode" id="mode-share" checked><label for="mode-share">Different resources</label>
        <input type="radio" name="mode" id="mode-clash"><label for="mode-clash">Same resource</label>
        <input type="radio" name="mode" id="mode-lock"><label for="mode-lock">Whole-state lock</label>
      </div>
    </fieldset>
    <ul class="prs">
      <li class="pr-row-a"><b>#12</b> <span>Resize the web tier</span>
        <em class="when-share">reserves web, lb and dns</em><em class="when-clash">reserves web, lb and dns</em><em class="when-lock">locks the whole state</em></li>
      <li class="pr-row-b"><b>#15</b> <span>Upgrade the database</span>
        <em class="when-share">reserves db and cache</em><em class="when-clash">refused: it wants db, cache and web</em><em class="when-lock">waits, though it changes only db and cache</em></li>
    </ul>
  </form>
  <div class="hero-go">
    <p class="actions"><a class="button" href="/docs/#quick-start">Set up Tofugraph</a><a href="${REPO}">View on GitHub</a></p>
    ${copyBlock("hero-cmd", "npx @tofugraph/cli deploy", "sh", "Copy the deploy command")}
    <p class="needs">Runs in your own Cloudflare account. Deploying takes Node.js 22.19 or later and a Cloudflare API token.</p>
  </div>
</section>

<section class="band run">
  <div class="intro">
    <h2>How parallel runs share a state</h2>
    <p>Use <code>tofugraph plan</code> and <code>tofugraph apply</code> with your existing OpenTofu or Terraform installation. Tofugraph reserves the resources in each plan and merges the changes when the run finishes.</p>
  </div>
  <ol class="steps">
    <li><h3>Begin</h3><p>The run gets its own view of the state, starting from the latest revision.</p></li>
    <li><h3>Plan</h3><p>Your binary plans as usual. Nobody else is blocked while it does.</p></li>
    <li><h3>Reserve</h3><p>The resource instances the plan changes are held for this run. A second plan that wants one of them is refused at once.</p></li>
    <li><h3>Apply</h3><p>The server first checks that the plan still fits the state, before anything changes.</p></li>
    <li><h3>Commit</h3><p>Only the changed instances are merged into the latest state, as a new revision.</p></li>
  </ol>
  <div class="terminals">
    <figure><figcaption>Two runs change different resources</figcaption>${code(`# You resize the web tier
$ tofugraph plan --out web.tfplan
tofugraph: transaction H37iMeiEJARmQn2B reserves 3 planned changes on acme/network/default.

# A teammate upgrades the database at the same time
$ tofugraph plan --out db.tfplan
tofugraph: transaction O32lCDv9tfUi63ms reserves 2 planned changes on acme/network/default.

# Both apply, and both changes end up in the state
$ tofugraph apply web.tfplan
tofugraph: committed transaction H37iMeiEJARmQn2B as revision 42 (3 instances changed).
$ tofugraph apply db.tfplan
tofugraph: committed transaction O32lCDv9tfUi63ms as revision 43 (2 instances changed).`, "console")}</figure>
    <figure><figcaption>A third run wants the web server too</figcaption>${code(`# While your plan holds its reservation
$ tofugraph plan --out other.tfplan
tofugraph: the plan conflicts with other changes to this state; nothing was applied:
the plan changes resources that other transactions changed or reserved
  aws_instance.web: reserved by transaction H37iMeiEJARmQn2B`, "console")}</figure>
  </div>
  <p class="aside">These examples are shortened. They leave out the output of <code>tofu</code> itself.</p>
  <p class="more"><a href="/docs/transactions/">How transactions are checked and merged</a></p>
</section>

<section class="band split backend">
  <div>
    <h2>Works with the built‑in HTTP backend</h2>
    <p>OpenTofu and Terraform include an HTTP backend that works with Tofugraph. Update your backend configuration and run <code>tofu init -migrate-state</code> to migrate existing state. No additional provider or plugin is required.</p>
    <p>You can still use <code>tofu apply</code> with normal state locking. Use <code>tofugraph apply</code> for resource-level reservations.</p>
    <p>The HTTP backend does not support <code>tofu workspace</code>, so give each workspace its own address.</p>
    <p class="more"><a href="/docs/http-backend/">The backend protocol, locking and limits</a></p>
  </div>
  ${code(`terraform {
  backend "http" {
    address        = "https://tofugraph.acme.workers.dev/acme/network"
    lock_address   = "https://tofugraph.acme.workers.dev/acme/network/lock"
    unlock_address = "https://tofugraph.acme.workers.dev/acme/network/lock"
    username       = "tofugraph"
  }
}`, "hcl")}
</section>

<section class="band pulls">
  <div class="intro">
    <h2>Plan and apply from the pull request</h2>
    <p>Connect your own GitHub App. Tofugraph automatically plans changes to affected projects and posts the results on the pull request. Comment <code>tofugraph apply</code> to apply the saved plan once your requirements are met.</p>
  </div>
  <div class="pull-demo">
    <div class="comment">
      <p class="who"><b>tofugraph-acme</b> commented on #12 <span class="sample">Example</span></p>
      <h3>Tofugraph</h3>
      <p>Commit 4e1f798</p>
      <div class="scroll"><table>
        <thead><tr><th>Project</th><th>State</th><th>Plan</th><th>Apply</th></tr></thead>
        <tbody>
          <tr><td>network</td><td>network/default</td><td>+0 ~3 -0</td><td>applied</td></tr>
          <tr><td>app-prod</td><td>app/prod</td><td>no changes</td><td></td></tr>
        </tbody>
      </table></div>
      <details><summary>network: plan output</summary>${code(`  # aws_instance.web will be updated in-place
  # aws_lb.main will be updated in-place
  # aws_route53_record.www will be updated in-place

Plan: 0 to add, 3 to change, 0 to destroy.`)}</details>
      <details><summary>network: apply output</summary>${code(`Apply complete! Resources: 0 added, 3 changed, 0 destroyed.`)}</details>
    </div>
    ${code(`# .tofugraph.yml
version: 1
runner: actions        # or agent
apply: before_merge    # or on_merge
require: [approved, mergeable, checks]
projects:
  - name: network
    dir: infra/network
    state: network
  - name: app-prod
    dir: infra/app
    state: app
    workspace: prod`, "yaml")}
  </div>
  <dl class="facts">
    <div><dt>Runs in GitHub Actions</dt><dd>Your cloud credentials stay in your workflow, and the server never runs <code>tofu</code> itself.</dd></div>
    <div><dt>Or on your own machine</dt><dd>A self-hosted agent opens the connection to the server, so nothing has to reach it. It keeps working when Actions is down.</dd></div>
    <div><dt>Rules come from the default branch</dt><dd>A pull request cannot relax how its own runs execute or what they need before they apply.</dd></div>
    <div><dt>The approved plan is the applied plan</dt><dd>Tofugraph saves and freezes the plan file when the plan run reports, and checks its SHA-256 digest before the apply.</dd></div>
  </dl>
  <p class="note"><b>Plans execute code.</b> Planning and applying use the same cloud credentials. Limit those credentials to permissions you would grant anyone who can submit a pull request from a repository branch. <a href="/docs/pull-requests/#what-a-plan-can-reach">What a plan can reach</a></p>
  <p class="more"><a href="/docs/pull-requests/">Set up pull requests</a></p>
</section>

<section class="band split queries">
  <div>
    <h2>Search resources across states</h2>
    <p>Search all of your team's states with a single <a href="https://cel.dev">Common Expression Language</a> (CEL) filter. See what depends on a resource before you touch it, and what changed between two revisions.</p>
    <p>The query and list commands print JSON with <code>--json</code>, and the same HTTP API is open to your own tools.</p>
    <p>Queries hide sensitive values by default, and an applier can reveal them with <code>--show-sensitive</code>. Anyone who can read the state file can also read those values.</p>
    <p class="more"><a href="/docs/api/#searching-resources">Search fields and the HTTP API</a></p>
  </div>
  <div class="stack">
    ${code(`$ tofugraph resources --tenant acme \\
    --where 'type == "aws_instance" &&
             attrs.instance_type.startsWith("t3.")'
STATE            KEY                TYPE
app/prod         aws_instance.api   aws_instance
network/default  aws_instance.web   aws_instance`, "console")}
    ${code(`$ tofugraph blast-radius aws_vpc.main --state acme/network
ADDRESS             DISTANCE
aws_subnet.private  1
aws_instance.web    2`, "console")}
    ${code(`$ tofugraph states diff --state acme/network --from 1 --to 3
revision 1 -> 3: 2 changes
  update   aws_db_instance.main
  update   aws_instance.web`, "console")}
  </div>
</section>

<section class="band keep">
  <h2>How Tofugraph protects your state</h2>
  <dl class="facts">
    <div><dt>Every write is a revision</dt><dd>Old revisions are kept until you set a retention policy: a minimum age, a number of versions and a maximum age.</dd></div>
    <div><dt>Encrypted at rest by default</dt><dd>Stored states, plans, outputs and attributes are encrypted with AES-256-GCM. The first deploy creates the key, unless you turn encryption off.</dd></div>
    <div><dt>Conflicting commits are rejected</dt><dd>If someone else changed the same resource since your plan, the commit is refused and lists the addresses.</dd></div>
    <div><dt>An unfinished apply is never dropped</dt><dd>A transaction whose apply started does not expire. It stays open, with the state it wrote, until it is committed or a person discards it.</dd></div>
    <div><dt>Many teams, one deployment</dt><dd>Tenants are separate, with API keys that can be limited to some states, and an audit log of what was changed.</dd></div>
    <div><dt>Role-based access control</dt><dd>Viewers can read state. Planners can also lock and reserve resources. Appliers can also write state. Admins can also manage keys and delete state.</dd></div>
  </dl>
</section>

<section class="band runs-on">
  <h2>One Worker with managed storage</h2>
  <div>
    <p>A single Cloudflare Worker routes requests to Durable Objects backed by SQLite. They store your states, tenant information and server records. There are no separate database servers or containers to manage.</p>
    <p>Tofugraph is built to fit the Workers Free plan, which allows 100,000 requests a day and 5 GB of Durable Object storage. A typical apply makes a handful of requests.</p>
    <p class="more"><a href="/docs/architecture/">Read the architecture</a></p>
  </div>
</section>

<section class="band know">
  <h2>Before you start</h2>
  <dl class="facts">
    <div><dt>Early release · v{{version}}</dt><dd>Start with a small, non-production state. Back up existing state before migrating.</dd></div>
    <div><dt>Pull request runs are new</dt><dd>They are tested against a simulated GitHub and not yet proven in production. Try them on one repository first.</dd></div>
    <div><dt>States up to 8 MiB</dt><dd>That is the default limit. You can raise it, within the memory a Worker has.</dd></div>
  </dl>
</section>

<section class="band start" id="start">
  <div class="intro">
    <h2>Deploy Tofugraph in four steps</h2>
    <p>You need Node.js 22.19 or later and a Cloudflare account.</p>
  </div>
  <ol class="how">
    <li><div><h3>Deploy the server</h3><p>Create a Cloudflare API token with the Workers Scripts: Edit permission, and set it as <code>CLOUDFLARE_API_TOKEN</code>. The command prints a root key and an encryption key, each only once. Keep both in a secret manager.</p></div>
      ${copyBlock("start-1", `npx @tofugraph/cli deploy`, "sh", "Copy step 1")}</li>
    <li><div><h3>Create a tenant and a key</h3><p>Set <code>TOFUGRAPH_URL</code> to the address that the deploy printed and <code>TOFUGRAPH_API_KEY</code> to the root key. The last command prints the key that your team uses from here on.</p></div>
      ${copyBlock("start-2", `npm install -g @tofugraph/cli\ntofugraph tenants create acme\ntofugraph keys create --tenant acme --name ci --role applier`, "sh", "Copy step 2")}</li>
    <li><div><h3>Configure the HTTP backend</h3><p>Add the <a href="/docs/#quick-start">backend block</a> to your configuration and set <code>TF_HTTP_PASSWORD</code> to the new key. Then move the state you have.</p></div>
      ${copyBlock("start-3", `tofu init -migrate-state`, "sh", "Copy step 3")}</li>
    <li><div><h3>Run your first plan and apply</h3><p>Set <code>TOFUGRAPH_API_KEY</code> to the new key too. The plan reserves what it changes, and the apply commits it.</p></div>
      ${copyBlock("start-4", `tofugraph plan --out plan.tfplan\ntofugraph apply plan.tfplan`, "sh", "Copy step 4")}</li>
  </ol>
</section>

<section class="band close">
  <h2>MIT licensed, with nothing held back</h2>
  <p>Every feature on this page is in the open-source package. There is no paid edition, seat limit or account to create with us.</p>
  <p class="actions"><a class="button" href="/docs/">Read the docs</a><a href="${REPO}/issues">Report a problem</a></p>
</section>
`;
