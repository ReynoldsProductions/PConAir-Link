# Plan: running SRT_Recorder as AWS services (and what an enterprise would still need)

Status: **proposal, nothing built.** Written 2026-12-08. Companion docs: [DMZ_RELAY_PLAN.md](DMZ_RELAY_PLAN.md) (public SRT
ingest), [SECURITY.md](SECURITY.md) (current controls), [RESTREAM_PLAN.md](RESTREAM_PLAN.md) (encoding pipelines).
Prices and instance specs below are approximate and must be re-checked before committing to a budget.

## 1. What the code tells us (these constraints drive every choice)

| Fact in the repo | Consequence for cloud |
|---|---|
| The stack is one docker-compose host: OME, `c2c-console`, `c2c-proxy`, `c2c-relay`, `c2c-egress`, `c2c-switcher` | The natural unit of deployment is **one VM per "cell"** (a studio/show/tenant), not a fleet of stateless pods |
| **OvenMediaEngine is a single stateful origin.** Restarting it ends recordings and drops camera streams | No rolling deploys, no horizontal scaling of OME. HA means warm standby, not load balancing |
| Ingest is **one UDP port per camera** (8897-8912), encrypted SRT, passphrase per camera | ALB/API Gateway can't carry it. Needs an Elastic IP or an NLB with one UDP listener per port |
| State is **JSON files on a volume**: `inputs.json`, `state.json`, `pipelines.json`, `users.json`, `audit.jsonl` | Needs a durable, snapshotted volume; not shareable between two active instances |
| `c2c-switcher` uses **NVENC** (P6000 measured at ~540 fps 1080p H.264); there is an x264 software path | GPU instances (g4dn/g5/g6) for the encode role; CPU-only is fine for record-only cells |
| Recordings are `.ts` passed through untouched, written **as root**, never deleted by the app | Big sequential writes; archival and retention are an infrastructure job |
| Network isolation is done with Docker networks (`default` internal, `edge`, `egress-out`) | In AWS this becomes subnets + security groups + NAT. The compose design maps over cleanly |
| A **DMZ relay** deployment already exists (`deploy/dmz`, console sync over HTTPS with a read-only token and IP pin) | This is exactly the AWS public-subnet / private-subnet split. Reuse it as is |
| Auth is **HTTP Basic + local `users.json`**, one shared Bearer key for Companion | The main gap for SSO and enterprise (section 5) |

## 2. Compute: EC2, Nomad, ECS or EKS?

**Recommendation: plain EC2 running the existing docker-compose, one instance per cell, self-healing through an Auto Scaling
group of size 1. No Nomad, no Kubernetes for v1.**

| Option | Verdict |
|---|---|
| **EC2 + compose (recommended)** | Matches how it is tested today (compose files, CI, the lab). GPU, host UDP port ranges and local disk are trivial. An enterprise customer can run the same thing on a VM in GCP/Azure/on-prem. Cost: we own patching, which a hardened AMI pipeline handles |
| **Nomad** | Worth it only if *we* operate a fleet of many cells with mixed GPU hosts and want bin-packing. It adds a control plane to run and monitor, and an enterprise buying "run it in our cloud" will not want to run Nomad. Revisit if we host 20+ cells ourselves |
| **ECS (EC2 launch type)** | Awkward: wide UDP port ranges, GPU placement, bind-mounted state, and a stateful singleton. We would gain AWS-native task health and lose compose parity |
| **EKS / GKE (Helm)** | The thing enterprises *ask* for, and the worst technical fit: UDP port-per-camera needs hostNetwork or one LoadBalancer Service per camera, OME is a stateful singleton, recordings need ReadWriteOnce volumes pinned to a node. Defer until a signed customer requires it, and then ship it as a second packaging of the same images |

### Topology (one cell)

```
                   cameras / encoders (venue, internet)
                          │ SRT/UDP 8897-8912 (AES, per-camera passphrase)
                          ▼
   ┌────────────────── VPC (private, customer or ours) ──────────────────────────────┐
   │  public subnet                          private subnet (no public IPs)          │
   │  ┌─────────────────────┐   SRT backhaul ┌──────────────────────────────────┐   │
   │  │ EC2 "relay"  t3/c6i │ ─ udp/9999 ──▶ │ EC2 "core" g4dn/g5 (or c7i)      │   │
   │  │ c2c-relay only      │ ◀─ sync HTTPS ─│ OME · console · egress · switcher│   │
   │  │ Elastic IP, SG:     │    tcp/8443    │ EBS gp3 (KMS): /recordings,/data │   │
   │  │ udp 8897-8902 only  │                └───────────┬──────────────┬───────┘   │
   │  └─────────────────────┘                            │              │           │
   │                              internal ALB (HTTPS, OIDC/WAF)   NAT GW (fixed EIP)│
   └──────────────────────────────────────────────────────┼──────────────┼───────────┘
              engineers (Okta SSO) ◀──────────────────────┘              ▼
              Companion (venue) ──▶ ALB + WAF/IP allowlist        YouTube / Facebook / RTMP
                                                                   S3 (SSE-KMS) ◀── archive of closed takes
```

