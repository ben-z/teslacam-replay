# Kubernetes deployment

TeslaCam Replay owns its AKS namespace, manifests, images, and deployment
workflow. The production pod contains the app and a loopback-only
`gdrive-serve-lite` sidecar pinned to commit
`9ccfe0cbb911d35be498cd1fd318cc4f233061d4`.

The sidecar build adds two small Go adapters from `deploy/gateway`.
Go syntax rewrites wrap the CLI's handler for numeric transport timing
and set the field selection for name-sorted listings. The latter skips
Drive web links and Workspace export links. Replay streams camera files
and previews through the gateway's own local URLs. Unsorted listings,
path lookups and direct file metadata keep the upstream field selection.

The image build checks both integration points and runs the CLI, Drive
and server tests. When updating the pin, verify that the handler still
passes request context to the HTTP client and that the listing contains
the full file revision, shortcut and thumbnail details. Both adapters
use the Go standard library. See [performance notes](../docs/performance.md)
for the meaning of each timing field.

Both images are tagged with the Replay commit so the gateway adapter and
its consumer can be traced to the same revision. The sidecar label
`io.teslacam-replay.gdrive-revision` records the upstream commit. The
deployment and rollback continue to use immutable image digests.

The app is served over Tailscale at `https://teslacam-replay.benzhang.dev`
with trusted HTTPS. Tailscale grants control access to the frontend and footage
APIs; anyone permitted to reach the private gateway can use the app without a
password.
Trusted AKS workloads can also reach the app's ClusterIP service.
The deployment sets `APP_ORIGIN` to the app's HTTPS origin. Browser requests
from other origins cannot read footage or invoke API actions.

## One-time bootstrap

Run `deploy/bootstrap/bootstrap.sh` as an Azure and GitHub repository
administrator, with `TAILSCALE_API_TOKEN` set to a bootstrap access token
with the `federated_keys` scope and `TAILSCALE_CI_TAG` set to
`tag:unicorns-private-ci`. It creates the Azure deployment/workload
identities, dedicated Key Vault, namespace RBAC, exact GitHub production
Tailscale identity, and GitHub `production` environment variables.

Run one bootstrap at a time for this repository; concurrent registration is
unsupported. The helper checks for duplicate federated identities before
publishing identity variables.

Shared infrastructure must authorize the CI tag to reach
`svc:unicorns-private` on TCP 443. The workflow joins Tailscale using GitHub OIDC;
it does not require a stored Tailscale auth key or tailnet DNS.

Populate the required Key Vault secret before deploying:

```sh
az keyvault secret set --vault-name VAULT_NAME \
  --name teslacam-rclone-config \
  --file /path/to/rclone.conf
```

## Routing

The app declares its hostname and backend on an Ingress with class `tailnet`.
Shared infrastructure manages a DNS-only Cloudflare wildcard A record for
`*.benzhang.dev` pointing to the private gateway's Tailscale address. The shared
gateway manages automatic HTTPS. Apps need no individual DNS registration.

For a migration canary, apply `teslacam-replay-private` and verify the existing
hostname with `curl --resolve`. Once its status advertises the private address
and playback passes, remove the hostname's old explicit DNS records so the
wildcard applies. Remove the old public Ingress after private DNS and access
pass. Existing explicit records for other apps continue to take precedence
over the wildcard.

## Release

Merging to `main` runs checks, builds both images, pins their registry digests,
and deploys through GitHub OIDC. Verification waits for rollout, checks that
DNS resolves only to the advertised Tailscale IP, verifies trusted HTTPS and
the exact source SHA through that IP, and confirms the frontend and API are
accessible without a password. It also checks the same-origin resource policy
and rejects API access from another browser origin. For new builds, the workflow
sets `VERIFY_ARCHIVE=true` to read the three date catalogs over private HTTPS.
It validates their structure and reverse chronological order and logs elapsed
time for each source. The runner receives only the catalogs. Rollbacks skip
catalog verification for compatibility with older images.

When a replacement pod inherits capture times, the catalog check also asks
it to prepare the newest Saved and Sentry days in the background. The app
tries once per source, with at most three folders per day and one listing
page of up to 128 entries per folder. Each eligible folder can read one
`event.json`. This step never reads thumbnails or camera bytes. A missing
clock, full page, continuation token or failed request skips the preview.
It leaves readiness and normal browsing independent of the warmup.

