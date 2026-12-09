//! Live link to ArduPilot (SITL or a real flight controller) for the viewport.
//! Reads MAVLink on a spare port (SITL: tcp 5762) and emits `mav-telemetry`
//! ~20 times a second plus `mav-text` for every STATUSTEXT. Also forwards the
//! simulated range-sensor readings to the mission code over UDP.

use mavlink::dialects::ardupilotmega::{self as apm, MavMessage};
use mavlink::{MavConnection, MavHeader};
use serde::Serialize;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct MavState {
    generation: Arc<AtomicU64>,
    udp: Mutex<Option<UdpSocket>>,
}

#[derive(Clone, Serialize, Default, Debug)]
pub struct Telemetry {
    pub connected: bool,
    pub armed: bool,
    pub mode: String,
    // Local NED from the EKF origin, metres.
    pub north: f32,
    pub east: f32,
    pub down: f32,
    vn: f32,
    ve: f32,
    vd: f32,
    roll: f32,
    pitch: f32,
    yaw: f32,
    battery_v: f32,
    rangefinder: Option<f32>,
    flow_quality: Option<u8>,
    ekf_flags: u16,
    // SITL ground truth (SIMSTATE) relative to the first sample, metres.
    pub true_north: Option<f32>,
    pub true_east: Option<f32>,
    pub msgs: u64,
}

fn copter_mode(m: u32) -> String {
    match m {
        0 => "STABILIZE",
        1 => "ACRO",
        2 => "ALT_HOLD",
        3 => "AUTO",
        4 => "GUIDED",
        5 => "LOITER",
        6 => "RTL",
        7 => "CIRCLE",
        9 => "LAND",
        16 => "POSHOLD",
        17 => "BRAKE",
        20 => "GUIDED_NOGPS",
        21 => "SMART_RTL",
        _ => return format!("MODE {m}"),
    }
    .to_string()
}

// ArduPilot still drives its telemetry rates from REQUEST_DATA_STREAM.
#[allow(deprecated)]
fn request_streams(conn: &dyn MavConnection<MavMessage>) {
    let header = MavHeader { system_id: 253, component_id: 190, sequence: 0 };
    let msg = MavMessage::REQUEST_DATA_STREAM(apm::REQUEST_DATA_STREAM_DATA {
        target_system: 1,
        target_component: 1,
        req_stream_id: apm::MavDataStream::MAV_DATA_STREAM_ALL,
        req_message_rate: 20,
        start_stop: 1,
    });
    let _ = conn.send(&header, &msg);
}

/// Identify Hangar as a ground station, so the autopilot treats the link as active.
fn send_heartbeat(conn: &dyn MavConnection<MavMessage>) {
    let header = MavHeader { system_id: 253, component_id: 190, sequence: 0 };
    let msg = MavMessage::HEARTBEAT(apm::HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: apm::MavType::MAV_TYPE_GCS,
        autopilot: apm::MavAutopilot::MAV_AUTOPILOT_INVALID,
        base_mode: apm::MavModeFlag::empty(),
        system_status: apm::MavState::MAV_STATE_ACTIVE,
        mavlink_version: 3,
    });
    let _ = conn.send(&header, &msg);
}

/// Something the link reports to the UI.
pub enum LinkEvent {
    Telemetry(Telemetry),
    Text(String),
}

fn run(app: AppHandle, address: String, my_gen: u64, link_gen: &AtomicU64) {
    run_link(&address, || link_gen.load(Ordering::SeqCst) == my_gen, |ev| {
        let _ = match ev {
            LinkEvent::Telemetry(t) => app.emit("mav-telemetry", t),
            LinkEvent::Text(s) => app.emit("mav-text", s),
        };
    });
}

