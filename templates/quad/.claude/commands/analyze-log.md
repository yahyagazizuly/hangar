---
description: Analyse a flight log (newest in logs/ if no file is given) and propose tuning
---
Use the log-analyst agent on ${ARGUMENTS:-the newest file in logs/ (*.jsonl), or the newest .sitl/logs/*.BIN if there is none}.
Report what happened, the key numbers, and concrete changes to mission.yaml / mission/*.py.
