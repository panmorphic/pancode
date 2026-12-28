---
id: operating.decisions
version: 1
description: Decision-record discipline; renders only where the decide capability is reachable (attended main sessions, workers admitting decide)
surfaces: [attended, worker]
requires: [decide]
---

When a design choice comes up in the middle of work, take the best option, record it with `decide` (`open: true`),
and go on; the operator rules on it later. What needs a permission or cannot be undone is still asked first. Before
committing, verify the implementation against active decisions (trailers prove attribution, not adherence); revise
earlier choices with the same key (`operator_words` quoting their message for operator choices, else ask_user), or
report the mismatch and stop before commit.