/// Connect, parse and report until `alive()` turns false. Reconnects on its own.
pub fn run_link(address: &str, alive: impl Fn() -> bool, mut emit: impl FnMut(LinkEvent)) {
    while alive() {
        let conn = match mavlink::connect::<MavMessage>(address) {
            Ok(c) => c,
            Err(_) => {
                emit(LinkEvent::Telemetry(Telemetry::default()));
                thread::sleep(Duration::from_millis(1000));
                continue;
            }
        };
        emit(LinkEvent::Text(format!("Hangar connected to {address}")));
        send_heartbeat(&conn);
        request_streams(&conn);
        let mut t = Telemetry { connected: true, ..Default::default() };
        // Truth is anchored to the EKF estimate at arming, so the gap is the drift of this flight.
        let mut anchor: Option<(f64, f64, f32, f32)> = None; // lat, lng, north, east
        let mut was_armed = false;
        let mut last_emit = Instant::now();
        let mut last_req = Instant::now();
        let mut last_msg = Instant::now();

        while alive() {
            match conn.recv() {
                Ok((h, msg)) => {
                    last_msg = Instant::now();
                    if h.system_id != 1 {
                        continue;
                    }
                    t.msgs += 1;
                    match msg {
                        MavMessage::HEARTBEAT(d) if h.component_id == 1 => {
                            t.armed = d.base_mode.contains(apm::MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                            t.mode = copter_mode(d.custom_mode);
                            if t.armed && !was_armed {
                                anchor = None; // re-anchor on the next SIMSTATE
                            }
                            was_armed = t.armed;
                        }
                        MavMessage::LOCAL_POSITION_NED(d) => {
                            (t.north, t.east, t.down) = (d.x, d.y, d.z);
                            (t.vn, t.ve, t.vd) = (d.vx, d.vy, d.vz);
                        }
                        MavMessage::ATTITUDE(d) => (t.roll, t.pitch, t.yaw) = (d.roll, d.pitch, d.yaw),
                        MavMessage::SYS_STATUS(d) => t.battery_v = d.voltage_battery as f32 / 1000.0,
                        MavMessage::DISTANCE_SENSOR(d) => t.rangefinder = Some(d.current_distance as f32 / 100.0),
                        MavMessage::RANGEFINDER(d) => t.rangefinder = Some(d.distance),
                        MavMessage::OPTICAL_FLOW(d) => t.flow_quality = Some(d.quality),
                        MavMessage::EKF_STATUS_REPORT(d) => t.ekf_flags = d.flags.bits(),
                        MavMessage::SIMSTATE(d) => {
                            let (lat, lng) = (d.lat as f64 * 1e-7, d.lng as f64 * 1e-7);
                            let (lat0, lng0, n0, e0) = *anchor.get_or_insert((lat, lng, t.north, t.east));
                            let r = 6_378_137.0_f64;
                            t.true_north = Some(n0 + ((lat - lat0).to_radians() * r) as f32);
                            t.true_east = Some(e0 + ((lng - lng0).to_radians() * r * lat0.to_radians().cos()) as f32);
                        }
                        MavMessage::STATUSTEXT(d) => {
                            let text: String = d.text.to_str().unwrap_or_default().trim_end_matches('\0').to_string();
                            emit(LinkEvent::Text(text));
                        }
                        _ => {}
                    }
                }
                Err(mavlink::error::MessageReadError::Io(e))
                    if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(mavlink::error::MessageReadError::Io(_)) => break,
                Err(_) => {} // bad CRC / unknown message: skip
            }
            if last_msg.elapsed() > Duration::from_secs(6) {
                break; // link went silent: reconnect
            }
            if last_req.elapsed() > Duration::from_secs(1) {
                send_heartbeat(&conn);
                if t.msgs == 0 || t.msgs % 50 == 0 {
                    request_streams(&conn); // until data flows, and again after FC reboots
                }
                last_req = Instant::now();
            }
            if last_emit.elapsed() > Duration::from_millis(50) {
                emit(LinkEvent::Telemetry(t.clone()));
                last_emit = Instant::now();
            }
        }
        emit(LinkEvent::Telemetry(Telemetry::default()));
        if alive() {
            emit(LinkEvent::Text("Link lost, reconnecting…".to_string()));
            thread::sleep(Duration::from_millis(500));
        }
    }
}

/// Start (or restart) the telemetry link, e.g. `tcpout:127.0.0.1:5762`.
#[tauri::command]
pub fn mav_connect(app: AppHandle, state: State<'_, MavState>, address: String) {
    let my_gen = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let link_gen = state.generation.clone();
    thread::spawn(move || run(app, address, my_gen, &link_gen));
}

#[tauri::command]
pub fn mav_disconnect(state: State<'_, MavState>) {
    state.generation.fetch_add(1, Ordering::SeqCst);
}

/// Forward simulated range readings (JSON `{id: metres|null}`) to hangar_hal on UDP 14650.
#[tauri::command]
pub fn sim_ranges(state: State<'_, MavState>, json: String) -> Result<(), String> {
    let mut sock = state.udp.lock().map_err(|e| e.to_string())?;
    if sock.is_none() {
        *sock = Some(UdpSocket::bind("127.0.0.1:0").map_err(|e| e.to_string())?);
    }
    let _ = sock.as_ref().unwrap().send_to(json.as_bytes(), "127.0.0.1:14650");
    Ok(())
}
