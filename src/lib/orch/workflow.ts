// The GitHub Actions workflow that runs Tofugraph's plan and apply jobs.

/** Actions the workflow uses, pinned by commit. */
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const SETUP_TOFU = "opentofu/setup-opentofu@a1320f892987e89d278cc92dc5adc984fb93aca4 # v2.0.2";

export function workflowFile(publicUrl: string, version: string): string {
  return `# Runs Tofugraph plans and applies for pull requests. Tofugraph starts
# this workflow; it does nothing when started by hand.
name: tofugraph
run-name: tofugraph \${{ inputs.run }}

on:
  workflow_dispatch:
    inputs:
      run:
        description: Tofugraph run (tenant/id)
        required: true
      sha:
        description: Commit to run on
        required: true

permissions:
  contents: read
  id-token: write # lets the job prove to Tofugraph which repository it runs for

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    steps:
      - uses: ${CHECKOUT}
        with:
          ref: \${{ inputs.sha }}
          persist-credentials: false
      - uses: ${SETUP_NODE}
        with:
          node-version: 24
      - uses: ${SETUP_TOFU}
        with:
          tofu_wrapper: false
      # Add steps here that log in to your cloud, for example with OIDC.
      - run: npx --yes tofugraph@${version} runner
        env:
          TOFUGRAPH_URL: ${publicUrl}
          TOFUGRAPH_RUN: \${{ inputs.run }}
`;
}
