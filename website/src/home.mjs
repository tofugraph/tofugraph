// The home page: one idea to a section, and a picture for each idea.
import { clash, confirmed, lockedTray, revisions, sharedTray, steps } from "./art.mjs";
import { code, copyBlock, esc } from "./code.mjs";

export const REPO = "https://github.com/tofugraph/tofugraph";

const step = (name, title, text) => `<li>${steps[name]()}<h3>${title}</h3><p>${text}</p></li>`;
const pull = (n, title, state) => `<li class="pr-${n === 12 ? "a" : "b"}"><b>#${n}</b><span>${title}</span>${state}</li>`;
const ROLES = [["Viewer", 1], ["Planner", 2], ["Applier", 3], ["Admin", 4]];
const RIGHTS = ["read", "reserve", "write", "manage"];

/** `users` is the list in README.md under "Who uses Tofugraph". */
export const home = (users) => `
<section class="hero band">
  <div class="pitch">
    <h1>Lock the resource, not the whole state</h1>
    <p class="lede">Tofugraph is a free, open-source state server for OpenTofu and Terraform. Pull requests that change different resources plan and apply at the same time.</p>
    <p class="actions"><a class="button" href="#start">Deploy it in four steps</a><a class="button quiet" href="${REPO}">View on GitHub</a></p>
  </div>
  <div class="compare">
    <figure class="before">
      <figcaption>With one state lock</figcaption>
      ${lockedTray()}
      <ul class="prs">${pull(12, "Resize the web tier", `<em class="go">applying</em>`)}${pull(15, "Upgrade the database", `<em class="stop">waiting for #12</em>`)}</ul>
    </figure>
    <figure class="after">
      <figcaption>With Tofugraph</figcaption>
      ${sharedTray()}
      <ul class="prs">${pull(12, "Resize the web tier", `<em class="go">applying</em>`)}${pull(15, "Upgrade the database", `<em class="go">applying</em>`)}</ul>
    </figure>
  </div>
</section>

<section class="band how" id="how">
  <h2>Each run takes only what it changes</h2>
  <ol class="steps">
    ${step("plan", "Plan", "Run <code>tofugraph plan</code>. It calls your own <code>tofu</code> or <code>terraform</code>, and nobody waits for it.")}
    ${step("reserve", "Reserve", "The resources in the plan are held for your run. Everything else stays free.")}
    ${step("apply", "Apply", "Tofugraph checks that the plan still fits the state, then <code>tofugraph apply</code> applies it.")}
    ${step("commit", "Commit", "Only the changed resources are merged into the latest state.")}
  </ol>
  <p class="more"><a href="/docs/transactions/">How transactions work</a></p>
</section>

<section class="band gets" id="features">
  <h2>What your team gets</h2>
  <div class="cards">
    <article class="wide">
      <div class="art talk">
        <p class="says"><i>you</i><span>tofugraph apply</span></p>
        <div class="reply"><i>bot</i><div class="table">
          <p class="row head"><span>Project</span><span>Plan</span><span>Apply</span></p>
          <p class="row"><span>network</span><span>+0 ~3 -0</span><span><em class="done">applied</em></span></p>
          <p class="row"><span>app-prod</span><span>no changes</span><span></span></p>
        </div></div>
      </div>
      <h3>Plan and apply from the pull request</h3>
      <p>The plan arrives as a comment. Reply to apply exactly that plan once your rules pass. <a href="/docs/pull-requests/">Set up pull requests</a></p>
    </article>
    <article>
      <div class="art">${confirmed()}</div>
      <h3>Confirm an apply with Touch ID</h3>
      <p>Let pull requests apply only after a person's passkey, such as Touch ID or a security key, confirms the exact plan. <a href="/docs/pull-requests/#passkey-confirmations">Set up passkeys</a></p>
    </article>
    <article>
      <div class="art">${clash()}</div>
      <h3>A clash is caught at plan time</h3>
      <p>If #15 needs a resource that #12 holds, its plan is refused, and the comment names #12.</p>
    </article>
    <article>
      <div class="art reach" role="img" aria-label="aws_vpc.main leads to aws_subnet.private, which leads to aws_instance.web">
        <span class="node on">aws_vpc.main</span><span class="node">aws_subnet.private</span><span class="node">aws_instance.web</span>
      </div>
      <h3>Follow the dependencies</h3>
      <p>Changing the VPC? Get the subnets and servers that hang off it, and how far away each one is.</p>
    </article>
    <article>
      <div class="art">${revisions()}</div>
      <h3>Every write is a revision</h3>
      <p>Compare any two and see what changed. They are encrypted at rest and kept until your retention policy says otherwise.</p>
    </article>
    <article class="half">
      <div class="art find">
        <p class="query"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.500" cy="8.500" r="5.500"/><path d="m13 13 4.500 4.500"/></svg><code>type == "aws_instance"</code></p>
        <div class="table">
          <p class="row"><span>app/prod</span><span>aws_instance.api</span></p>
          <p class="row"><span>network/prod</span><span>aws_instance.web</span></p>
        </div>
      </div>
      <h3>Search every state at once</h3>
      <p>Find any resource across your team's states with one filter, from the command line or the <a href="/docs/api/#searching-resources">HTTP API</a>.</p>
    </article>
    <article class="half">
      <div class="art roles"><table>
        <thead><tr><th>Role</th>${RIGHTS.map((t) => `<th>${t}</th>`).join("")}</tr></thead>
        <tbody>${ROLES.map(([name, n]) => `<tr><th>${name}</th>${RIGHTS.map((_, i) => `<td>${i < n ? `<span class="yes">yes</span>` : `<span class="no">no</span>`}</td>`).join("")}</tr>`).join("")}</tbody>
      </table></div>
      <h3>A key for each job</h3>
      <p>Four roles, keys that can be limited to some states, separate tenants and an audit log.</p>
    </article>
  </div>
