// The home page.
import { code, copyBlock } from "./code.mjs";
import { heroGraph } from "./hero.mjs";

export const REPO = "https://github.com/tofugraph/tofugraph";

const planOutput = (tx) => `Plan: 0 to add, 1 to change, 0 to destroy.

tofugraph: transaction ${tx} reserves 1 planned changes on acme/network/default.
tofugraph: apply it with: tofugraph apply plan.tfplan
`;

export const home = () => `
<section class="hero band">
  <div class="hero-text">
    <h1>One state, many applies at once</h1>
    <p class="lede">Tofugraph is a free, open-source state server for OpenTofu and Terraform. Each run reserves only the resources it changes, so two pull requests can plan and apply on the same state at the same time.</p>
    <p>It runs on Cloudflare Workers in your own account, and it works on the Workers Free plan.</p>
    ${copyBlock("hero-cmd", "npx @tofugraph/cli deploy", "sh", "Copy the deploy command")}
    <p class="actions"><a class="button" href="/docs/">Get started</a><a href="${REPO}">Source on GitHub</a></p>
  </div>
  <form class="demo" aria-label="How two pull requests share one state">
    ${heroGraph()}
    <fieldset>
      <legend>Two pull requests, one state</legend>
      <div class="modes">
        <input type="radio" name="mode" id="mode-share" checked><label for="mode-share">Different resources</label>
        <input type="radio" name="mode" id="mode-clash"><label for="mode-clash">Same resource</label>
        <input type="radio" name="mode" id="mode-lock"><label for="mode-lock">Plain state lock</label>
      </div>
    </fieldset>
    <ul class="prs">
      <li class="pr-row-a"><b>#12</b> <span>Resize the web tier</span>
        <em class="when-share">planned, reserves web, lb and dns</em><em class="when-clash">planned, reserves web, lb and dns</em><em class="when-lock">holds the lock on everything</em></li>
      <li class="pr-row-b"><b>#15</b> <span>Upgrade the database</span>
        <em class="when-share">planned, reserves db and cache</em><em class="when-clash">refused: it also changes web, which #12 reserved</em><em class="when-lock">waits for #12 to finish</em></li>
    </ul>
  </form>
</section>

<section class="band run">
  <div class="intro">
    <h2>Your plan reserves its changes, and your apply merges them</h2>
    <p>Put <code>tofugraph</code> in front of <code>plan</code> and <code>apply</code>. It runs the <code>tofu</code> or <code>terraform</code> you already have, unmodified, inside a transaction.</p>
  </div>
  <ol class="steps">
    <li><h3>Begin</h3><p>The run gets its own view of the state, starting from the latest revision.</p></li>
    <li><h3>Plan</h3><p>Your binary plans as usual. Nobody else is blocked while it does.</p></li>
    <li><h3>Reserve</h3><p>The resource instances the plan changes are held for this run. A second plan that wants one of them is refused at once.</p></li>
    <li><h3>Apply</h3><p>The server first checks that the plan still fits the state, before anything changes.</p></li>
    <li><h3>Commit</h3><p>Only the changed instances are merged into the latest state, as a new revision.</p></li>
  </ol>
  <div class="terminals">
    <figure><figcaption>You change the web server</figcaption>${code(`$ tofugraph plan --out plan.tfplan
  # aws_instance.web will be updated in-place

${planOutput("H37iMeiEJARmQn2B")}`, "console")}</figure>
    <figure><figcaption>A teammate changes the database</figcaption>${code(`$ tofugraph plan --out plan.tfplan
  # aws_db_instance.main will be updated in-place

${planOutput("O32lCDv9tfUi63ms")}`, "console")}</figure>
    <figure><figcaption>Someone else wants the web server too</figcaption>${code(`$ tofugraph plan --out plan.tfplan
