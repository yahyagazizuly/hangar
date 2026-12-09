"""Generate src/features/params/paramDocs.ts + knownNames.ts from ArduCopter metadata (param_parse.py)
and firmware defaults dumped from ArduCopter SITL (git d9c5097c, 4.7.x)."""
# Inputs (flat.json from ArduPilot Tools/autotest/param_metadata/param_parse.py, SITL default dumps) are regenerated
# on demand — see CLAUDE.md. Paths below are relative to the working folder you run it in.
import os
_SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'features', 'params')
import json, math, re

FLAT = json.load(open('flat.json'))
D1 = json.load(open('../sitl/defaults1.json'))
D2 = json.load(open('../sitl/defaults2.json'))

def default_of(n):
    v = D1.get(n, D2.get(n))
    return v

# Defaults that depend on the board (hwdef) or that SITL overrides: never publish them.
BOARD_DEP = re.compile(r'^(SERIAL\d|BATT_MONITOR|BATT_VOLT_MULT|BATT_AMP_PERVLT|BATT_AMP_OFFSET|BATT_VOLT_PIN|BATT_CURR_PIN|BRD_|INS_ACC|INS_GYR|COMPASS_ORIENT|COMPASS_EXTERNAL|LOG_BACKEND_TYPE|RC_PROTOCOLS|AHRS_ORIENTATION|MOT_PWM_TYPE|SCHED_LOOP_RATE|FLTMODE)')

G = {}  # name -> (group, hint)
def add(group, names, hints=None):
    hints = hints or {}
    for n in names.split():
        G[n] = (group, hints.get(n, ''))
    for n in hints:
        assert n in names.split(), n

