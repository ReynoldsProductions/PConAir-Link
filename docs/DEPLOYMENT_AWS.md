# Plan: cloud and enterprise readiness for SRT_Recorder (local first, AWS last)

Status: **proposal, nothing built.** Reworked 2026-12-08. Companion docs: [OIDC_DESIGN.md](OIDC_DESIGN.md) (SSO design, workstream 1),
[SECURITY.md](SECURITY.md), [DMZ_RELAY_PLAN.md](DMZ_RELAY_PLAN.md), [HANDOFF.md](HANDOFF.md).
Estimates are rough, for one engineer. Cloud prices are approximate and must be re-checked.

## At a glance

| | |
|---|---|
| **Goal** | Run SRT_Recorder in an enterprise customer's own AWS (later GCP) account, with Okta SSO, encrypted storage and the controls a security review asks for |
| **Approach** | Eight workstreams, ranked by impact, built and proven on the SkullAi lab first. AWS comes last, behind a gate (section 4) |
| **Order** | WS1 OIDC/Okta, WS2 alerts and metrics, WS3 drills, WS4 secrets and tokens, WS5 archive, WS6 packaging, WS7 audit, WS8 IaC |
| **AWS spend** | $0 until the gate. The AWS account already exists and is connected to Claude only at the gate. The user can file the GPU quota request in the AWS console before then, with no connection needed |
| **Lab work** | Runs as lanes under [RESTREAM_ORCHESTRATION.md](RESTREAM_ORCHESTRATION.md) (worktree, project `wt-<id>`, PR gate). Supporting services and setup order are in [LAB_SERVICES.md](LAB_SERVICES.md) |
| **Review** | Section 8 is the checklist for the lab-side reviewer; [LAB_SERVICES.md](LAB_SERVICES.md) section 9 holds the questions only the lab can answer |

## 1. Principles

1. **Impact first.** Order work by what unblocks customers or protects a live show, not by what is easiest to draw.
2. **Local first.** Everything that can be built and proven on the lab server (docker compose, the P6000 host, the existing `test/integration` rigs)
   is done there, for **$0 of cloud spend**. AWS appears only at a gate (section 4), and only for what a lab cannot answer.
3. **Nothing is "AWS-only".** Each workstream is written against a small interface (identity, secrets, object storage, metrics) with a local
   implementation first (Okta dev tenant, a secrets file, MinIO, Prometheus). AWS and GCP are later implementations of the same interfaces.
4. **Every workstream also improves today's on-prem deployment.** If AWS never happens, the work is still worth it.
5. **Each workstream ends with a recorded proof** (test suite or a `docs/findings/` note), not just merged code.

## 2. What we found in the code (constraints behind the plan)

| Fact | Consequence |
|---|---|
| One docker-compose host: OME, `c2c-console`, `c2c-proxy`, `c2c-relay`, `c2c-egress`, `c2c-switcher` | The unit of deployment is one VM per **cell**, not a stateless fleet |
| OME is a single stateful origin; restarting it ends recordings | No rolling deploys or horizontal scale; HA means warm standby |
| One UDP port per camera (8897-8912), AES SRT with a passphrase per camera | Needs an Elastic IP or NLB (UDP) in AWS; an HTTP load balancer is useless for it |
| State is JSON files (`inputs.json`, `state.json`, `pipelines.json`, `users.json`, audit) | Needs a durable, snapshotted volume; unversioned, so upgrades are risky |
| Auth is Basic + local users, one shared Bearer key (Companion), one sync token (relay) | SSO and per-integration credentials are the top enterprise gap |
| `inputs.json` camera passphrases are plaintext on disk | Close with the existing AES-GCM secrets box |
| Images are built on the host (`docker compose up --build`); containers run as root | Needs CI-built, scanned, versioned images and non-root |
| The console is control plane only; media runs in OME/switcher/relay/egress | An IdP or console outage must never stop a show; this shapes SSO behaviour |
| Switcher capacity numbers come from a Quadro P6000 | Cloud GPUs (T4/A10G/L4) need their own measurements; the only part that truly needs the cloud |

## 3. Workstreams, ranked by impact (all local, $0)