</section>

<section class="band where">
  <h2>It runs in your accounts, not ours</h2>
  <div class="flow">
    <div class="from">
      <div class="stop-box"><h3>Your pull request</h3><p>on GitHub</p></div>
      <div class="stop-box"><h3>Your terminal</h3><p>with the Tofugraph CLI</p></div>
    </div>
    <div class="stop-box main">{{mark}}<h3>Tofugraph</h3><p>One Worker in your Cloudflare account. It keeps the states and the reservations. There is no database to run.</p></div>
    <div class="stop-box"><h3>Your runner</h3><p>GitHub Actions or your own machine. It runs <code>tofu</code> for pull requests, and your cloud credentials stay there.</p></div>
  </div>
  <div class="swap">
    <div>
      <h3>Change one block, keep your tools</h3>
      <p>OpenTofu and Terraform already speak to Tofugraph through their built-in HTTP backend. There is no provider or plugin to add, and plain <code>tofu apply</code> still works with the usual lock.</p>
      <p><a href="/docs/http-backend/">Backend settings and limits</a></p>
    </div>
    ${code(`terraform {
  backend "http" {
    address        = "https://tofugraph.acme.workers.dev/acme/network"
    lock_address   = "https://tofugraph.acme.workers.dev/acme/network/lock"
    unlock_address = "https://tofugraph.acme.workers.dev/acme/network/lock"
    username       = "tofugraph"
  }
}`, "hcl")}
  </div>
</section>

<section class="band start" id="start">
  <h2>Deploy it in four steps</h2>
  <p class="sub">You need Node.js 22.19 or later and a Cloudflare account.</p>
  <ol class="todo">
    <li><div><h3>Deploy the server</h3><p>Set <code>CLOUDFLARE_API_TOKEN</code> to a token with the Workers Scripts: Edit permission. Save the two keys it prints, because each is shown only once.</p></div>
      ${copyBlock("start-1", `npx @tofugraph/cli deploy`, "sh", "Copy step 1")}</li>
    <li><div><h3>Create a tenant and a key</h3><p>Set <code>TOFUGRAPH_URL</code> to the address you got and <code>TOFUGRAPH_API_KEY</code> to the root key.</p></div>
      ${copyBlock("start-2", `npm install -g @tofugraph/cli\ntofugraph tenants create acme\ntofugraph keys create --tenant acme --name ci \\\n    --role applier`, "sh", "Copy step 2")}</li>
    <li><div><h3>Move your state</h3><p>Add the <a href="/docs/#quick-start">backend block</a> and set <code>TF_HTTP_PASSWORD</code> to the new key.</p></div>
      ${copyBlock("start-3", `tofu init -migrate-state`, "sh", "Copy step 3")}</li>
    <li><div><h3>Plan and apply</h3><p>Set <code>TOFUGRAPH_API_KEY</code> to the new key too.</p></div>
      ${copyBlock("start-4", `tofugraph plan --out plan.tfplan\ntofugraph apply plan.tfplan`, "sh", "Copy step 4")}</li>
  </ol>
</section>

<section class="band know">
  <h2>Good to know first</h2>
  <dl>
    <div><dt>Is it ready for production?</dt><dd>Not for your most important states yet. It is an early release, v{{version}}. Start with a small, non-production state, keep a backup, and try pull request runs on one repository first.</dd></div>
    <div><dt>What does it cost?</dt><dd>Tofugraph is free: MIT licensed, with no paid edition and no seat limit. It is built to fit Cloudflare's free Workers plan. Use beyond the free plans of Cloudflare and GitHub is billed by them.</dd></div>
    <div><dt>What if an apply fails half way?</dt><dd>What did change is still committed. If that is not possible, the run stays open with its state until a person decides.</dd></div>
    <div><dt>Can a pull request do harm?</dt><dd>Planning runs code from the branch with your cloud credentials, so limit what they can do. <a href="/docs/pull-requests/#what-a-plan-can-reach">What a plan can reach</a></dd></div>
    <div><dt>How large can a state be?</dt><dd>8 MiB by default. You can raise the limit, within the memory a Worker has.</dd></div>
    <div><dt>Do workspaces work?</dt><dd>Each workspace gets its own address. The <code>tofu workspace</code> command does not work with the HTTP backend.</dd></div>
  </dl>
</section>

<section class="band" id="users">
  <h2>Who uses Tofugraph</h2>
  <ul class="users">${users.map((u) => `<li><h3><a href="${esc(u.url)}">${esc(u.name)}</a></h3><p>${esc(u.about)}</p></li>`).join("")}</ul>
  <p class="more"><a href="${REPO}#who-uses-tofugraph">Add yourself to the list</a></p>
</section>

<section class="band close">
  <h2>Stop queueing for the state lock</h2>
  <p class="actions"><a class="button" href="#start">Deploy it in four steps</a><a class="button quiet" href="/docs/">Read the docs</a></p>
</section>
`;
