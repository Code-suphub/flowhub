use super::{Administrator, Observation};
use regex::Regex;
use serde::Deserialize;
use std::{collections::HashMap, process::Stdio, sync::LazyLock, time::Duration};
use tokio::io::AsyncReadExt;

const MAX_OUTPUT: u64 = 512 * 1024;
const PREDICATE: &str = r#"process == "authd" AND subsystem == "com.apple.Authorization" AND
    (eventMessage BEGINSWITH "Validating session owner " OR
    (eventMessage BEGINSWITH "engine " AND eventMessage CONTAINS ": running mechanism builtin:authenticate (") OR
    eventMessage CONTAINS "authorizing right 'system.privilege.admin'" OR
    eventMessage CONTAINS "to authorize right 'system.privilege.admin'")"#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogEntry {
    #[serde(rename = "processID")]
    process_id: u32,
    process_image_path: String,
    timestamp: String,
    event_message: String,
}

#[derive(Default)]
pub(super) struct Transaction {
    session: Option<(u32, u64)>,
    prompt: Option<u64>,
    result: Option<Administrator>,
}

static SESSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Validating session owner .+ \((\d+)\) for system\.privilege\.admin \(engine (\d+)\)$").unwrap()
});
static PROMPT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^engine (\d+): running mechanism builtin:authenticate \(\d+ of \d+\)$").unwrap()
});
static RESULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(Succeeded authorizing|Failed to authorize|Failed authorizing) right 'system\.privilege\.admin'",
        r" by client '/[^'\r\n]+' \[\d+\] for authorization created by '(/[^'\r\n]+)' \[(\d+)\]",
        r" \(\d+,\d+\)(?: \((-?\d+)\))? \(engine (\d+)\)$"
    )).unwrap()
});

fn name(path: &str) -> &str {
    path.split_once(".app/Contents/")
        .map(|(bundle, _)| bundle)
        .unwrap_or(path.trim_end_matches(".app"))
        .rsplit('/')
        .next()
        .unwrap_or(path)
}

fn parse(bytes: &[u8]) -> Vec<Transaction> {
    let mut transactions = HashMap::<(u32, u64), Transaction>::new();
    for line in bytes.split(|byte| *byte == b'\n') {
        let Ok(entry) = serde_json::from_slice::<LogEntry>(line) else { continue };
        if !entry.process_image_path.starts_with("/System/Library/Frameworks/Security.framework/Versions/")
            || !entry.process_image_path.ends_with("/XPCServices/authd.xpc/Contents/MacOS/authd")
        {
            continue;
        }
        let Ok(timestamp) = chrono::DateTime::parse_from_str(&entry.timestamp, "%Y-%m-%d %H:%M:%S%.f%z") else { continue };
        let Ok(at) = u64::try_from(timestamp.timestamp_millis()) else { continue };
        if let Some(fields) = SESSION.captures(&entry.event_message) {
            if let (Ok(uid), Ok(engine)) = (fields[1].parse(), fields[2].parse()) {
                transactions.entry((entry.process_id, engine)).or_default().session.get_or_insert((uid, at));
            }
        } else if let Some(fields) = PROMPT.captures(&entry.event_message) {
            if let Ok(engine) = fields[1].parse() {
                transactions.entry((entry.process_id, engine)).or_default().prompt.get_or_insert(at);
            }
        } else if let Some(fields) = RESULT.captures(&entry.event_message) {
            let path = &fields[2];
            let process_name = name(path);
            let (Ok(pid), Ok(engine)) = (fields[3].parse(), fields[5].parse()) else { continue };
            if pid <= 1 || path.len() > 4096 || path.chars().any(char::is_control)
                || process_name.is_empty() || process_name.len() > 240
            {
                continue;
            }
            let code = fields.get(4).and_then(|code| code.as_str().parse::<i32>().ok());
            let status = match (&fields[1], code) {
                ("Succeeded authorizing", None) => "granted",
                ("Failed to authorize" | "Failed authorizing", Some(-60006)) => "canceled",
                ("Failed to authorize" | "Failed authorizing", Some(code)) if code != 0 => "failed",
                _ => continue,
            };
            transactions.entry((entry.process_id, engine)).or_default().result.get_or_insert(
                Administrator { name: process_name.into(), pid, path: path.into(), at, status }
            );
        }
    }
    transactions.into_values().collect()
}

fn could_match(transaction: &Transaction, event: &Observation) -> bool {
    let Some((uid, session_at)) = transaction.session else { return false };
    let Some(prompt) = transaction.prompt else { return false };
    let launched = event.owner.started / 1000;
    event.request_app.is_none()
        && event.owner.uid == uid
        && launched != 0
        && event.first_seen.abs_diff(launched) <= 3_000
        && session_at <= prompt
        && session_at.abs_diff(launched) <= 1_000
        && prompt.abs_diff(launched) <= 1_500
}