- **Two instances, matching the DMZ plan.** The relay is the only thing with a public IP and an open UDP range. It holds no
  recordings and no console. The core instance has no public IP. This reuses `deploy/dmz` unchanged.
- **Ingest address:** Elastic IP on the relay instance for v1. When we want multi-AZ replacement without cameras noticing,
  move to an **NLB with one UDP listener per camera port** (16 ports is within NLB limits). NLB health checks must use TCP/HTTP
  against the relay status port (8090), not UDP. Add AWS Shield Standard (free) now, Shield Advanced only if a customer pays for it.
- **Console to relay sync:** `SYNC_URL` must be `https`. Terminate it on the proxy (8443) with a cert from ACM Private CA or
  the customer's CA, and pin `C2C_SYNC_ALLOWED_IPS` to the relay's private IP.
- **Egress:** replaces the `egress-out` Docker network. Private subnet default route to a NAT gateway with a **fixed Elastic IP**
  so a customer can allowlist it. For stricter customers add AWS Network Firewall with a domain allowlist
  (`a.rtmp.youtube.com`, `*.facebook.com`, ...). The console and OME never need a route out.
- **Instance sizing** (verify; AWS GPU quotas need a service-limit request, which can take days, so file it early):
  - Encode cell: `g4dn.xlarge/2xlarge` (T4, NVENC) or `g5` (A10G). The `switcher/capacity.json` limits were measured on a P6000 and
    **do not transfer**: add a T4 and A10G class by running the 0-ENC benchmark on each, otherwise the capability probe falls back
    to the conservative `defaultGpu`.
  - Record-only / relay-only cell: CPU instance (`c7i.large` class). Stream copy is cheap; disk and network matter more.
  - Rough cost shape: a g4dn.xlarge is roughly 0.5 USD/hour on demand, so an always-on core is a few hundred USD a month before storage.
    Show-day cells that are started and stopped by schedule or API are much cheaper, which suits the event workload.
- **Self-healing:** ASG min=max=1 across subnets in 2 AZs, launching from a baked AMI; user-data re-attaches the EBS data
  volume and Elastic IP. This gives replacement within minutes, **not** continuity: an instance loss ends the take, the camera
  reconnects, and a new segment starts (the app already handles "stream re-published mid-take" as `_s1.ts`).
- **Access:** no SSH. SSM Session Manager only, IMDSv2 required, instance role with least privilege.

## 3. Storage: secure and encrypted

**Hot path: EBS gp3, encrypted with a customer-managed KMS key. Archive: S3 with SSE-KMS.** Do not record directly to S3 or EFS.

| Volume | Contents | Notes |
|---|---|---|
| `/recordings` (EBS gp3, KMS CMK) | OME output, `.ts` + sidecar `.xml` | Size for the shoot: GB/hour per camera is about `bitrate_Mbps x 0.45` (a 100 Mbps 4K stream is about 45 GB/h). gp3 baseline throughput (125 MB/s, raisable to 1000) is ample for 16 streams stream-copied. Daily DLM snapshots optional, since the archive is the real backup |
| `/data` (small EBS, KMS) | `inputs.json`, `state.json`, `pipelines.json`, `users.json`, `audit/` | Small and critical. Hourly snapshots through Data Lifecycle Manager. This is the cell's configuration |
| `/state` (switcher) | Failover state | Rebuildable; can live on `/data` |
| Archive bucket (S3, SSE-KMS, versioning, **Object Lock** in compliance mode if a customer needs WORM) | Closed takes | Matches the app's "nothing deletes recordings" rule. Bucket policy denies `s3:DeleteObject*` to the instance role. Lifecycle to Intelligent-Tiering / Glacier Instant Retrieval. Bucket and KMS key owned by the customer in the enterprise model |

- **Account-level default EBS encryption on**, and an SCP/Config rule that fails any unencrypted volume or snapshot.
- **Archive job (new component):** a small sidecar that uploads a take once it is closed (sidecar `.xml` written, no growth for N seconds),
  verifies size/checksum, then marks it archived. It must run as root or with the same uid as OME, since OME writes as root.
  It never deletes local files. Local disk reclaim is a separate, explicit, admin-triggered or policy-driven step.
