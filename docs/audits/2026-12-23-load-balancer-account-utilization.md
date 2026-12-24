# Load-balancer account and Gemini audit

This is a read-only audit of BuildBot3. The proxy's durable request log starts
on 2026-12-14, so it does not contain a full four weeks. OpenAGI does not store
vendor token counts, plan invoices, idle time, or a per-account weekly-limit
history. The percentages below are the vendor quota headers observed by
`cliproxy-native` on 2026-12-23, not token utilization.

| provider | account (redacted) | plan metadata | last observed weekly utilization | selections in the retained 2026-12-16–23 journal | 429/limit observations |
| --- | --- | --- | ---: | ---: | ---: |
| Claude | 59c2 | Max 20x | 38% | 20,569 | 26 |
| Claude | 981f | Max 20x | 51% | 19,418 | 1 |
| Claude | ab8e | Max 20x | 55% | 29,351 | 18 |
| Claude | c665 | Max 20x | 99% (last usable sample Dec 19) | 25,511 | 2 |
| Claude | d6c3 | Team/default Raven | 100% (held Dec 22) | 5,593 | 37 |
| Codex | 0c7f | Pro | 17% | 11,605 | 120 (one usage-limit event) |
| Codex | 7999 | Pro | 17% | 1,741 | 0 in this window; prior window reached 100% |
| Codex | b467 | Pro | 36% | 12,763 | 125 (one usage-limit event) |
| Codex | c5c9 | Pro Max | 54% | 23,311 | 2 |
| Codex | e93b | Pro | 15% | 12,376 | 124 |

The journal reports session-affinity selections, so they are a routing-load
measure rather than requests or tokens. It shows meaningful spreading across
all five accounts, but not even spreading: `c5c9` and the three high-volume
Codex accounts carry most of the work, while `7999` is low only because it was
at 100% in the preceding window. Claude `d6c3` is low-volume because it is
quota-held, not because it is idle. The 2026-12-14–16 slice has the same
selection and 429 signals but is not a complete week of vendor quota data.

No account is a safe cancellation candidate from these records. The apparent
under-use candidates (`7999`, `e93b`, and Claude `d6c3`) either reached a cap or
are currently held. OpenAGI has no billing data, so monthly savings and exact
per-account plan cost are **not recorded**. Public list prices are not a safe
substitute for the account's actual contract or annual discount.

## Gemini support

Gemini is already a first-class load-balancer family in this checkout:
`src/fleet/provider-priority.js` includes `antigravity/gemini-4-neon`,
`src/fleet/proxy-health.js` probes and ranks Antigravity models, and
`src/fleet/lb-status.js` discovers `~/.gemini/oauth_creds.json` and Antigravity
credentials. CLIProxyAPI 8.1.27 documents Gemini API, AI Studio, Vertex AI,
Gemini CLI and Antigravity authentication. The current BuildBot3 auth directory
has no Gemini/Antigravity account, so adding one requires an owner-authenticated
Google login or API key; I did not perform that action.

Gemini CLI quota is plan-dependent: the vendor documents 1,000 Code Assist
Individual, 1,500 Google AI Pro and 2,000 Google AI Ultra requests, with a
weekly limit and five-hour refresh behavior. Gemini API uses project-level RPM,
TPM and RPD limits; the documented default is 1,500 RPD per project. Google AI
Pro is listed at $19.99/month and Ultra at $99.99/month on the Google One page;
the Gemini API is usage-priced. The current load balancer has no Gemini usage
or billing records, so cost comparison against a Codex or Claude seat is not
measurable here. No Gemini code was added because the provider already exists;
only account enrollment is missing.

## Anthropic model routing

The configured preference is `claude-opus-5-6`, with `claude-opus-5-5` as the
fallback. The retained proxy journal nevertheless contains 133 selections of
the bare `claude-opus-5` alias during the Dec 16–23 window. This audit adds a
guard so that alias cannot be selected; the fallback is Opus 5.5 or another
versioned supported model. The same guard is covered by `test/opus56-routing.test.js`.

Sources: BuildBot3 `~/.config/cliproxy-native/auth/*.json`,
`~/.local/state/cliproxy-native/quota-guard.json`, `journalctl --user -u
cliproxy-native.service` (2026-12-14 onward), OpenAGI `lb-status.js` and
`provider-priority.js`, [ChatGPT Pro tiers](https://help.openai.com/en/articles/9793128-what-is-chatgpt-pro),
[Claude pricing](https://claude.com/pricing), [Google AI plans](https://one.google.com/about/google-ai-plans/),
[Gemini CLI quotas](https://geminicli.com/docs/resources/quota-and-pricing/),
[Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing), and
[Gemini API limits](https://ai.google.dev/gemini-api/docs/rate-limits).