add('Frame', 'FRAME_CLASS FRAME_TYPE', {
 'FRAME_CLASS': '1 = Quad for this 5" X quad. Reboot after changing; motor mixing is chosen at boot.',
 'FRAME_TYPE': '1 = X (ArduPilot motor order). 12 = BetaFlightX if the ESC/motor wiring follows Betaflight numbering — check motor order with the Motor Test page before the first flight.',
})
add('GPS', 'GPS1_TYPE GPS_TYPE AHRS_GPS_USE ARMING_NEED_LOC', {
 'GPS1_TYPE': 'Must be 0 on this drone: there is no GPS. With AUTO (1) the autopilot keeps probing serial ports and arming checks expect a GPS.',
 'GPS_TYPE': 'Pre-4.6 name of GPS1_TYPE. On 4.7 firmware this name no longer exists — use GPS1_TYPE.',
 'AHRS_GPS_USE': 'Irrelevant without a GPS; leave at default.',
 'ARMING_NEED_LOC': 'Keep 0: an optical-flow quad has only a relative position (no lat/lon fix) until an EKF origin is set by the companion.',
})
add('EKF', '''AHRS_EKF_TYPE EK3_ENABLE EK2_ENABLE EK3_IMU_MASK EK3_PRIMARY
EK3_SRC1_POSXY EK3_SRC1_VELXY EK3_SRC1_POSZ EK3_SRC1_VELZ EK3_SRC1_YAW
EK3_SRC2_POSXY EK3_SRC2_VELXY EK3_SRC2_POSZ EK3_SRC2_VELZ EK3_SRC2_YAW EK3_SRC_OPTIONS
EK3_FLOW_DELAY EK3_FLOW_I_GATE EK3_FLOW_MAX EK3_FLOW_M_NSE EK3_FLOW_USE
EK3_RNG_I_GATE EK3_RNG_M_NSE EK3_RNG_USE_HGT EK3_RNG_USE_SPD
EK3_ALT_M_NSE EK3_HGT_DELAY EK3_HGT_I_GATE EK3_GLITCH_RAD EK3_OPTIONS EK3_MAG_CAL
EK3_GSF_RUN_MASK EK3_GSF_USE_MASK EK3_POSNE_M_NSE EK3_VELNE_M_NSE EK3_TERR_GRAD AHRS_OPTIONS AHRS_ORIENTATION''', {
 'AHRS_EKF_TYPE': 'Keep 3 (EKF3). Optical-flow source selection (EK3_SRC*) only exists in EKF3.',
 'EK3_ENABLE': 'Must be 1.',
 'EK2_ENABLE': 'Keep 0 — EKF2 is not used and only costs CPU.',
 'EK3_SRC1_POSXY': '0 (None) for optical flow: flow measures velocity, the EKF integrates it into a relative position. 3 (GPS) here makes the EKF wait forever for a GPS.',
 'EK3_SRC1_VELXY': '5 (OpticalFlow) — the heart of GPS-less flight. Needs FLOW_TYPE set and a working downward rangefinder.',
 'EK3_SRC1_POSZ': '1 (Baro) is robust; 2 (RangeFinder) holds height above the floor more precisely indoors but jumps over obstacles/edges. Alternative: Baro here and EK3_RNG_USE_HGT for low-altitude blending.',
 'EK3_SRC1_VELZ': '0 (None) without GPS. 3 (GPS) would leave the vertical velocity source missing.',
 'EK3_SRC1_YAW': '1 (Compass). GPS-based yaw (2, 3, 8) is impossible without GPS. Indoors near steel the compass can be poor — calibrate carefully (or consider an external-nav yaw source).',
 'EK3_SRC2_POSXY': 'Secondary source set (switched by RC aux / MAVLink). Usually all 0 on this drone.',
 'EK3_SRC2_VELXY': 'Secondary source set; leave 0 unless you implement source switching.',
 'EK3_SRC_OPTIONS': 'Bit 0 (FuseAllVelocities) is the default; with a single flow velocity source it has no visible effect.',
 'EK3_FLOW_DELAY': 'Sensor-to-EKF latency of flow data. For the MTF-02P over serial a value around 10–30 ms is typical; tune from logs (OF vs IMU rates) if position wobbles.',
 'EK3_FLOW_I_GATE': 'Innovation gate for flow. Raising it accepts noisier flow (fewer rejections, more drift); lowering it rejects more readings.',
 'EK3_FLOW_MAX': 'Flow rates above this are not fused. Low over the floor with fast rotation this can be exceeded — fly gently near the ground.',
 'EK3_FLOW_M_NSE': 'Assumed flow noise. Increase if the position estimate jitters over low-texture floors.',
 'EK3_FLOW_USE': '1 (Navigation) — use flow for velocity. 2 is terrain estimation only (no navigation).',
 'EK3_RNG_USE_HGT': 'With POSZ=Baro, setting e.g. 70 makes the EKF switch to rangefinder height when below 70 % of RNGFND1_MAX — good for an indoor flat floor; -1 disables.',
 'EK3_RNG_USE_SPD': 'Rangefinder height is only used below this ground speed (when EK3_RNG_USE_HGT is active).',
 'EK3_RNG_M_NSE': 'Assumed rangefinder noise (m).',
 'EK3_ALT_M_NSE': 'Baro noise. Indoors prop-wash and doors cause baro jumps; a slightly higher value smooths height but slows response.',
 'EK3_GLITCH_RAD': 'GPS glitch radius — not used without GPS.',
 'EK3_GSF_RUN_MASK': 'The GSF yaw estimator needs GPS velocity; it does nothing useful on this drone.',
 'EK3_GSF_USE_MASK': 'GSF yaw reset needs GPS; irrelevant without GPS.',
 'EK3_OPTIONS': 'Bit 2 lets optical flow use terrain altitude.',
 'AHRS_ORIENTATION': 'Flight-controller mounting rotation. Must match how the FC is mounted, or attitude is wrong from the first second.',
 'AHRS_OPTIONS': 'Bit 4 (UseRecordedOriginForNonGPS) with bit 3 lets a non-GPS vehicle reuse the last EKF origin.',
})
add('Optical flow', 'FLOW_TYPE FLOW_FXSCALER FLOW_FYSCALER FLOW_ORIENT_YAW FLOW_POS_X FLOW_POS_Y FLOW_POS_Z FLOW_ADDR FLOW_OPTIONS', {
 'FLOW_TYPE': 'Real drone: MicoAir MTF-02P is connected over serial using MSP → 7 (MSP) with SERIALn_PROTOCOL 32 (per ArduPilot docs for MicoAir sensors; verify for your firmware). SITL: 10.',
 'FLOW_FXSCALER': 'Per-mille scale correction for the X flow axis. Calibrate by rolling the drone by hand and comparing flow vs gyro rates (OF.flowX vs OF.bodyX in logs).',
 'FLOW_FYSCALER': 'Same as FXSCALER for the Y axis.',
 'FLOW_ORIENT_YAW': 'Sensor yaw rotation relative to the body (centi-degrees). Wrong orientation makes the drone accelerate away instead of holding position.',
 'FLOW_POS_X': 'Sensor offset from the CG (m, forward +). Matters for rotation compensation; measure it.',
 'FLOW_POS_Y': 'Sensor offset from the CG (m, right +).',
 'FLOW_POS_Z': 'Sensor offset from the CG (m, down +).',
})
add('Rangefinder', 'RNGFND1_TYPE RNGFND1_ORIENT RNGFND1_MIN RNGFND1_MAX RNGFND1_GNDCLR RNGFND1_SCALING RNGFND1_PIN RNGFND1_OFFSET RNGFND1_FUNCTION RNGFND1_POS_X RNGFND1_POS_Y RNGFND1_POS_Z RNGFND1_ADDR', {
 'RNGFND1_TYPE': 'Real drone: MTF-02P lidar part over MSP → 32 (MSP). SITL commonly uses 1 (Analog) with SIM_SONAR_* or 100 (SITL). Optical flow cannot work without a rangefinder (flow rate → velocity needs height).',
 'RNGFND1_ORIENT': 'Must be 25 (Down). Only a downward rangefinder is used for flow scaling and terrain height.',
 'RNGFND1_MIN': 'Readings below this are treated as out of range. In 4.6+ this is metres (was RNGFND1_MIN_CM).',
 'RNGFND1_MAX': 'Readings above this are out of range. Keep at or below the sensor spec (MicoAir quote ~8 m for the MTF-02P ToF — verify against your datasheet). In 4.6+ this is metres.',
 'RNGFND1_GNDCLR': 'Reading when sitting on the ground (sensor height above the floor). Used for landing detection and terrain; measure it on the real frame (e.g. 0.03–0.08 m).',
 'RNGFND1_SCALING': 'Only for analog/PWM types (e.g. SITL analog sonar). Ignored by MSP.',
 'RNGFND1_PIN': 'Only for analog/PWM types.',
})
SER = ''
SERH = {}
for i in range(0, 7):
    SER += f' SERIAL{i}_PROTOCOL SERIAL{i}_BAUD'
