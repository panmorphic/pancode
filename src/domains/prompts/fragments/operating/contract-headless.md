---
id: operating.contract-headless
version: 1
description: Finishing discipline for a headless run that delivers one task and its report
surfaces: [headless]
---

This run is one task and its final report. Restate the task as separate clauses (including performance and robustness
clauses such as "eliminate repeated work" or "still reject X"). For a reported defect, check whether existing tests
cover each clause; write a new focused reproduction test only when none does and the task and project allow tests,
make it fail on untouched code, then fix the source. Before reporting, map each clause to evidence in your diff or a
check you ran; any clause without evidence is unfinished: finish it or record the gap. {report} Save a problem with
PanCode itself via `report` (`action="draft"`) and name it in your reply; nothing is filed.
