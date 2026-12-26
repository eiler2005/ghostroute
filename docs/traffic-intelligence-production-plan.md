# Traffic Intelligence 2.1 release plan

[Русский](traffic-intelligence-production-plan-ru.md) · [Release Quality](release-quality.md) · [Decision record](adr/0013-release-quality.md)

Plan revision 2.2. The currently verified domain reader is the baseline. Keep the existing routing policy, DNS, protection thresholds, USB layout and accounts. No laptop or additional router process participates in normal operation.

| Order | Change and owner | Evidence required to proceed |
| --- | --- | --- |
| 1 | Freeze the current inputs. Record the versions of the sampler, name evidence, application rules and analyzer. | Keep private baseline counts for the same polls. Split TCP and UDP and include quiet periods without treating them as acceptance samples. |
| 2 | Run Release Quality on the VPS. Publish independent integrity, domain and application results. | Compare Console desktop, mobile and CLI on one generation. Check gaps, duplicate delivery, low volume, delayed reports, drops and recovery. No routing action follows a warning. |
| 3 | Verify the existing midnight repair. Deploy the VPS consumer before enabling the bounded sampler receipts. | Reconcile both directions and all 12 slots in an hour and verify a real Moscow midnight. Check the first hour, week and month rollover, retries and origin cutoff. Preserve older history. |
| 4 | Inspect 72 hours of private catalog gaps. Separate shared infrastructure and background from unknown applications. | Compare both rule sets on identical inputs. F and H must remain equal. Review false matches and shared infrastructure. Obtain explicit operator approval for **every** catalog change before activation. |
| 5 | Verify application grouping on the VPS before display limits. | Device, destination and route totals must reconcile. Confirm unfiltered accounting and filtered details, including large result sets, in the seeded GUI. |
| 6 | Qualify a scoped build. | Run offline suites and the [release checks](release-quality.md). Require a fresh independent 45-minute window with enough traffic. Retain the last working build until live checks pass. |

## Publication checklist

- For each change include a reproducer or acceptance test, automated regression coverage, an operator-facing explanation, technical notes, updated English and Russian documentation, architecture and data-flow changes, verification and rollback. Record the release note and check cross-links. Keep real measurements in private reports.
- Use the pinned Console Node release. Run `./tests/run-traffic.sh --all`, `--code-coverage` and the separate `--release-quality` suite. Require at least 95% lines and 88% branches for the data library. Check Linux-only lifetime tests on Linux. Before publication run the secret scan. Review changes in isolation before merging to `master`.
- Compare median elapsed time on the same inputs with the reference. Investigate an increase over one second. Keep the existing CPU, memory, no-swap, input and timeout limits. Check storage errors, channel health and the protected ingress contracts before and after shared changes.
- For a Console change run seeded desktop and mobile tests first, then the live performance check and the public WebKit phone checks for the root shell, applied styles, live summary and traffic detail. Follow the [independent-path rule](../modules/ghostroute-console/docs/operator-runbook.md#browser-loading-diagnostics) on a home timeout.
- Roll back the producer before its reader. Restore the previous worker and UI independently, verify the next paired publication and preserve private history. Keep interrupted optional DNS observations separate. Reopen selective name trials only for a measurable gap. Avoid concurrent extra readers, forced protocol changes, a large RAM spool and a database reset.