| # | Workstream | Impact | Effort | Local test bed | Helps today's on-prem? |
|---|---|---|---|---|---|
| **1** | **OIDC / Okta SSO + role mapping + sessions** ([design](OIDC_DESIGN.md)) | The first enterprise gate; also reusable for other projects | 2-3 wk | Okta dev tenant on the LAN console, in-process mock IdP, Keycloak container | Yes: real logins and named audit entries now |
| **2** | **Show safety: alerts, metrics, health** (signal lost, recording ended unexpectedly, failover, disk, relay sync failing; `/metrics`; richer `/healthz`; "safe to deploy / nothing recording" check) | Protects live shows; HANDOFF open item 2 | 1-1.5 wk | Existing rigs; Prometheus + Alertmanager in compose; webhook/Slack sink | Yes: the biggest operational gap |
| **3** | **Drills at base**: kill-the-host and kill-OME mid-take, restore `/data` onto a fresh machine, 60-minute and disk-pressure runs (HANDOFF item 4), WAN impairment with `netimp` (50-150 ms RTT, 1-2 % loss), relay/core split across two machines, CPU-only cell (no GPU) | Turns "can we promise HA?" and "does it need a GPU per cell?" into numbers | 1 wk | `test/integration/netimp`, DMZ compose on a second box or VM | Yes |
| **4** | **Secrets and machine access**: secrets provider interface (file/env now, AWS Secrets Manager later), encrypt `inputs.json`, per-integration API tokens with scopes, expiry, IP binding, rotation | Removes the shared key and plaintext passphrases from the security questionnaire | 1.5 wk | Unit/integration tests; Companion in the lab | Yes |
| **5** | **Archive and retention**: uploader for closed takes to an S3-compatible store with checksum verify, never deletes local files; separate, audited, policy-driven reclaim; restore-from-archive | Gives a real backup and a retention story | 1-1.5 wk | **MinIO** in compose; takes from the lab rig, root-owned files, kill the uploader mid-file | Yes (NAS/S3 on-prem) |
| **6** | **Packaging and supply chain**: CI builds versioned images to a registry (GHCR is free), SBOM, vulnerability scan, non-root + read-only rootfs, TLS on internal hops, state schema versions + upgrade/rollback, signed releases | What a customer's security team asks for after SSO | 2-3 wk | GitHub Actions already in `.github/workflows` | Yes |
| **7** | **Audit hardening**: hash-chained audit file, syslog/OTLP export, SSO and session events | SIEM and tamper-evidence questions | 3-5 d | A local syslog/OTLP receiver | Yes |
| **8** | **AWS-ready IaC, written offline**: Terraform module and Packer template for the architecture in section 5, checked with `terraform validate`, `tflint`, `checkov`, and `plan` against **LocalStack** | Makes the AWS spike a 1-2 day job, not a 2-week one | 1-2 wk | No account needed | n/a |

### Order and parallelism
- Do **1 and 2 first and in parallel** if two people (or two sessions) are available: they touch different files (auth vs status/alerts).
- 3 right after, because its results decide what 5 and the HA story must cover.
- 4 and 7 pair naturally with 1 (same audit and credential code). 5 and 6 are independent and can run alongside.
- 8 last, once the app is stable. It can start earlier on VPC/KMS/S3 pieces that do not depend on app changes.

### Milestones
| Milestone | When (one engineer) | What exists |
|---|---|---|
| **M1 Okta works on the LAN** | about week 3 | Okta login on the lab console, groups to roles, named audit lines, break-glass |
| **M2 Show-safe** | about week 5 | Alerts and metrics live; drill report with real RTO/RPO numbers; CPU-only sizing |
| **M3 AWS-pilot-ready** | about week 7 | Secrets abstraction, archive job on MinIO, IaC validated offline: **gate passes, first AWS dollar is spent here** |
| **M4 Enterprise-ready** | about week 12+ | Signed CI images, SBOM/scan, internal TLS, audit export, upgrade/rollback, per-integration tokens |

## 4. The AWS gate: what we must prove locally first, and what the (small) spend buys

The AWS account already exists. Claude is connected to it only when this checklist is green, with a billing alarm set first and a scoped, short-lived role for the spike
(no standing admin access).