A rolling update keeps the serving pod available while a second pod
starts, checks the Drive root and passes readiness. Allow enough capacity
for that temporary second pod. The old app stops accepting new work five
seconds after endpoint removal and has another ten seconds to drain
requests. Kubernetes starts Drive as a native sidecar before the app
and stops it after the app exits. This keeps Drive available during
drain without a separate delay. The app still waits for the proxy's
loopback health check to pass.

Use a cluster with native sidecars (stable in Kubernetes 1.33) and the
lifecycle Sleep action (enabled by default in Kubernetes 1.30 and newer).
A server-side dry run checks that the API accepts the rendered manifest
and retains the sidecar restart policy and both image digests. The job
checks the live deployment again after rollout.

The new pod also makes one read from the existing ClusterIP Service
before readiness. `CLOCK_HANDOFF_ORIGIN=http://teslacam-replay` enables
an in-memory cache of at most 65,536 capture times. The old pod can
return a private, binary snapshot of those records (up to 3.25 MiB).
Requests without the new limit receive only the 16,384 most recently
used records to stay compatible with the previous version. Startup waits at
most 1.5 seconds for this optional read, in parallel with checking Drive.
The first deployment and a replacement without a healthy peer start
with an empty cache. No shared volume, Kubernetes API access or new
service port is required.

Only the configured service is trusted as a peer. There is no upload
route or forwarding of credentials. A fresh Drive listing supplies each
file revision needed to locate and authenticate a record. File names,
Drive IDs, plaintext times, video, GPS data and secrets are excluded
from the snapshot. The key derives from the private source revision.
Anyone who already knows that revision could derive the same key, so
keep this endpoint behind the app's usual access controls. Remove
`CLOCK_HANDOFF_ORIGIN` to restore the normal disk cache.

Before applying the manifest, the workflow checks whether an existing
private Ingress has the configured host and a valid Tailscale address.
If so, the runner waits for an HTTP 200 from the version endpoint and
records the desired, ready, available and updated replica counts before
and after this check. It reports the first non-200 status, timeouts and
other errors separately. After 60 samples or 30 transport failures, a
warning allows the update to proceed in case it can restore service.

During rollout, the workflow samples the version endpoint over separate
TLS connections to the validated private IP. A warning distinguishes
failed transfers from non-200 responses. The samples have no retries.
Rollout errors and the final verification gates still fail the deployment.
One runner's connectivity alone cannot establish continuous availability
or an outage for other viewers.

To check the route independently, dispatch **Build and Deploy** on
`main` with only `verify_only` selected. This uses the existing deployment
role without building images or applying anything. The job compares
replica readiness before and after 30 private HTTPS samples and fails if
any sample cannot read the version endpoint. It also reports aggregate
counts of relevant Kubernetes pod events still retained in the namespace.
Those counts can include previous pods. A probe group can include several
failed attempts. The second line classifies groups by probe, failure mode
and last observation. It compares that observation with the latest retained
start of the same container in the same pod. Missing matches are unpaired.
The newest failure age is in seconds, or `-1` when no timestamp is available.
A separate count identifies groups last seen within 30 seconds after a
matching Kubernetes shutdown event. Active pod and container restart
counts exclude pods marked for deletion. The job reports whether the
control plane supports stable native sidecars (Kubernetes 1.33 or later).
These counts cannot establish a service outage or its cause on their own.

For rollback, dispatch the current `main` workflow with the previously deployed
immutable images and application SHA. This uses the current routing and
deployment configuration without rebuilding the images.

Rollback app images must support the hosted same-origin API policy. The
workflow checks this capability on both architectures before deployment.

```sh
gh workflow run docker.yml --ref main \
  -f rollback_app_image=ghcr.io/ben-z/teslacam-replay@sha256:APP_DIGEST \
  -f rollback_gdrive_image=ghcr.io/ben-z/teslacam-replay-gdrive-serve-lite@sha256:GDRIVE_DIGEST \
  -f rollback_source_sha=FULL_APPLICATION_SHA
```
