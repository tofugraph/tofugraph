// The GitHub Actions workflow that runs Tofugraph's plan and apply jobs.

/** Actions the workflow uses, pinned by commit. */
const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const SETUP_NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const SETUP_TOFU = "opentofu/setup-opentofu@a1320f892987e89d278cc92dc5adc984fb93aca4 # v2.0.2";
const UPLOAD_ARTIFACT = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2";

/**
 * The workflow file for a deployment at publicUrl. The job downloads the
 * runner from the server and runs it only if its SHA-256 is runnerSha256,
 * the runner of this server version, so the file must be updated after the
 * server is upgraded.
 */
export function workflowFile(publicUrl: string, version: string, runnerSha256: string): string {
  // Checked after the download and again right before node runs it, since
  // the steps in between can write to $RUNNER_TEMP.
  const check = `echo "${runnerSha256}  $RUNNER_TEMP/tofugraph-runner.mjs" | sha256sum --check --strict -`;
  return `# Runs Tofugraph plans and applies for pull requests. Tofugraph starts
# this workflow; it does nothing when started by hand. It runs the runner of
# Tofugraph ${version}: after upgrading the server, replace this file with
# the output of tofugraph github workflow, keeping the steps you added.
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
      - name: Download the Tofugraph runner
        timeout-minutes: 5
        shell: bash
        run: |
          curl -fsS --connect-timeout 20 --max-time 60 --retry 3 --retry-max-time 180 -o "$RUNNER_TEMP/tofugraph-runner.mjs" "${publicUrl}/api/v1/runner.js"
          ${check}
      # Add steps here that log in to your cloud, for example with OIDC.
      # Ends before the job does, so that the step after it still has time to keep what the runner left.
      - name: Run the Tofugraph runner
        timeout-minutes: 345
        shell: bash
        run: |
          ${check}
          node "$RUNNER_TEMP/tofugraph-runner.mjs"
        env:
          TOFUGRAPH_URL: ${publicUrl}
          TOFUGRAPH_RUN: \${{ inputs.run }}
          TOFUGRAPH_RECOVERY_DIR: \${{ runner.temp }}/tofugraph-recovery
      # When the server took no copy of the state an apply wrote, the runner leaves one here, encrypted with a key
      # that only the server holds, before it tries to send it; tofugraph tx recover decrypts it.
      - name: Keep the state the server did not take
        if: failure() || cancelled()
        uses: ${UPLOAD_ARTIFACT}
        with:
          name: tofugraph-recovery
          path: \${{ runner.temp }}/tofugraph-recovery
          if-no-files-found: ignore
`;
}
