# TriCache Customer Discovery Kit

**Purpose:** determine whether a specific group of Node.js teams has a costly cache problem that TriCache solves better than their current stack or a simpler bounded L1 + Redis design.

**Status:** interview/recruiting plan only. No interviews or customer pilots are claimed by this document. Do not enable `verifiedSpillExperiment` in production.

## Research question

For Node.js API teams already using Redis/Valkey, does a bounded per-process cache plus optional local disk/tmpfs spill solve a repeated production problem that a simpler memory + Redis cache does not—at acceptable CPU, memory, invalidation, and outage cost?

Do not start by pitching three tiers. Test the problem, alternatives, buying/adoption path, and failure requirements first.

## Participant profile and sample

Recruit **12 people from 12 independent teams**. Each participant should have direct responsibility for a production Node.js service and be able to describe its cache behavior from an incident or metrics. Aim for a mix:

- 4 service/backend maintainers
- 4 platform/SRE/infrastructure engineers
- 4 technical owners who can approve a pilot or change

Qualify for at least one concrete condition: bounded container memory, material Redis cost/traffic, origin stampedes, operational complexity from multiple cache integrations, or an existing local spill/cache layer. Include teams that considered and rejected local spill; disconfirming evidence is valuable. Do not count multiple people from one team as independent validation.

### Screener

1. Is your service written in Node.js, and do you operate it in production?
2. What cache or caches does it use today? (Memory, Redis/Valkey, local disk, managed cache, other.)
3. What was the most recent cache-related incident or costly operational issue? When did it happen?
4. Which evidence can you inspect: Redis commands/cost, hit rates, p95/p99, pod memory/CPU/evictions, origin load, or outage behavior?
5. Do you own, influence, or implement cache architecture decisions?

Decline “interesting in caching” respondents who cannot name a recent problem, workload, or decision process. Keep a separate note of why they did not qualify; do not silently replace their answer with a positive lead.

## 35-minute interview script

### Opening (2 minutes)

> I’m researching how Node.js services operate caches under memory, Redis, and reliability constraints. I’m not selling a solution today. I’d like to understand the last real problem you encountered and how you evaluated options. Please avoid sharing secrets, customer data, or proprietary traces. May I take anonymized notes?

Record permission to take notes. Do not record audio unless the participant gives explicit consent and the applicable policy allows it.

### Current workflow and recent incident (12 minutes)

Ask for the **most recent concrete example**, not a hypothetical:

- Walk me through the last cache-related incident, cost review, or architecture change.
- What was the user-visible or business impact? How long and how often does this happen?
- What triggered investigation? Which graph, trace, bill, or alert did you inspect?
- What were the actual values: hit/miss by tier, Redis commands/bytes/cost, origin calls, p95/p99 service and queued latency, memory/CPU, evictions?
- What did the team change? What improved, regressed, or remained unknown?
- What happens to reads during Redis slowdown, eviction, restart, or network isolation?
- How do writes and invalidations reach every process? What staleness is acceptable?

Use neutral follow-ups: “What happened next?”, “How do you know?”, “Can you show an anonymized metric or runbook?”, “What alternative did you consider?” Do not convert estimates into measured values.

### Alternatives and constraints (10 minutes)

- Why is the current design the way it is? Who selected it?
- What would a larger L1, a simpler L1+Redis setup, Redis-side data tiering, or the current stack change?
- Is there a writable local filesystem? Is it disk, ephemeral storage, or tmpfs charged to the memory cgroup?
- What is the marginal cost of more pod memory versus Redis traffic versus origin calls?
- What is the required behavior on cache loss or Redis outage? Would serving stale data be allowed, or must the origin be consulted?
- Which cache features are actually used: tags, batch APIs, SWR, framework integration, cross-process invalidation, encryption?
- What makes a new dependency unacceptable: latency, operations, support, compatibility, security, or migration effort?

### Decision and proof (7 minutes)

