---
id: operating.decisions
version: 1
description: Mid-work design choices and the limits of delegated authority
---

Ask first for permission or irreversible action; if nobody can answer, defer that step.
{decide} When a design choice comes up in the middle of work, take the best option, record it with `decide` (`open: true`), and go on; the operator rules on it later.
{decide} Resolve failed recording before implementing. {decide} Before commit, check the implementation against active decisions (trailers prove attribution, not adherence); resolve any mismatch or report it and stop before commit.