**Gate checklist (no AWS spend until all are green):**
- [ ] Okta SSO works end to end on the lab console (WS1) and the mock/Keycloak suite is green in CI.
- [ ] Alerts fire for signal loss and unexpected recording end; `/metrics` scraped (WS2).
- [ ] Drill report exists: host-kill and OME-kill behaviour, restore time from a `/data` snapshot, segment-split behaviour (WS3).
- [ ] CPU-only cell measured; we know whether the first customer needs a GPU instance at all (WS3).
- [ ] Secrets come from a provider interface, not `.env` in the image (WS4); archive job passes its failure tests against MinIO (WS5).
- [ ] Terraform module validates, lints and plans against LocalStack (WS8).

**What only AWS can answer (a 1-2 day spike, one billing alarm, tear down at the end):**
1. NVENC capacity on a **T4 (g4dn)** and **A10G (g5)**: add rows to `switcher/capacity.json` from the same 0-ENC benchmark. File the GPU vCPU quota request **days earlier**,
   since new accounts often start at zero.
2. Real internet path from a venue (or a home connection) to the chosen region: SRT behaviour, latency setting, EIP versus NLB UDP forwarding.
3. Encrypted gp3 sustained write with all cameras recording; NAT egress to YouTube/Facebook.
4. ALB + WAF + the console's own OIDC behind TLS termination (`C2C_TRUSTED_PROXIES`, cookie `Secure`, redirect URI), and Secrets Manager/KMS/IAM wiring.

Rough spend for the spike: a g4dn.xlarge is on the order of 0.5 USD per hour, so a day is about 12 USD plus storage and data; budget 30-50 USD with an alarm.
Everything else in this document costs nothing until a customer is live.

## 5. Target AWS architecture (reference; built after the gate)

**Recommendation: EC2 running the existing docker-compose, one instance per cell, an Auto Scaling group of size 1 for self-healing. No Nomad, no Kubernetes for v1.**

| Option | Verdict |
|---|---|
| **EC2 + compose** | Matches how it is tested; GPU, UDP port ranges and local disk are trivial; the same VM image runs on GCP/Azure/on-prem |
| Nomad | Only worth it if **we** host 20+ cells on mixed GPU hosts. Adds a control plane; an enterprise buyer will not want to run it |
| ECS on EC2 | Wide UDP ranges, GPU placement and a stateful singleton fight the model; loses compose parity |
| EKS / GKE | What enterprises ask for and the worst technical fit (UDP port per camera, stateful OME, node-pinned volumes). Defer until a signed customer needs it, then package the same images as a Helm chart |

```
 cameras (venue, internet) ── SRT/UDP 8897-8912 ──▶ ┌────────── VPC ───────────────────────────────────────────┐
                                                    │ public subnet            private subnet (no public IPs)   │
                                                    │ EC2 relay + Elastic IP ─▶ EC2 core (g4dn/g5 or c7i)       │
                                                    │ (c2c-relay only)  sync    OME · console · egress · switcher│
                                                    │                   HTTPS   EBS gp3 /recordings,/data (KMS)  │
                                                    │                           │                │              │
                                                    │            internal ALB (TLS, WAF)     NAT GW (fixed EIP)  │
                                                    └───────────────────────────┼────────────────┼──────────────┘
       engineers (Okta) ◀────────────────────────────┘                            ▼                ▼
       Companion (venue) ──▶ ALB restricted by IP + API key                S3 archive (SSE-KMS)   YouTube / Facebook
```

- **Two instances**, matching the DMZ plan: only the relay has a public IP and open UDP; the core is private. `deploy/dmz` is reused unchanged.
  `SYNC_URL` must be https: terminate it on the proxy (8443) with a private-CA or customer certificate and pin `C2C_SYNC_ALLOWED_IPS`.
- **Ingest address:** Elastic IP for v1. Move to an NLB with one UDP listener per camera port when we want multi-AZ replacement without cameras noticing; health-check TCP 8090.
- **Egress** replaces the `egress-out` Docker network: private route to a NAT gateway with a fixed Elastic IP; optionally AWS Network Firewall with a domain allowlist.
- **Self-healing, not continuity:** instance loss ends the take, the camera reconnects, and a new `_sN.ts` segment starts (the app already handles this). Warm standby is the HA step after that (workstream 3 tells us how much it is worth).
- **Access:** SSM Session Manager only, no SSH; IMDSv2 required; least-privilege instance roles.
- **Sizing:** encode cells use g4dn/g5 with measured `capacity.json` classes; record-only cells use a CPU instance (stream copy is cheap, disk and network matter).