- What would a successful evaluation need to improve, and by how much?
- Which regressions are unacceptable (CPU, p99, memory, origin amplification, stale reads, outage behavior)?
- What is the smallest safe pilot, and who must approve it?
- Could you provide a sanitized trace or reproduce the workload in a staging environment? What cannot be shared?
- What evidence would make you reject local spill or this product entirely?

Only after these questions, briefly describe TriCache as an option. Explicitly disclose that tmpfs consumes cgroup memory, disk reads can perform synchronous filesystem work, and an omitted spill can lose disk's outage fallback. Ask whether this changes their evaluation; do not treat politeness or feature interest as intent to adopt.

### Close (4 minutes)

- Ask permission for one follow-up with a short workload-specific experiment plan.
- Ask who else owns the operational or purchase decision.
- Confirm the most important thing misunderstood and correct it.

## Evidence capture

Create one anonymized record per independent team. Store notes privately with participant permission; never put customer identifiers, credentials, raw production keys, or sensitive traces in the public repository.

```text
Interview ID:
Date / interviewer:
Role / team size band / deployment environment:
Production Node service? Y/N
Current cache topology and versions:
Recent incident/problem (participant's words, anonymized):
Frequency / duration / customer impact:
Evidence shown and provenance (measured / estimated / recollection):
Redis cost/commands and origin traffic:
Hit rates by tier:
Service p95/p99 and queue p95/p99:
Container memory/CPU/eviction limits:
Invalidation and acceptable staleness contract:
Redis-outage behavior and required fallback:
Alternatives actually considered/tried:
Why current solution was chosen:
Adoption blocker / decision owner / security review:
Willing to run a pilot? Y/N/conditional; named next action:
What would falsify the local-spill hypothesis:
Fit notes (facts only):
Follow-up date / owner:
```

### Sample tracker

| Team ID | Qualified | Role | Recent evidence available | Concrete pain | Pilot permission/next action | Status |
|---|---|---|---|---|---|---|
| T01 | | | | | | Not contacted |
| T02 | | | | | | Not contacted |
| T03 | | | | | | Not contacted |
| T04 | | | | | | Not contacted |
| T05 | | | | | | Not contacted |
| T06 | | | | | | Not contacted |
| T07 | | | | | | Not contacted |
| T08 | | | | | | Not contacted |
| T09 | | | | | | Not contacted |
| T10 | | | | | | Not contacted |
| T11 | | | | | | Not contacted |
| T12 | | | | | | Not contacted |

## Suggested outreach

> Hi — I maintain TriCache, a Node.js cache library. I’m trying to understand how teams using Redis manage per-process memory, Redis traffic, local spill, and outage behavior. I’m not asking you to adopt it; I’d value 30 minutes to hear about the last real cache issue you handled and how you evaluated it. I’m especially interested in evidence and tradeoffs, including reasons local disk would not fit. No confidential data or production trace is needed. Would you be open to a short interview?

Do not send mass unsolicited outreach. Prefer existing user/support contacts, opted-in technical communities, or introductions. Follow community rules and privacy/anti-spam requirements.

## Decision gates

Treat these as maintainer decision rules, not statistical claims:

1. **Problem recurrence:** at least 3 independent teams describe substantially the same costly, recent problem and can provide evidence beyond general interest.
2. **Distinct wedge:** at least 2 of those teams explain why current cache-manager/BentoCache/Cacheable or a larger L1 does not meet the requirement, and why TriCache's integrated behavior might.
3. **Pilot commitment:** at least 2 teams agree to a scoped staging pilot with an owner, workload evidence, and pre-agreed success/failure thresholds.
4. **Workload proof:** test a customer-like trace against current implementation, bounded L1+Redis, TriCache normal spill, and expanded L1 under equal freshness, outage, CPU, and memory limits. Record all failures and tails.
5. **Stop rule:** if the pain does not recur, the alternative is simpler/equally good, pilots do not materialize, or agreed safety/performance bounds fail, stop investing in the local-spill wedge. Consider focusing on the integrations/consistency features participants actually use.

Do not raise the innovation rating based on interviews alone. Reassess only after independently repeatable customer outcomes; novelty and market value are separate from implementation reliability.
