//! Differential-test driver for the core modules (feature `diff`; never shipped).
//! stdin: one JSON command per line; stdout: one JSON result per line, in order.
//! Commands carry raw JSON text (`text`) or bytes (`hex`) so parsing itself is under test:
//!   {"op":"parse_roundtrip"|"stringify"|"canonical"|"payload_hash","text":..}|{..,"hex":..}
//!   {"op":"number","bits":"<16 hex digits>"}           Number::toString of an f64 bit pattern
//!   {"op":"sha256","hex":..,"chunks":[n,..]?}          optional incremental split sizes
//!   {"op":"url","text":..}                              WHATWG URL components
//!   {"op":"validate","schema":"invocation"|"authorization"|"resource"|"ssh_exec_input"|
//!          "tool_input:<tool>"|"record"|"status"|"cancel","text":..}
//! Results: {"ok":true,"out":..} or {"ok":false,"class":"parse"|"zod"|"app"|"type","error":..}.
#![cfg(target_os = "macos")]
#![allow(dead_code)]

#[path = "../canonical.rs"]
mod canonical;
#[path = "../json.rs"]
mod json;
#[path = "../schema.rs"]
mod schema;
#[path = "../sha256.rs"]
mod sha256;

use json::Json;
use schema::{
    parse_input, Authorization, BridgeRecord, CancelRequest, Invocation, ResourceConfig, SchemaError, SshExecInput,
    StatusRequest, ToolId,
};
use std::io::{BufRead, Write};

fn decode_hex(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("odd hex length".to_owned());
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).map_err(|_| "bad hex".to_owned()))
        .collect()
}

fn input_bytes(command: &Json) -> Result<Vec<u8>, String> {
    if let Some(text) = command.get("text").and_then(Json::as_str) {
        return Ok(text.as_bytes().to_vec());
    }
    decode_hex(command.get("hex").and_then(Json::as_str).ok_or("missing text/hex")?)
}

fn ok(out: Json) -> Json {
    Json::object(vec![("ok", true.into()), ("out", out)])
}

fn failure(class: &str, error: &str) -> Json {
    Json::object(vec![("ok", false.into()), ("class", class.into()), ("error", error.into())])
}

fn schema_failure(error: SchemaError) -> Json {
    let class = if error.is_origin_error() {
        "app"
    } else if error.is_invalid_url() {
        "type"
    } else {
        "zod"
    };
    failure(class, &error.0)
}

fn validate(schema: &str, value: &Json) -> Result<Json, SchemaError> {
    let out = match schema {
        "invocation" => Invocation::parse(value)?.to_json(),
        "authorization" => Authorization::parse(value)?.to_json(),
        "resource" => ResourceConfig::parse(value)?.to_json(),
        "ssh_exec_input" => SshExecInput::parse(value)?.to_json(),
        "record" => BridgeRecord::parse(value)?.to_json(),
        "status" => Json::object(vec![("operation_id", StatusRequest::parse(value)?.operation_id.into())]),
        "cancel" => {
            let request = CancelRequest::parse(value)?;
            Json::object(vec![
                ("operation_id", request.operation_id.into()),
                ("run_id", request.run_id.into()),
                ("lease_epoch", request.lease_epoch.into()),
            ])
        }
        other => {
            let tool = other
                .strip_prefix("tool_input:")
                .and_then(ToolId::parse)
                .ok_or_else(|| SchemaError(format!("unknown schema {}", other)))?;
            parse_input(tool, value)?
        }
    };
    Ok(out)
}

fn url_components(text: &str) -> Json {
    match schema::url::parse(text) {
        None => failure("type", "Invalid URL"),
        Some(url) => ok(Json::object(vec![
            ("protocol", url.protocol().into()),
            ("username", url.username.as_str().into()),
            ("password", url.password.as_str().into()),
            ("hostname", url.hostname().into()),
            ("port", url.port_string().into()),
            ("search", url.search().into()),
            ("hash", url.hash().into()),
            ("origin", url.origin().into()),
        ])),
    }
}

fn run(command: &Json) -> Result<Json, String> {
    let op = command.get("op").and_then(Json::as_str).ok_or("missing op")?;
    let parsed = || -> Result<Result<Json, String>, String> { Ok(json::parse(&input_bytes(command)?)) };
    Ok(match op {
        "parse_roundtrip" | "stringify" => match parsed()? {
            Ok(value) => ok(value.stringify().into()),
            Err(error) => failure("parse", &error),
        },
        "canonical" => match parsed()? {
            Ok(value) => ok(canonical::canonical(&value).into()),
            Err(error) => failure("parse", &error),
        },
        "payload_hash" => match parsed()? {
            Ok(value) => ok(canonical::payload_hash(&value).into()),
            Err(error) => failure("parse", &error),
        },
        "number" => {
            let bits = command.get("bits").and_then(Json::as_str).ok_or("missing bits")?;
            let bits = u64::from_str_radix(bits, 16).map_err(|_| "bad bits")?;
            ok(json::number_to_string(f64::from_bits(bits)).into())
        }
        "sha256" => {
            let bytes = input_bytes(command)?;
            match command.get("chunks").and_then(Json::as_array) {
                None => ok(sha256::sha256_hex(&bytes).into()),
                Some(chunks) => {
                    let mut hasher = sha256::Sha256::new();
                    let mut rest = bytes.as_slice();
                    for size in chunks.iter().filter_map(Json::as_f64) {
                        let take = (size as usize).min(rest.len());
                        hasher.update(&rest[..take]);
                        rest = &rest[take..];
                    }
                    hasher.update(rest);
                    ok(sha256::hex(&hasher.finalize()).into())
                }
            }
        }
        "url" => url_components(command.get("text").and_then(Json::as_str).ok_or("missing text")?),
        "validate" => {
            let schema = command.get("schema").and_then(Json::as_str).ok_or("missing schema")?;
            match parsed()? {
                Err(error) => failure("parse", &error),
                Ok(value) => match validate(schema, &value) {
                    Ok(out) => ok(out.stringify().into()),
                    Err(error) => schema_failure(error),
                },
            }
        }
        other => return Err(format!("unknown op {}", other)),
    })
}

fn main() {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    for line in stdin.lock().split(b'\n') {
        let Ok(line) = line else { break };
        if line.is_empty() {
            continue;
        }
        let result = match json::parse(&line) {
            Ok(command) => run(&command).unwrap_or_else(|error| failure("driver", &error)),
            Err(error) => failure("driver", &error),
        };
        let mut text = result.stringify();
        text.push('\n');
        if out.write_all(text.as_bytes()).is_err() {
            break;
        }
    }
    let _ = out.flush();
}
