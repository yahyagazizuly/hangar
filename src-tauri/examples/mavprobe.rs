//! Console check of the MAVLink link: `cargo run --example mavprobe -- tcpout:127.0.0.1:5762 10`
use hangar_lib::mav::{run_link, LinkEvent};
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let addr = args.get(1).cloned().unwrap_or_else(|| "tcpout:127.0.0.1:5762".into());
    let secs: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(10);
    let end = Instant::now() + Duration::from_secs(secs);
    let mut last = Instant::now();
    run_link(&addr, || Instant::now() < end, |ev| match ev {
        LinkEvent::Text(t) => println!("text: {t}"),
        LinkEvent::Telemetry(t) if last.elapsed() > Duration::from_secs(1) => {
            last = Instant::now();
            println!("{:?}", t);
        }
        _ => {}
    });
}