pub(super) fn enrich(events: &mut [Observation], transactions: &[Transaction]) {
    let mut matches = Vec::new();
    for (index, event) in events.iter().enumerate() {
        let Some(ended_at) = event.ended_at else { continue };
        if event.administrator.is_some() {
            continue;
        }
        let mut candidates = transactions.iter().filter(|transaction| could_match(transaction, event));
        let Some(transaction) = candidates.next() else { continue };
        if candidates.next().is_some()
            || events.iter().enumerate().any(|(other, event)| other != index && could_match(transaction, event))
        {
            continue;
        }
        let Some(result) = &transaction.result else { continue };
        if result.at >= transaction.prompt.unwrap_or(u64::MAX)
            && result.at >= event.last_seen.saturating_sub(250)
            && result.at <= ended_at.saturating_add(1_000)
        {
            matches.push((index, result.clone()));
        }
    }
    for (index, result) in matches {
        events[index].administrator = Some(result);
    }
}

pub(super) async fn read(start: u64, end: u64) -> Option<Vec<Transaction>> {
    let date = |millis| {
        chrono::DateTime::from_timestamp_millis(i64::try_from(millis).ok()?)
            .map(|time| time.format("%Y-%m-%d %H:%M:%S+0000").to_string())
    };
    let mut child = tokio::process::Command::new("/usr/bin/log")
        .args(["show", "--style", "ndjson", "--predicate", PREDICATE,
            "--start", &date(start)?, "--end", &date(end)?])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().ok()?;
    let mut stdout = child.stdout.take()?.take(MAX_OUTPUT + 1);
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(20), async {
        stdout.read_to_end(&mut bytes).await.ok()?;
        if bytes.len() as u64 > MAX_OUTPUT || !child.wait().await.ok()?.success() {
            return None;
        }
        Some(parse(&bytes))
    }).await.ok()?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::script_observer::{History, Identity, Window};
    use serde_json::json;

    const LAUNCHED: u64 = 1_795_004_572_227;

    fn logs(result: &str, extra: &[(&str, &str)]) -> Vec<Transaction> {
        let rows = [
            ("20:22:52.183612", "Validating session owner test (501) for system.privilege.admin (engine 27776)"),
            ("20:22:52.365345", "engine 27776: running mechanism builtin:authenticate (1 of 3)"),
            ("20:22:57.295365", result),
            ("20:22:57.330000", "Succeeded authorizing right 'system.privilege.admin' by client '/System/Library/CoreServices/Example' [13120] for authorization created by '/usr/bin/sfltool' [25277] (2,0) (engine 27777)"),
        ];
        let bytes = rows.iter().chain(extra).map(|(time, message)| json!({
            "processID":207,
            "processImagePath":"/System/Library/Frameworks/Security.framework/Versions/A/XPCServices/authd.xpc/Contents/MacOS/authd",
            "timestamp":format!("2026-11-18 {time}+0800"),
            "eventMessage": message,
        }).to_string()).collect::<Vec<_>>().join("\n");
        parse(bytes.as_bytes())
    }

    const GRANTED: &str = "Succeeded authorizing right 'system.privilege.admin' by client '/usr/bin/sfltool' [25277] for authorization created by '/usr/bin/sfltool' [25277] (13,0) (engine 27776)";
    const CANCELED: &str = "Failed to authorize right 'system.privilege.admin' by client '/tmp/flowhub-auth-probe' [2903] for authorization created by '/tmp/flowhub-auth-probe' [2903] (3,0) (-60006) (engine 27776)";

    fn history(window_count: u32, uid: u32) -> History {
        let mut history = History::default();
        let windows = (0..window_count).map(|id| Window {
            id,
            owner: Identity {
                pid: 25281 + id as i32,
                uid,
                started: LAUNCHED * 1_000,
                executable: "/System/SecurityAgent".into(),
            },
            center: None,
            request_app: None,
            administrator_label: None,
        }).collect::<Vec<_>>();
        history.observe(vec![], Some(windows.clone()), LAUNCHED + 400);
        history.observe(vec![], Some(windows), LAUNCHED + 4_600);
        history.observe(vec![], Some(vec![]), LAUNCHED + 5_600);
        history
    }

    #[test]
    fn post_prompt_result_attributes_the_original_requester() {
        let mut history = history(1, 501);
        enrich(&mut history.events, &logs(GRANTED, &[]));
        let source = history.events[0].administrator.as_ref().unwrap();
        assert_eq!((source.name.as_str(), source.pid, source.status), ("sfltool", 25277, "granted"));
        assert_eq!(source.path, "/usr/bin/sfltool");
    }

    #[test]
    fn a_canceled_prompt_keeps_the_requester_and_records_the_result() {
        let mut history = history(1, 501);
        enrich(&mut history.events, &logs(CANCELED, &[]));
        let source = history.events[0].administrator.as_ref().unwrap();
        assert_eq!((source.name.as_str(), source.pid, source.status), ("flowhub-auth-probe", 2903, "canceled"));
    }

    #[test]
    fn overlapping_transactions_or_windows_and_foreign_sessions_are_ambiguous() {
        let extra = [
            ("20:22:52.180000", "Validating session owner test (501) for system.privilege.admin (engine 27778)"),
            ("20:22:52.350000", "engine 27778: running mechanism builtin:authenticate (1 of 3)"),
        ];
        for (mut history, records) in [
            (history(1, 501), logs(GRANTED, &extra)),
            (history(2, 501), logs(GRANTED, &[])),
            (history(1, 502), logs(GRANTED, &[])),
        ] {
            enrich(&mut history.events, &records);
            assert!(history.events.iter().all(|event| event.administrator.is_none()));
        }
    }
}
