---
description: Tune mission behaviour (speed, braking, clearance) from evidence — logs and offline tests
---
Goal: $ARGUMENTS
1. Read mission.yaml and the constants at the top of mission/main.py.
2. Use the log-analyst agent on recent logs for evidence.
3. Propose at most 3 parameter changes; apply them only to mission.yaml (not the safety logic), run the sim-tester agent,
   and keep a change only if landing accuracy or time improves without reducing the closest approach. Show before/after numbers.