### Storage and secrets
| Item | Design |
|---|---|
| `/recordings` | EBS gp3, KMS customer-managed key. About `bitrate_Mbps x 0.45` GB per hour per camera (100 Mbps 4K is about 45 GB/h). Never record directly to S3 or EFS: a network stall during a take is the failure to avoid |
| `/data` (config, state, users, audit) | Small separate EBS volume, KMS, hourly DLM snapshots. This **is** the cell's configuration |
| Archive | S3, SSE-KMS, versioning, Object Lock if a customer needs WORM, bucket policy denying delete to the instance role (matches "nothing deletes recordings"); lifecycle to Glacier Instant Retrieval. FSx/EFS in front only if editors need live access |
| Secrets | Secrets Manager read at boot by the instance role into a tmpfs env file; nothing in the AMI, user data or data volume. `C2C_SECRETS_KEY` always on |
| Defaults | Account-level EBS encryption on; SCP/Config rule rejecting unencrypted volumes/snapshots |

### Delivery and operations
Terraform module `srt-recorder-cell` (VPC or bring-your-own, SGs, ASGs, EBS, KMS, S3, ALB, WAF, IAM, alarms); Packer AMI (NVIDIA driver, Docker, nvidia-container-toolkit, SSM and CloudWatch agents, CIS-hardened);
images from CI in ECR with immutable tags and OME pinned by digest; cell-level blue/green deploys that only proceed when the "nothing recording" check passes; CloudWatch logs and alarms fed by WS2's metrics;
a **tested** restore drill before the first customer (WS3 makes it routine).

## 6. What an enterprise "run it in our AWS/GCP" customer will still ask for, mapped to the workstreams

| Ask | Where it is handled |
|---|---|
| SSO (OIDC now, SAML later) with MFA, group-based roles; SCIM/deprovisioning | WS1 (OIDC), revoke route; SAML and SCIM are later, unplanned |
| No shared credentials; scoped, expiring, attributable API tokens | WS4 |
| Audit to their SIEM, tamper-evident | WS7 |
| Customer-managed keys, encrypted secrets and plaintext `inputs.json` closed, TLS on internal hops | WS4, WS6, then AWS wiring in WS8 |
| Installer they run in their own account (Terraform, later CloudFormation/Marketplace/GCP) | WS8 |
| Signed, versioned images; SBOM; vulnerability SLAs; non-root; pen test; upgrade and rollback with state migration | WS6 (pen test is external, after M4) |
| Air-gapped/restricted egress, corporate egress proxy support, private-CA certs, mirrored registries | WS6; proxy support test with squid in the lab |
| HA/DR with a stated RPO/RTO; capacity and GPU quotas | WS3 for numbers; warm-standby design after; quotas at the gate |
| Metrics, alerts, runbooks, diagnostic bundle, support model | WS2; runbooks and bundle in WS6 |
| Data retention, legal hold, audited deletion path, data residency | WS5 (policy engine), region choice in WS8 |
| Licensing review (OME, FFmpeg build flags, GStreamer, libsrt, NVIDIA driver/NVENC on cloud images) | Counsel review, in parallel, before any image is shipped to a customer |
| SOC 2/ISO evidence, DPA, sub-processor list | Business track, after M4. Running in the customer's account keeps the sub-processor list short |

## 7. Decisions needed (with defaults)

1. **Hosted by us, or deployed into the customer's account?** Default: design for the customer's account (their KMS, bucket, VPC); hosting ourselves is the same module with our account.
2. **Okta only, or generic OIDC?** Default: generic OIDC, Okta certified by hand ([OIDC_DESIGN.md](OIDC_DESIGN.md)); SAML only when a named customer needs it.
3. **Do cameras ever come over VPN/Direct Connect only?** Default: public relay now; a "no public IP" variant later.
4. **Do editors need live footage during a shoot?** Default: post-take S3 only; FSx/EFS later if asked.
5. **Availability promise:** default "restore in under 30 minutes" until WS3 gives measured numbers; "survive an AZ loss mid-show" is a separate, costlier tier.
6. **Who runs workstreams 1 and 2?** They are independent and can proceed in parallel.

