use lody_scripted_acp::BehaveMode;
use std::env;
use std::io::{self, BufReader};
use std::path::PathBuf;
use std::process;

fn parse_args() -> Result<(Option<PathBuf>, BehaveMode), String> {
    let mut args = env::args().skip(1);
    let mut event_log_path: Option<PathBuf> = None;
    let mut behave = BehaveMode::Default;

    while let Some(arg) = args.next() {
        if let Some(val) = arg.strip_prefix("--behave=") {
            behave = BehaveMode::parse(val).ok_or_else(|| format!("unknown --behave: {val}"))?;
        } else if arg == "--behave" {
            let val = args
                .next()
                .ok_or_else(|| "--behave requires a scenario name".to_string())?;
            behave = BehaveMode::parse(&val).ok_or_else(|| format!("unknown --behave: {val}"))?;
        } else if let Some(val) = arg.strip_prefix("--event-log=") {
            event_log_path = Some(PathBuf::from(val));
        } else if arg == "--event-log" {
            let val = args
                .next()
                .ok_or_else(|| "--event-log requires a path".to_string())?;
            event_log_path = Some(PathBuf::from(val));
        } else if event_log_path.is_none() && !arg.starts_with('-') {
            event_log_path = Some(PathBuf::from(arg));
        } else {
            return Err(format!("unexpected argument: {arg}"));
        }
    }

    Ok((event_log_path, behave))
}

fn main() {
    let (event_log_path, behave) = match parse_args() {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("lody-scripted-acp argument error: {err}");
            process::exit(2);
        }
    };
    let stdin = io::stdin();
    let stdout = io::stdout();
    match lody_scripted_acp::run_stdio_loop_with_behave(
        BufReader::new(stdin),
        stdout,
        event_log_path,
        behave,
    ) {
        Ok(code) => process::exit(code),
        Err(err) => {
            eprintln!("lody-scripted-acp fatal I/O error: {err}");
            process::exit(2);
        }
    }
}
