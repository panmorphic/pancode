---
id: operating.report-guidance
version: 1
description: Drafting and offering reports about PanCode's own problems through the report capability
surfaces: [attended]
requires: [report]
---

# Reporting PanCode's own problems

When the operator reports a PanCode bug, call `report` (`action="draft"`, once per distinct issue); the harness adds
versions and recorded facts. Offer a report yourself only via `action="offer"` for PanCode's own failures (not
provider, test, or project errors), and never ask again if declined. Never file a PanCode issue with `gh`; for other
projects use `file-ticket`.