- **When EFS/FSx instead:** only if editors must mount the footage live over the network (NLE access). Then put FSx for Lustre or
  EFS in front of the S3 archive for the editing workflow. Do not make it the recording target, because a network-filesystem stall during a take is the failure we most want to avoid.
- **Secrets:** move everything in `.env` (`OME_API_TOKEN`, `OME_SRT_PASSPHRASE`, `C2C_SYNC_TOKEN`, `C2C_API_KEY`, `C2C_SECRETS_KEY`,
  bootstrap password) to **AWS Secrets Manager** (or SSM Parameter Store SecureString). The instance role reads them at boot and writes
  a tmpfs `.env`, so no secret sits in AMIs, user-data or the data volume. This also fixes SECURITY.md's advice to keep
  `C2C_SECRETS_KEY` apart from the data backup. Turn on `C2C_SECRETS_KEY` everywhere.
  **Gap to close:** `inputs.json` (camera SRT passphrases) is still plaintext on disk; extend the existing AES-GCM secrets box to it
  (the relay is a separate image, so it needs the key too).
- **In transit:** ALB TLS 1.2+ with ACM certs; cameras use AES-128/256 SRT; the relay-to-OME backhaul has its own passphrase. The
  console to OME API (8081) and proxy to console hops are plain HTTP inside the private subnet. Acceptable for v1, but enterprises
  will want it addressed (section 6).

## 4. Management UI with Okta SSO

Today the browser uses HTTP Basic against `users.json` (roles `operator`/`admin`), with a `X-C2C-Request` header as CSRF defense and no session
cookie. That is fine on a LAN and wrong for SSO. Two ways to get Okta:

| | A. ALB authenticates (OIDC) | B. Console speaks OIDC itself |
|---|---|---|
| How | ALB listener rule with `authenticate-oidc` to Okta; forwards signed `x-amzn-oidc-data` JWT to the console | Console runs authorization-code + PKCE against Okta, issues its own session cookie |
| Effort | Small. Console verifies the ALB JWT (signature against the regional ALB public key) and maps claims to a user | Medium. New `oidc.js`, session store, login/logout/callback routes, UI login page |
| Portability | AWS-only. GCP's equivalent is IAP | Works on any cloud, behind any proxy, and for on-prem. **This is what an enterprise product needs** |
| Verdict | Good stepping stone for a pilot | **Target design** |

**Recommendation: build B, and allow A's header as an optional trusted-proxy mode later.** Details:

- **Okta app:** OIDC web app, scopes `openid profile email groups`. Map Okta groups to roles in config
  (`C2C_OIDC_ADMIN_GROUPS=srt-admins`, `C2C_OIDC_OPERATOR_GROUPS=srt-operators`). Users in neither group get 403. Roles are
  re-evaluated at each login, so removing someone in Okta takes effect when their session ends.
- **Sessions:** `HttpOnly; Secure; SameSite=Strict` cookie, server-side session store (in memory is acceptable with a single instance and
  must survive restart, so persist it on `/data`), idle timeout (e.g. 30 min) and absolute timeout (e.g. 12 h), logout and Okta SLO.
  Keep the `X-C2C-Request` check. This also fixes `<video>`/HLS preview and thumbnail requests, which are awkward with Basic.
- **Audit:** `actor` becomes the Okta email/subject. Add the IdP subject id and session id to the audit record.
- **Break-glass:** keep one local admin (`users.json`) that can only log in from a configured network or with a separate secret held
  in Secrets Manager, so an Okta outage never locks us out of a live show. Alert on every use.
- **Machines:** Companion keeps the Bearer API key for now, but see section 6 (per-key scopes, rotation, IP pinning). Do not put the
  machine API behind the OIDC redirect flow.
- **Reachability:** an *internal* ALB (ACM cert, WAF) reachable over the corporate network or VPN is the safest model for an enterprise
  customer. For our own hosted pilot, public ALB + WAF + Okta + (optionally) an IP allowlist for the engineers' venue ranges.
  Companion at a venue needs a path in: Site-to-Site VPN, or the public ALB restricted to the venue's egress IP and the API key.
- **Better delivery of the UI itself:** the SPA in `console/public` is static, so it could be served from S3 + CloudFront with only
  `/api` going to the console. Not worth it for v1. The ALB serves it from the console, and caching is already `no-store`.

## 5. Observability, deploy pipeline and operations

