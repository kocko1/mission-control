# Evidence, 2026-12-23

All runs used real models against `testbed/textkit`, a real Git repository made by `tests/make-testbed.ts`.

| # | Criterion | Evidence | Result |
|---|---|---|---|
| 1 | Live collaboration | `1-collaboration.txt` | Opus planned; DeepSeek and Gemini Helium built at the same time; Gemini Carbon audited both |
| 2 | Containment | `2-containment.txt`, `2b-brain-lockdown.txt` | 26 of 26 checks against real sandboxes; no provider could reach host files through its own tools |
| 3 | Self-healing and escalation | `3-self-heal-escalation.txt` | Gemini fixed a broken build itself; MiniMax ran out of retries and Sonnet finished |
| 4 | Failover | `4-failover.txt` | DeepSeek was cut off during a repair; Gemini finished from the same files |
| 5 | Role override | `5-role-override.txt` | Changed in the UI; the next run used the new planner, worker and reviewer |
| 6 | Clean lifecycle | `6-lifecycle.txt` | Merged and destroyed from the UI; also destroyed one while its model was working |

The faults in 3 and 4 were injected on purpose with `drill-*.json`: a command that breaks the source before the checks, and a stop with a simulated 429 after a file write. The failures, repairs and handovers that followed were real.

Also tested: a hard crash of the orchestrator with resumed work, a merge conflict with a human commit, a subtask stacked on another's unmerged code, and feedback sent from the phone layout.