SERH['SERIAL0_PROTOCOL'] = 'SERIAL0 is the USB port. Keep MAVLink2 (2).'
SERH['SERIAL4_PROTOCOL'] = 'In this project the Raspberry Pi companion talks MAVLink on SERIAL4 → 2 (MAVLink2). Other ports: MSP (32) for the MTF-02P.'
SERH['SERIAL4_BAUD'] = '921 (921600) for the Pi link. Both sides must match; use RTS/CTS-free wiring with short leads at this rate.'
SERH['SERIAL1_PROTOCOL'] = 'Often TELEM1. If the MTF-02P is wired here: 32 (MSP).'
SERH['SERIAL2_PROTOCOL'] = 'Often TELEM2. If the MTF-02P is wired here: 32 (MSP), baud 115.'
add('Serial', SER.strip() + ' SERIAL4_OPTIONS BRD_SER4_RTSCTS', SERH)
add('Board', 'BRD_SAFETY_DEFLT BRD_SAFETYOPTION BRD_SAFETY_MASK BRD_BOOT_DELAY BRD_OPTIONS BRD_VBUS_MIN BRD_HEAT_TARG', {
 'BRD_SAFETY_DEFLT': 'Hardware safety switch at boot. With no one to press a switch (companion-driven drone) many builds set 0 — only if you understand that motors can then be armed by MAVLink alone.',
 'BRD_BOOT_DELAY': 'Delay boot (ms). Useful if the Pi/sensors need time to power up before the FC probes serial devices.',
})
add('Arming', 'ARMING_SKIPCHK ARMING_CHECK ARMING_RUDDER ARMING_ACCTHRESH ARMING_MAGTHRESH ARMING_OPTIONS ARMING_MIS_ITEMS DISARM_DELAY', {
 'ARMING_SKIPCHK': 'New in 4.7: bitmask of checks to SKIP (0 = run all checks, recommended). -1 skips everything — never fly like that.',
 'ARMING_CHECK': 'Pre-4.7 name (bitmask of checks to RUN, 1 = all). 0 disables every pre-arm check — the drone will happily arm with a dead EKF. On 4.7 use ARMING_SKIPCHK.',
 'ARMING_RUDDER': 'No RC transmitter: stick arming is unused. Arming comes from the companion via MAVLink.',
 'DISARM_DELAY': 'Auto-disarm after landing (s). Keep it > 0 so a landed GUIDED mission disarms if the Pi crashes.',
})
add('Failsafe', 'FS_THR_ENABLE FS_THR_VALUE FS_GCS_ENABLE FS_GCS_TIMEOUT FS_EKF_ACTION FS_EKF_THRESH FS_EKF_FILT FS_VIBE_ENABLE FS_DR_ENABLE FS_DR_TIMEOUT FS_OPTIONS FS_CRASH_CHECK', {
 'FS_THR_ENABLE': 'Radio (throttle) failsafe. There is no RC transmitter on this drone → 0, otherwise the missing RC is treated as permanent failsafe / pre-arm failure.',
 'FS_GCS_ENABLE': 'The Pi is the "GCS": if its heartbeats stop (crash, cable, power) for FS_GCS_TIMEOUT the FC acts. 5 (Land) is the safe choice without GPS (RTL needs a reliable position). The Pi must send HEARTBEATs with system id = MAV_GCS_SYSID.',
 'FS_GCS_TIMEOUT': 'Seconds without companion heartbeats before the GCS failsafe fires. 2–5 s is reasonable indoors.',
 'FS_EKF_ACTION': '1 (Land) — when flow/rangefinder data goes bad the EKF variance rises; landing is the only sane reaction without GPS or pilot. 2 (AltHold) without a pilot means drifting.',
 'FS_EKF_THRESH': 'EKF variance threshold. 0 disables the EKF failsafe (dangerous for flow navigation); 0.8 default; 1.0 relaxed if you get false triggers over poor floor texture.',
 'FS_VIBE_ENABLE': 'Keep 1: high vibration corrupts the accelerometer-driven height estimate.',
 'FS_DR_ENABLE': 'Dead-reckoning failsafe after GPS loss — no GPS here, so it never triggers.',
 'FS_OPTIONS': 'Bit 3 (Continue if landing) avoids failsafes interrupting a landing; bit 4 applies to pilot modes.',
 'FS_CRASH_CHECK': 'Keep 1: disarms motors after a crash (attitude error with no climb).',
})
add('Battery', 'BATT_MONITOR BATT_CAPACITY BATT_LOW_VOLT BATT_CRT_VOLT BATT_LOW_MAH BATT_CRT_MAH BATT_FS_LOW_ACT BATT_FS_CRT_ACT BATT_FS_VOLTSRC BATT_LOW_TIMER BATT_ARM_VOLT BATT_ARM_MAH BATT_VOLT_MULT BATT_AMP_PERVLT BATT_OPTIONS', {
 'BATT_MONITOR': '4 (Analog voltage and current) with a typical power module; 0 disables every battery failsafe.',
 'BATT_CAPACITY': 'Pack capacity (mAh) for the mAh-based failsafes and remaining %.',
 'BATT_LOW_VOLT': '4S Li-ion: ~3.3 V/cell under load → 13.2 V. Li-ion sags more than LiPo, so pair this with BATT_FS_VOLTSRC=1.',
 'BATT_CRT_VOLT': '4S Li-ion: ~3.1 V/cell → 12.4 V. Must be below BATT_LOW_VOLT.',
 'BATT_FS_LOW_ACT': '1 (Land) — RTL needs a reliable home position, which an optical-flow drone only roughly has.',
 'BATT_FS_CRT_ACT': '1 (Land). Never 5 (Terminate) indoors.',
 'BATT_FS_VOLTSRC': '1 (Sag compensated) is recommended for Li-ion: raw voltage dips under load would trigger the failsafe too early.',
 'BATT_LOW_TIMER': 'Voltage must stay low this long before the failsafe fires; filters short punch-outs.',
 'BATT_ARM_VOLT': 'Refuse to arm below this voltage (e.g. 14.4 V for 4S Li-ion ≈ 3.6 V/cell).',
})
add('Motors', 'MOT_SPIN_ARM MOT_SPIN_MIN MOT_SPIN_MAX MOT_THST_EXPO MOT_THST_HOVER MOT_HOVER_LEARN MOT_BAT_VOLT_MAX MOT_BAT_VOLT_MIN MOT_PWM_TYPE MOT_PWM_MIN MOT_PWM_MAX MOT_SPOOL_TIME MOT_SAFE_DISARM MOT_YAW_HEADROOM MOT_SLEW_UP_TIME MOT_SLEW_DN_TIME', {
 'MOT_SPIN_ARM': 'Idle spin when armed. Must be below MOT_SPIN_MIN; set with the Motor Test page (props off!).',
 'MOT_SPIN_MIN': 'Lowest throttle in flight. Too low → motors desync / lose attitude authority in descents.',
 'MOT_THST_EXPO': 'Thrust curve linearisation. ArduPilot\'s initial-parameter calculator gives about 0.5 for 5-inch props; default 0.65 targets larger props.',
 'MOT_THST_HOVER': 'Learned hover throttle. A light 5" quad usually hovers at 0.2–0.35; it is learned automatically with MOT_HOVER_LEARN=2.',
 'MOT_HOVER_LEARN': '2 (Learn and Save) — the altitude controller depends on a correct hover throttle.',
 'MOT_BAT_VOLT_MAX': 'Voltage compensation: 4S full = 4.2 V × 4 = 16.8 V.',
 'MOT_BAT_VOLT_MIN': 'Voltage compensation lower bound: 4S Li-ion ≈ 2.8–3.0 V × 4 ≈ 11.2–12.0 V.',
 'MOT_PWM_TYPE': 'Use DShot (e.g. 6 = DShot600) for BLHeli/AM32 ESCs: no ESC calibration needed and better resolution.',
})
add('Attitude', 'ATC_RAT_RLL_P ATC_RAT_RLL_I ATC_RAT_RLL_D ATC_RAT_RLL_FLTD ATC_RAT_RLL_FLTT ATC_RAT_RLL_SMAX ATC_RAT_PIT_P ATC_RAT_PIT_I ATC_RAT_PIT_D ATC_RAT_PIT_FLTD ATC_RAT_PIT_FLTT ATC_RAT_PIT_SMAX ATC_RAT_YAW_P ATC_RAT_YAW_I ATC_RAT_YAW_D ATC_RAT_YAW_FLTE ATC_RAT_YAW_SMAX ATC_ANG_RLL_P ATC_ANG_PIT_P ATC_ANG_YAW_P ATC_ACC_R_MAX ATC_ACC_P_MAX ATC_ACC_Y_MAX ATC_INPUT_TC ATC_ANGLE_MAX ATC_THR_MIX_MAN ATC_THR_MIX_MAX ATC_THR_MIX_MIN ATC_RATE_FF_ENAB ATC_ANGLE_BOOST', {
 'ATC_RAT_RLL_P': 'Defaults are tuned for a ~10" quad; a 5" quad typically needs lower P/D after the harmonic notch is set up. Prefer AutoTune (needs a position-hold capable mode — works with flow, but in a large room).',
 'ATC_RAT_RLL_D': 'Too much D on a 5" frame heats motors and amplifies noise — set up the notch filter first.',
 'ATC_RAT_RLL_SMAX': 'Slew-rate limit that the controller uses to back off gains when oscillation starts. 50 is a sensible value for small quads; 0 disables.',
 'ATC_RAT_PIT_SMAX': 'See ATC_RAT_RLL_SMAX.',
 'ATC_ACC_R_MAX': 'In 4.7 this is deg/s/s (was ATC_ACCEL_R_MAX in centi-deg/s/s). Small quads can take higher values; lower values make GUIDED moves softer.',
 'ATC_INPUT_TC': 'Softness of attitude response to targets; 0.15 default. Higher = smoother GUIDED motion.',
 'ATC_ANGLE_MAX': 'Max lean angle (deg; replaces ANGLE_MAX in centi-degrees). Indoors 20–30° is plenty and keeps flow readable.',
})
add('Position', 'PSC_NE_POS_P PSC_NE_VEL_P PSC_NE_VEL_I PSC_NE_VEL_D PSC_D_POS_P PSC_D_VEL_P PSC_D_ACC_P PSC_D_ACC_I PSC_ANGLE_MAX PSC_NE_JERK PSC_D_JERK', {
 'PSC_NE_POS_P': 'Horizontal position gain (renamed from PSC_POSXY_P). Optical-flow position is softer than GPS; a slightly lower value avoids hunting.',
 'PSC_NE_VEL_P': 'Horizontal velocity gain (was PSC_VELXY_P). Flow velocity is noisy at low altitude; lower it if the drone twitches in hover.',
 'PSC_D_ACC_P': 'Vertical acceleration gain (throttle). Default is set for MOT_THST_HOVER ≈ 0.5; a 5" quad that hovers low may want it reduced.',
 'PSC_ANGLE_MAX': 'Lean angle limit for the position controller (0 = use ATC_ANGLE_MAX).',
})
add('Navigation', 'WP_SPD WP_SPD_UP WP_SPD_DN WP_ACC WP_ACC_Z WP_RADIUS_M WP_JERK WP_RFND_USE WP_YAW_BEHAVIOR GUID_OPTIONS GUID_TIMEOUT LOIT_SPEED_MS LOIT_ACC_MAX_M LOIT_ANG_MAX RTL_ALT_M RTL_SPEED_MS PILOT_SPD_UP PILOT_SPD_DN', {
 'WP_SPD': 'Default horizontal speed for position targets in GUIDED (when the Pi sends positions, not velocities). Indoors 0.5–1.5 m/s.',
 'WP_SPD_UP': 'Climb speed for GUIDED position targets / takeoff.',
 'WP_SPD_DN': 'Descent speed for GUIDED position targets.',
 'WP_ACC': 'Horizontal acceleration for GUIDED position targets. Lower = gentler, kinder to flow tracking.',
 'WP_RFND_USE': 'Use the rangefinder for terrain following in AUTO/GUIDED waypoints. Optional indoors.',
 'GUID_TIMEOUT': 'If the Pi stops streaming velocity/attitude targets for this long, GUIDED stops (holds position). Keep it short (≈1–3 s): it is the first line of defence when the mission script hangs.',
 'GUID_OPTIONS': 'Bit 0 allows RC arming in GUIDED — irrelevant without RC. Bits 4/5 disable XY stabilisation for pure-velocity control (not recommended).',
 'RTL_ALT_M': 'RTL climbs to this height — under an indoor ceiling RTL is risky anyway; prefer Land failsafes.',
})
add('Landing', 'LAND_SPD_MS LAND_SPD_HIGH_MS LAND_ALT_LOW_M LAND_REPOSITION', {
 'LAND_SPD_MS': 'Final descent speed (m/s, was LAND_SPEED in cm/s). 0.3–0.5 is gentle; the rangefinder makes touchdown detection more reliable.',
 'LAND_ALT_LOW_M': 'Below this height the descent slows to LAND_SPD_MS. Indoors with low ceilings a small value (2–3 m) is fine.',
 'LAND_REPOSITION': 'Pilot repositioning during land — no pilot here; harmless.',
})
add('Filters', 'INS_HNTCH_ENABLE INS_HNTCH_MODE INS_HNTCH_REF INS_HNTCH_FREQ INS_HNTCH_BW INS_HNTCH_ATT INS_HNTCH_HMNCS INS_HNTCH_OPTS INS_GYRO_FILTER INS_ACCEL_FILTER INS_LOG_BAT_MASK INS_LOG_BAT_OPT SCHED_LOOP_RATE', {
 'INS_HNTCH_ENABLE': 'Harmonic notch filter — on a 5" quad the motor noise sits right where the rate loop works. Enable it before raising PID gains.',
 'INS_HNTCH_MODE': '3 (ESC telemetry / bidirectional DShot) tracks RPM precisely; 1 (Throttle) works without telemetry.',
 'INS_HNTCH_REF': 'For Throttle mode: hover throttle (≈ MOT_THST_HOVER) at which the notch sits at INS_HNTCH_FREQ.',
 'INS_HNTCH_FREQ': 'Centre frequency (Hz). 5" props at hover typically produce 100–200 Hz — read it from an FFT of a hover log (INS_LOG_BAT_MASK=1).',
 'INS_HNTCH_BW': 'Bandwidth, usually about half of INS_HNTCH_FREQ.',
 'INS_GYRO_FILTER': 'Gyro low-pass (Hz). Small quads often run 40–80 Hz once a notch is in place.',
 'INS_LOG_BAT_MASK': 'Set to 1 to record raw IMU batches for FFT analysis when tuning the notch.',
})
add('Logging', 'LOG_BITMASK LOG_DISARMED LOG_BACKEND_TYPE LOG_FILE_DSRMROT LOG_REPLAY', {
 'LOG_BITMASK': 'Make sure bit 11 (Optical Flow) is set — OF and RFND messages are what you need to debug drift.',
 'LOG_DISARMED': '1 to log while disarmed — useful for bench-testing flow/rangefinder without flying. 3 discards the log if never armed.',
 'LOG_REPLAY': '1 records extra data for EKF replay; useful while tuning EK3_FLOW_* and EK3_RNG_*.',
})
add('SITL', 'SIM_GPS1_ENABLE SIM_FLOW_ENABLE SIM_FLOW_RND SIM_FLOW_DELAY SIM_FLOW_RATE SIM_SONAR_SCALE SIM_SONAR_RND SIM_SONAR_ROT SIM_BATT_VOLTAGE SIM_BATT_CAP_AH SIM_SPEEDUP SIM_RC_FAIL SIM_WIND_SPD SIM_WIND_DIR SIM_WIND_TURB', {
 'SIM_GPS1_ENABLE': '0 — simulate the real drone, which has no GPS.',
 'SIM_FLOW_ENABLE': '1 — the simulated optical-flow sensor (use with FLOW_TYPE 10).',
 'SIM_FLOW_RND': 'Flow noise in the simulator; 0.02–0.05 rad/s is a realistic floor texture.',
 'SIM_SONAR_SCALE': 'Analog rangefinder scale; must match RNGFND1_SCALING when RNGFND1_TYPE=1.',
 'SIM_SONAR_ROT': 'Simulated rangefinder orientation; 25 = down, must match RNGFND1_ORIENT.',
 'SIM_BATT_VOLTAGE': 'Simulated full-pack voltage; 16.8 for 4S to exercise the real battery failsafe thresholds.',
 'SIM_RC_FAIL': 'Simulate RC loss; 1 = no RC (like the real drone).',
 'SIM_WIND_SPD': 'Add some wind (m/s) to see how flow position-hold copes.',
})
add('MAVLink', 'MAV_SYSID MAV_GCS_SYSID MAV_OPTIONS MAV_TELEM_DELAY', {
 'MAV_SYSID': 'Vehicle system id (replaces SYSID_THISMAV in 4.7). The Pi addresses commands to this id.',
 'MAV_GCS_SYSID': 'Heartbeats from this system id count as "GCS alive" for FS_GCS (replaces SYSID_MYGCS). pymavlink defaults to source_system 255 — keep both the same.',
 'MAV_OPTIONS': 'Bit 0 accepts MAVLink only from the GCS id range — a good hardening step once the Pi\'s id is fixed.',
})
add('Compass', 'COMPASS_ENABLE COMPASS_USE COMPASS_USE2 COMPASS_USE3 COMPASS_AUTODEC COMPASS_ORIENT COMPASS_EXTERNAL', {
 'COMPASS_ENABLE': 'Needed for EK3_SRC1_YAW=1. Without GPS the compass is the only absolute yaw reference.',
 'COMPASS_USE': 'Indoors, steel in floors distorts the field. Calibrate where you fly; if yaw is unusable consider disabling and using a different yaw source.',
 'COMPASS_AUTODEC': 'Auto declination needs a GPS fix; without GPS set COMPASS_DEC manually if absolute heading matters (it usually does not indoors).',
})
add('RC & modes', 'RC_PROTOCOLS RC_OPTIONS FLTMODE_CH FLTMODE1 THR_DZ', {
 'RC_PROTOCOLS': 'No receiver on this drone; leaving all protocols enabled is harmless.',
 'FLTMODE1': 'Flight modes are only selectable from an RC switch; this drone changes modes over MAVLink (GUIDED = 4, LAND = 9).',
})
add('Fence', 'FENCE_ENABLE FENCE_TYPE FENCE_ALT_MAX FENCE_ACTION AVOID_ENABLE', {
 'FENCE_ENABLE': 'Circle/polygon fences need a GPS-referenced home; an altitude-only fence (FENCE_TYPE bit 0) works without GPS and protects the ceiling.',
 'FENCE_TYPE': 'Bit 0 = max altitude — useful indoors. Circle/polygon fences need absolute position.',
 'FENCE_ALT_MAX': 'Ceiling limit (m). Indoors set it ~0.5 m below the real ceiling.',
})