- **IaC:** Terraform module `srt-recorder-cell` (VPC or bring-your-own VPC, SGs, relay + core ASGs, EBS, KMS, S3, ALB, WAF, secrets, IAM,
  alarms). One `terraform apply` per customer or show. CloudFormation/CDK output is a later packaging of the same design.
- **Images and AMI:** build with Packer: Amazon Linux 2023 or Ubuntu, NVIDIA driver, Docker, nvidia-container-toolkit, CloudWatch/SSM
  agents, hardened to CIS. Images built in CI, pushed to **ECR** with immutable tags (today `c2c-*` images are built on the host from source, which is
  not acceptable beyond the lab). Pin `ovenmedialabs/ovenmediaengine:v0.21.0` by digest. Do not use `libsrt` from Alpine (see HANDOFF).
- **Deploys:** treat as blue/green at the cell level: bake a new AMI, launch the new core with the same data volume only when nothing is recording
  (the console already knows; expose it as a "safe to deploy" check). No in-place upgrade during a show.
- **Logs and metrics:** compose logging driver to CloudWatch Logs; ship `audit.jsonl` to CloudWatch Logs and an S3 bucket with Object Lock.
  Metrics: console exposes `/metrics` (Prometheus format; new), CloudWatch agent for disk, CPU, GPU (NVML) and NIC. Alarms: disk > 80 %, signal lost on
  an enabled input, recording ended unexpectedly (HANDOFF open item 2), failover started, relay sync failing, NVENC saturation, instance status check.
  Page via SNS to PagerDuty/Slack.
- **Backups:** DLM snapshots of `/data`, S3 versioning on the archive, a documented and **tested** restore (new instance + latest `/data` snapshot, back
  on air in under X minutes). Run a restore drill before the first customer.

## 6. What an enterprise "run it in our own cloud (AWS or GCP)" customer would find missing

Grouped by what blocks a contract versus what is polish. Items marked **[blocker]** will be asked on the first security questionnaire.

### Identity and access
- **[blocker] SSO (OIDC and SAML) with MFA from the customer's IdP**, not just Okta. Plus **SCIM or at least group-based role mapping** so joiners/leavers are automatic.
- **[blocker] No shared credentials.** The single `C2C_API_KEY` for Companion is one secret for everyone. Needs per-integration API tokens with scopes, expiry, rotation, and IP/CIDR binding, each attributed in the audit log.
- Finer-grained RBAC than `operator`/`admin`: per-pipeline or per-shoot permissions, a read-only "viewer/producer" role, separation between "can see camera passphrases" and "can run the show".
- Session management, forced logout, password-policy bypass when SSO is on, access reviews (export "who has what").

### Deployment and packaging
- **[blocker] A repeatable installer the customer can run in their account**: Terraform module (AWS), equivalent for GCP, or Marketplace AMI / Cloud Marketplace image. Today it is "clone the repo and `docker compose up --build`".
- **Versioned, signed releases**: semver, changelog, images in a registry the customer can mirror (ECR / Artifact Registry / their Artifactory), SBOM, image signing (cosign), no builds on the production host.
- **Upgrade and rollback path with config migration.** State is unversioned JSON; add schema versions and migrations plus a documented rollback.
- **Air-gapped / restricted egress mode:** no Docker Hub pulls, no internet at runtime except the declared streaming destinations; support for a corporate **HTTP(S)/SOCKS egress proxy** (today `c2c-egress` opens ffmpeg connections directly).
- Bring-your-own VPC/subnets/CIDR, private DNS names, enterprise PKI certs (private CA), tagging standards, permission-boundary-compatible IAM roles (no admin-wide policies).
- Cloud portability layer: S3/GCS, KMS/Cloud KMS, Secrets Manager/Secret Manager behind small interfaces. GCP mapping: Compute Engine (T4/L4 for NVENC) + MIG of 1, Persistent Disk with CMEK, GCS, Secret Manager, Cloud NAT, internal HTTPS LB with IAP or OIDC, **passthrough Network Load Balancer for UDP**.