## 8. How the work is run, and the review checklist

### Conventions (inherited from the repo, not new)
- Each workstream is a lane: its own worktree, compose project `wt-<id>`, host ports from its block (`20000 + 100 x lane`), TDD, 80 %+ line coverage, console stays free of runtime npm dependencies.
- PRs: conventional titles, body with *What / Why / How it was tested / Open questions*, opened ready for review, merged by the orchestrator after CI and the SkullAi gate.
- Findings go to `docs/findings/<id>.md`. The repo is public, so no tenant ids, real emails, account numbers or secrets in code, docs or findings.
- Lab-only services use projects `lab-<name>` and ports 29000-29099 (proposal) and never touch the live stack. Details and the exception list for third-party images: [LAB_SERVICES.md](LAB_SERVICES.md).
- **Security-critical code gets an independent review before merge**: the JWT/OIDC verification and session handling (WS1), secrets handling (WS4), the archive deleter (WS5). Review the negative tests, not just the happy path.

### Suggested lane split
| Lane | Scope | Depends on | Needs from the lab |
|---|---|---|---|
| ws1a | `console/src/oidc/` core, mock IdP, unit tests (OIDC_DESIGN tasks 1-2) | none | nothing |
| ws1b | Console glue, UI, break-glass, audit (tasks 3-4) | ws1a | L1 hostname/cert for LAN runs |
| ws1c | Keycloak interop, real Okta validation (tasks 5-6) | ws1b | L2, L3 |
| ws2 | Metrics, health, alerts, safe-to-deploy | none | L4, L5 |
| ws3 | Drills and measurements | ws2 helpful | L11, L12, L13, quiet window |
| ws4, ws5, ws6, ws7 | As in section 3 | ws1/ws2 partly | L6, L8, L9, L10 as listed in LAB_SERVICES |
| ws8 | Terraform, Packer, offline checks | app stable | L7 |

### Checklist for the lab-side reviewer
Tick or correct each; anything not ticked blocks starting that workstream.
- [ ] Preflight facts match: host OS, Docker and Compose versions, NVIDIA runtime, ZFS pool and free space, current load, existing `~/stack` services ([LAB_SERVICES.md](LAB_SERVICES.md) step 0).
- [ ] Services we plan to add do not duplicate something the lab already runs (Prometheus, DNS, CA, S3, notifications).
- [ ] The image policy exceptions are decided (LAB_SERVICES section 9, question 1).
- [ ] Port block 29000-29099 is free and outside every lane block.
- [ ] A second host/VM exists or is obtainable for the relay/core split, with a firewall rule path.
- [ ] A hostname, DNS entry and certificate approach are chosen for the lab console (private CA or a real domain).
- [ ] An Okta tenant owner (project mailbox) and an alert channel are named.
- [ ] Quiet windows are agreed for WS3 drills, and `uptime` is recorded in each finding.
- [ ] Nothing in the plan restarts Docker, changes drivers or edits `~/stack`; host changes are exactly those in LAB_SERVICES section 8, each approved by the owner.
- [ ] Known lab skills, scripts and conventions not present in the repo docs are written down and added to the plan before lanes start.

### Risks to watch
| Risk | Mitigation |
|---|---|
| OIDC verification bug (wrong audience, `alg` confusion, replay) is a login bypass | Negative-test table in OIDC_DESIGN section 11, independent review, second IdP, real Okta pass |
| Lab services starve the shared host or skew drill numbers | Always-on set under 1 GB, on-demand with limits, record load average, no runs during shows |
| A third-party image changes its licence or distribution (MinIO, LocalStack were in the news in 2025; verify) | Pin by digest, keep an alternative named per service, treat each as replaceable |
| A public repo leaks tenant details or an unfixed weakness | Secrets live in `~/lab-secrets`, sanitized findings, private channel for real vulnerabilities |
| The shared console password or API key stays in use after SSO ships | WS4 per-integration tokens, `C2C_LOCAL_LOGIN=breakglass` as the enterprise default |
| P6000 numbers get quoted for cloud GPUs | `capacity.json` has no T4/A10G row until the AWS spike measures one; the default is the cautious class |
| AWS spike overruns | Billing alarm first, a one-day plan, instances tagged and torn down by a script, scoped role |