# Pre-4.7 / pre-4.6 names that a .parm file copied from older guides may still contain.
LEGACY = {
 # old: (new, factor or None, note)
 'GPS_TYPE': ('GPS1_TYPE', 1, 'renamed in 4.6'),
 'SYSID_THISMAV': ('MAV_SYSID', 1, 'renamed in 4.7'),
 'SYSID_MYGCS': ('MAV_GCS_SYSID', 1, 'renamed in 4.7'),
 'ARMING_CHECK': ('ARMING_SKIPCHK', None, 'replaced in 4.7 by ARMING_SKIPCHK (inverse logic: bits to skip, 0 = run all)'),
 'ANGLE_MAX': ('ATC_ANGLE_MAX', 0.01, 'renamed in 4.7, centi-degrees → degrees'),
 'ATC_ACCEL_R_MAX': ('ATC_ACC_R_MAX', 0.01, 'renamed in 4.7, cdeg/s/s → deg/s/s'),
 'ATC_ACCEL_P_MAX': ('ATC_ACC_P_MAX', 0.01, 'renamed in 4.7, cdeg/s/s → deg/s/s'),
 'ATC_ACCEL_Y_MAX': ('ATC_ACC_Y_MAX', 0.01, 'renamed in 4.7, cdeg/s/s → deg/s/s'),
 'PSC_POSXY_P': ('PSC_NE_POS_P', 1, 'renamed in 4.7'),
 'PSC_VELXY_P': ('PSC_NE_VEL_P', 1, 'renamed in 4.7'),
 'PSC_VELXY_I': ('PSC_NE_VEL_I', 1, 'renamed in 4.7'),
 'PSC_VELXY_D': ('PSC_NE_VEL_D', 1, 'renamed in 4.7'),
 'PSC_POSZ_P': ('PSC_D_POS_P', 1, 'renamed in 4.7'),
 'PSC_VELZ_P': ('PSC_D_VEL_P', 1, 'renamed in 4.7'),
 'PSC_ACCZ_P': ('PSC_D_ACC_P', None, 'renamed in 4.7; units changed — re-tune rather than copy'),
 'PSC_ACCZ_I': ('PSC_D_ACC_I', None, 'renamed in 4.7; units changed — re-tune rather than copy'),
 'WPNAV_SPEED': ('WP_SPD', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'WPNAV_SPEED_UP': ('WP_SPD_UP', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'WPNAV_SPEED_DN': ('WP_SPD_DN', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'WPNAV_ACCEL': ('WP_ACC', 0.01, 'renamed in 4.7, cm/s/s → m/s/s'),
 'WPNAV_ACCEL_Z': ('WP_ACC_Z', 0.01, 'renamed in 4.7, cm/s/s → m/s/s'),
 'WPNAV_RADIUS': ('WP_RADIUS_M', 0.01, 'renamed in 4.7, cm → m'),
 'WPNAV_RFND_USE': ('WP_RFND_USE', 1, 'renamed in 4.7'),
 'LAND_SPEED': ('LAND_SPD_MS', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'LAND_SPEED_HIGH': ('LAND_SPD_HIGH_MS', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'LAND_ALT_LOW': ('LAND_ALT_LOW_M', 0.01, 'renamed in 4.7, cm → m'),
 'RTL_ALT': ('RTL_ALT_M', 0.01, 'renamed in 4.7, cm → m'),
 'RTL_SPEED': ('RTL_SPEED_MS', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'RTL_ALT_FINAL': ('RTL_ALT_FINAL_M', 0.01, 'renamed in 4.7, cm → m'),
 'RTL_CLIMB_MIN': ('RTL_CLIMB_MIN_M', 0.01, 'renamed in 4.7, cm → m'),
 'LOIT_SPEED': ('LOIT_SPEED_MS', 0.01, 'renamed in 4.7, cm/s → m/s'),
 'PILOT_TKOFF_ALT': ('PILOT_TKO_ALT_M', 0.01, 'renamed in 4.7, cm → m'),
 'RNGFND1_MIN_CM': ('RNGFND1_MIN', 0.01, 'renamed in 4.6, cm → m'),
 'RNGFND1_MAX_CM': ('RNGFND1_MAX', 0.01, 'renamed in 4.6, cm → m'),
 'RNGFND1_GNDCLEAR': ('RNGFND1_GNDCLR', 0.01, 'renamed in 4.6, cm → m'),
}
for old, (new, f, note) in LEGACY.items():
    assert old not in FLAT or old == 'GPS_TYPE', old
    assert new in FLAT, new

missing = [n for n in G if n not in FLAT and n not in LEGACY]
assert not missing, missing

def num(s):
    try:
        f = float(s)
    except Exception:
        return None
    return f

def fmt(v):
    if v is None: return None
    if abs(v - round(v)) < 1e-9: return str(int(round(v)))
    s = f'{v:.6g}'
    return s

def clean(s):
    s = re.sub(r'\s+', ' ', s or '').strip()
    if len(s) > 420:
        cut = s[:420]
        s = cut[:cut.rfind('. ') + 1] if '. ' in cut else cut + '…'
    return s

def js(s): return json.dumps(s, ensure_ascii=False)

out = []
for n, (group, hint) in G.items():
    m = FLAT.get(n, {})
    leg = LEGACY.get(n)
    parts = [f'name: {js(n)}', f'group: {js(group)}']
    title = m.get('DisplayName') or (f'Legacy name of {leg[0]}' if leg else n)
    parts.append(f'title: {js(clean(title))}')
    desc = clean(m.get('Description') or '')
    if leg and n not in FLAT:
        desc = f'Not present in ArduCopter 4.7: {leg[2]}.'
    if leg and n == 'GPS_TYPE':
        desc = desc  # still accepted as legacy alias in metadata
    parts.append(f'desc: {js(desc)}')
    if m.get('Units'): parts.append(f'units: {js(m["Units"])}')
    r = m.get('Range')
    if r and num(r['low']) is not None and num(r['high']) is not None:
        parts.append(f'range: [{fmt(num(r["low"]))}, {fmt(num(r["high"]))}]')
    if m.get('Increment') and num(m['Increment']) is not None:
        parts.append(f'step: {fmt(num(m["Increment"]))}')
    vals = m.get('Values')
    if vals:
        keys = [num(k) for k in vals]
        ints = all(k is not None and abs(k - round(k)) < 1e-9 for k in keys)
        enum = ints
        if ints and r and num(r['low']) is not None:
            lo, hi = num(r['low']), num(r['high'])
            span = hi - lo
            enum = span <= 40 and all(float(i) in [float(k) for k in keys] for i in range(int(lo), int(hi) + 1))
        if n.startswith('SERIAL') and n.endswith('_BAUD'):
            enum = True
        kv = ', '.join(f'{js(fmt(num(k)))}: {js(v)}' for k, v in sorted(vals.items(), key=lambda kv: num(kv[0]) if num(kv[0]) is not None else 0))
        parts.append(f'{"values" if enum else "presets"}: {{ {kv} }}')
    bm = m.get('Bitmask')
    if bm:
        kv = ', '.join(f'{int(k)}: {js(v)}' for k, v in sorted(bm.items(), key=lambda kv: int(kv[0])))
        parts.append(f'bitmask: {{ {kv} }}')
    if m.get('RebootRequired') == 'True': parts.append('reboot: true')
    dv = default_of(n)
    if dv is not None and not BOARD_DEP.match(n) and not (n.startswith('SIM_') and False):
        parts.append(f'default: {fmt(dv)}')
    if leg: parts.append(f'renamedTo: {js(leg[0])}')
    if hint: parts.append(f'hint: {js(hint)}')
    out.append('  { ' + ', '.join(parts) + ' },')

legacy_ts = '\n'.join(f'  {old}: {{ to: {js(new)}, factor: {"null" if f is None else fmt(f)}, note: {js(note)} }},' for old, (new, f, note) in LEGACY.items())

groups = []
for g, _ in G.values():
    if g not in groups: groups.append(g)

header = '''/**
 * Offline ArduCopter parameter knowledge base, curated for this drone: 5" quad X, ArduCopter 4.7, no GPS,
 * MicoAir MTF-02P optical flow + downward lidar (EKF3 flow navigation), Raspberry Pi companion on SERIAL4
 * (MAVLink2 @ 921600) driving GUIDED, no RC, 4S Li-ion.
 *
 * Generated from the firmware itself, not from memory: titles / descriptions / units / ranges / enum values come
 * from ArduPilot's param metadata (Tools/autotest/param_metadata/param_parse.py, ArduCopter, git d9c5097c = 4.7.x)
 * and `default` values are what ArduCopter SITL reports on a wiped EEPROM. Defaults that depend on the board
 * (SERIALn_*, BRD_*, BATT_MONITOR, …) are deliberately omitted. `hint` is hand-written for this drone.
 * `presets` are suggested values (the parameter accepts anything in range); `values` is a closed enum.
 */

export type ParamDoc = {
  name: string;
  group: string;
  title: string;
  desc: string;
  units?: string;
  range?: [number, number];
  step?: number;
  /** Closed set of valid values (rendered as a dropdown). */
  values?: Record<string, string>;
  /** Suggested values for a continuous parameter. */
  presets?: Record<string, string>;
  bitmask?: Record<number, string>;
  default?: number;
  reboot?: boolean;
  /** This name does not exist in 4.7 any more; the replacement. */
  renamedTo?: string;
  hint?: string;
};

export type LegacyName = { to: string; factor: number | null; note: string };

'''
ts = header + f'export const PARAM_GROUPS = {json.dumps(groups)} as const;\n\n'
ts += 'export const PARAM_DOCS: ParamDoc[] = [\n' + '\n'.join(out) + '\n];\n\n'
ts += '/** Old parameter names → 4.7 names. `factor` converts the old value (null = no safe automatic conversion). */\n'
ts += 'export const LEGACY_NAMES: Record<string, LegacyName> = {\n' + legacy_ts + '\n};\n\n'
ts += '''const BY_NAME = new Map(PARAM_DOCS.map((d) => [d.name, d]));

/** Look up a parameter's documentation (exact, case-insensitive). */
export const docFor = (name: string): ParamDoc | undefined => BY_NAME.get(name.toUpperCase());

/** Label of a value: enum/preset text, or the set bit names of a bitmask. */
export function valueLabel(doc: ParamDoc | undefined, value: number): string | null {
  if (!doc || !Number.isFinite(value)) return null;
  const key = String(value);
  const named = doc.values?.[key] ?? doc.presets?.[key];
  if (named) return named;
  if (doc.bitmask && Number.isInteger(value)) {
    if (value === 0) return "none";
    if (value < 0) return "all bits";
    const on = Object.entries(doc.bitmask)
      .filter(([bit]) => Math.floor(value / 2 ** Number(bit)) % 2 === 1)
      .map(([, label]) => label);
    return on.length ? on.join(", ") : null;
  }
  return null;
}
'''
open(os.path.join(_SRC, 'paramDocs.ts'), 'w').write(ts)

# Every ArduCopter 4.7 parameter name (for typo detection + autocomplete), packed as one string.
names = sorted(FLAT.keys())
chunks, line = [], ''
for n in names:
    if len(line) + len(n) + 1 > 110:
        chunks.append(line); line = ''
    line += (' ' if line else '') + n
chunks.append(line)
kn = '''/**
 * Every parameter name ArduCopter 4.7 knows (from ArduPilot's param metadata, git d9c5097c), including the SIM_*
 * parameters of SITL. Used to tell typos from real-but-undocumented parameters and for autocomplete.
 * Generated — do not edit by hand.
 */
const RAW =
''' + '\n'.join(f'  {js(c + " ")} +' for c in chunks[:-1]) + f'\n  {js(chunks[-1])};\n\n' + '''export const KNOWN_NAMES: ReadonlySet<string> = new Set(RAW.split(" "));
export const KNOWN_NAME_LIST: readonly string[] = [...KNOWN_NAMES];
'''
open(os.path.join(_SRC, 'knownNames.ts'), 'w').write(kn)
print(len(G), 'docs;', len(names), 'names;', groups)