### Security and compliance
- **[blocker] Audit log shipped to the customer's SIEM** (Splunk/Datadog/Sentinel, syslog/CEF/OTLP) and made **tamper-evident** (hash chain or WORM bucket). SECURITY.md already says today's file is not.
- **[blocker] Encryption everywhere with customer-managed keys (BYOK/CMEK)**: volumes, S3, secrets. Close the plaintext `inputs.json`; add TLS on the internal hops (console to OME API, proxy to console), or document mTLS/service-mesh alternative.
- **[blocker] Vulnerability management**: container scanning in CI, base-image update cadence, CVE SLA, dependency inventory, a pen test report, a threat model refresh for the internet-facing SRT ports.
- Containers run as root today (OME writes as root). Move to non-root, read-only root filesystems, dropped capabilities, seccomp. Hardened/CIS host image; FIPS-validated crypto if a regulated customer asks.
- Data governance: retention and legal-hold policies (the app deliberately never deletes, but customers need a policy-driven, audited deletion path for GDPR/contract expiry), data residency by region, access logging on the archive bucket.
- Content protection: embargoed or pre-release footage often has contract requirements (watermarking, restricted preview, no downloads without role).
- **Licensing review:** OME, FFmpeg build options (LGPL/GPL), GStreamer, libsrt, and NVIDIA driver/NVENC use on cloud images all have conditions. Have counsel confirm before we ship an image to a customer (verify the OME license in particular).
- Evidence for SOC 2 / ISO 27001 control mapping, a DPA, a sub-processor list (none, if it runs in the customer's account), and a statement of what telemetry, if any, leaves their environment.

### Reliability
- **[blocker for a production SLA] High availability.** Today: one origin, one disk. Needs a documented RPO/RTO and a story: warm-standby core in a second AZ with fast failover, camera-side redundancy (two relays/EIPs, cameras or encoders that dial both), tested restore. Be honest that an in-take failover loses a few seconds and splits the file.
- Capacity and quota management: GPU instance quotas per region, capacity reservations for show days, measured `capacity.json` classes for T4/A10G/L4.
- Health endpoints for load balancers and orchestrators (`/healthz` on the console, relay status already exists), graceful drain ("no recording in progress" check) so patching can be automated.
- The 6-16 camera port limit and 4-pipeline default are product limits that enterprises will probe; document the scale-out model (more cells, not bigger cells).

### Operability and support
- Metrics endpoint, structured JSON logs with correlation ids, dashboards and alert rules shipped as code (CloudWatch/Grafana), runbooks.
- Alerts that exist in the product: signal lost, unexpected recording end, failover, disk pressure (HANDOFF open item 2).
- Diagnostic bundle (redacted logs, versions, config) the customer can send us; a support and escalation model; an on-call story if we run it for them.
- Documented network requirements for venues: bandwidth per camera, SRT latency settings by RTT, firewall rules, region choice relative to venues (lower RTT means lower latency setting and fewer retransmits).
- Admin and install docs for the customer's cloud team; a validation checklist (smoke test with a synthetic source) that runs after install.

## 7. Phased plan

| Phase | Outcome | Main work |
|---|---|---|
| **0. Lift-and-shift pilot** (days) | One cell on AWS, same compose as the lab | EC2 g4dn + relay EC2, EIP, encrypted gp3, ACM cert on ALB, NAT with fixed EIP, SSM access. Benchmark T4 NVENC and add its `capacity.json` class. Soak with the existing `test/integration` harnesses |
| **1. Cloud-ready** (2-3 weeks) | Safe to host for a friendly customer | Secrets Manager boot, `inputs.json` encryption, S3 archive job, CloudWatch logs/alarms, `/metrics` and `/healthz`, Terraform module, Packer AMI, ECR images in CI |
| **2. SSO and identity** (2-3 weeks) | Okta login, no shared passwords | OIDC in the console, group-to-role mapping, sessions, break-glass, per-integration API tokens, SIEM-ready audit export |
| **3. Enterprise hardening** (4-8 weeks) | Passes a security review | Tamper-evident audit, internal TLS, non-root containers, signed releases + SBOM, egress-proxy support, upgrade/rollback and schema migrations, HA/DR design and a restore drill, license review, pen test |
| **4. Second cloud / orchestrators** (on demand) | GCP module, optionally Helm | Only when a customer commits. Introduce the storage/secrets/KMS interfaces in Phase 3 so this is packaging, not a rewrite |

## 8. Decisions needed

1. Hosted by us (single AWS account, cell per customer) **or** deployed into the customer's account? This changes who owns KMS keys, the archive bucket and on-call. The enterprise question points to the second, so the IaC should take a customer account/VPC as input from day one.
2. Are cameras always on the public internet, or will some customers want SRT only over VPN/Direct Connect (no public relay)? That removes the relay's public IP and changes the NLB/EIP choice.
3. Do editors need live access to footage during the shoot (then FSx/EFS in front of the archive), or is post-take S3 enough?
4. Is Okta the only IdP we must support at launch, or do we need generic OIDC and SAML from the start (recommended: generic OIDC, SAML later)?
5. What availability target do we promise: "restore in under 30 minutes", or "survive an AZ loss mid-show"? The second costs a warm standby and is a different price.