tofugraph: the plan conflicts with other changes to this state; nothing was applied:
the plan changes resources that other transactions changed or reserved
  aws_instance.web: reserved by transaction H37iMeiEJARmQn2B`, "console")}</figure>
  </div>
  <p class="more"><a href="/docs/transactions/">How transactions are checked and merged</a></p>
</section>

<section class="band split backend">
  <div>
    <h2>It is the <code>http</code> backend you already have</h2>
    <p>Tofugraph speaks the protocol of the <code>http</code> backend that ships with OpenTofu and Terraform. Change the backend block, run <code>tofu init -migrate-state</code>, and keep working. There is no provider, plugin or fork to install.</p>
    <p>Plain <code>tofu apply</code> keeps working next to <code>tofugraph apply</code>, and takes the state lock as usual.</p>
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
    <p>Connect a GitHub App that you create and own. Pull requests are planned when they change a project, and a comment applies them once your rules are met. There are no directory locks.</p>
  </div>
  <div class="pull-demo">
    <div class="comment" role="img" aria-label="An example pull request comment from Tofugraph with a table of projects, plans and applies">
      <p class="who"><b>tofugraph-acme</b> commented on #12</p>
      <h3>Tofugraph</h3>
      <p>Commit 4e1f798</p>
      <div class="scroll"><table>
        <thead><tr><th>Project</th><th>State</th><th>Plan</th><th>Apply</th></tr></thead>
        <tbody>
          <tr><td>network</td><td>network/default</td><td>+0 ~3 -0</td><td>applied</td></tr>
          <tr><td>app-prod</td><td>app/prod</td><td>no changes</td><td></td></tr>
        </tbody>
      </table></div>
      <p class="fold">network: plan output</p>
      <p class="fold">network: apply output</p>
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
    <div><dt>The approved plan is the applied plan</dt><dd>The saved plan is frozen when it reports, and its SHA-256 is checked before the apply.</dd></div>
  </dl>
  <p class="more"><a href="/docs/pull-requests/">Set up pull requests</a></p>
</section>

<section class="band split queries">
  <div>
    <h2>Ask your state a question</h2>
    <p>Find any resource in every state of a team with one <a href="https://cel.dev">CEL</a> filter. See what depends on a resource before you touch it, and what changed between two revisions.</p>
    <p>Every command prints JSON with <code>--json</code>, and the same HTTP API is open to your own tools. Sensitive values are masked unless an applier asks for them.</p>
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
  <h2>Careful with the one file you cannot lose</h2>
  <dl class="facts">
    <div><dt>Every write is a revision</dt><dd>Old revisions are kept until you set a retention policy: a minimum age, a number of versions and a maximum age.</dd></div>
    <div><dt>Encrypted at rest</dt><dd>States, plans, outputs and attributes are stored with AES-256-GCM under a key made when you deploy.</dd></div>
    <div><dt>Conflicts stop, never overwrite</dt><dd>If someone else changed the same resource since your plan, the commit is refused and lists the addresses.</dd></div>
    <div><dt>A failed apply is kept</dt><dd>Its state may describe real resources, so the transaction stays open until a person commits or discards it.</dd></div>
    <div><dt>Many teams, one deployment</dt><dd>Tenants are separate, with API keys that can be limited to some states, and an audit log of what was changed.</dd></div>
    <div><dt>Roles that build on each other</dt><dd>A viewer reads, a planner also locks and reserves, an applier also writes, and an admin also manages keys and deletes.</dd></div>
  </dl>
</section>

<section class="band runs-on">
  <h2>One Worker, and no database to look after</h2>
  <div class="numbers">
    <p><b>1</b> Cloudflare Worker checks each request and sends it to the right place.</p>
    <p><b>3</b> Durable Object classes, with SQLite inside, hold states, tenants and the server's own records.</p>
    <p><b>0</b> other Cloudflare products, servers or containers to run.</p>
  </div>
  <p>The Workers Free plan allows 100,000 requests a day and 5 GB of Durable Object storage. A typical apply makes a handful of requests. <a href="/docs/architecture/">Read the architecture</a>.</p>
</section>

<section class="band start" id="start">
  <div class="intro">
    <h2>Running in four steps</h2>
    <p>You need Node.js 22.19 or later and a Cloudflare account.</p>
  </div>
  <ol class="how">
    <li><div><h3>Deploy the server</h3><p>Use a Cloudflare API token with the Workers Scripts: Edit permission. The command prints a root key and an encryption key, each only once. Keep both in a secret manager.</p></div>
      ${copyBlock("start-1", `export CLOUDFLARE_API_TOKEN=...\nnpx @tofugraph/cli deploy`, "sh", "Copy step 1")}</li>
    <li><div><h3>Create a tenant and a key</h3><p>Install the command, then use the root key for this step only.</p></div>
      ${copyBlock("start-2", `npm install -g @tofugraph/cli\nexport TOFUGRAPH_URL=https://tofugraph.<your-subdomain>.workers.dev\nexport TOFUGRAPH_API_KEY=...   # the root key\ntofugraph tenants create acme\ntofugraph keys create --tenant acme --name ci --role applier`, "sh", "Copy step 2")}</li>
    <li><div><h3>Point your configuration at it</h3><p>Add the <a href="/docs/#quick-start">backend block</a>, then move the state you have.</p></div>
      ${copyBlock("start-3", `export TF_HTTP_PASSWORD=...    # the tenant key\ntofu init -migrate-state`, "sh", "Copy step 3")}</li>
    <li><div><h3>Plan and apply side by side</h3><p>Runs that change different resources no longer wait for each other.</p></div>
      ${copyBlock("start-4", `export TOFUGRAPH_API_KEY=...   # the tenant key\ntofugraph plan --out plan.tfplan\ntofugraph apply plan.tfplan`, "sh", "Copy step 4")}</li>
  </ol>
</section>

<section class="band know">
  <h2>Good to know before you switch</h2>
  <ul>
    <li><b>It is young.</b> Tofugraph is at version {{version}}. Start with a small state, and keep a copy of any state you move.</li>
    <li><b>Pull request runs are the newest part.</b> They have had the least use so far, so try them on one repository first.</li>
    <li><b>Plans run code.</b> A plan has the same cloud credentials as an apply, so give the workflow only what you would trust to anyone who can open a pull request from a branch. <a href="/docs/pull-requests/#what-a-plan-can-reach">What a plan can reach</a></li>
    <li><b>Workspaces have their own address.</b> The <code>http</code> backend does not support <code>tofu workspace</code>, so each workspace gets its own URL.</li>
    <li><b>States up to 8 MiB.</b> That is the default limit, and you can raise it with care.</li>
  </ul>
</section>

<section class="band close">
  <h2>MIT licensed, with nothing held back</h2>
  <p>Every feature on this page is in the open-source package. There is no paid edition, seat limit or account to create with us.</p>
  <p class="actions"><a class="button" href="/docs/">Read the docs</a><a href="${REPO}/issues">Report a problem</a></p>
</section>
`;
