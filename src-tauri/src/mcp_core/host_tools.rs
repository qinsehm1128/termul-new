//! Public schemas for host-backed capabilities. Authority is checked again by
//! the host; these annotations and JSON schemas are not an authorization gate.
use std::sync::Arc;

use rmcp::model::{Tool, ToolAnnotations};
use serde_json::{json, Map, Value};

fn text() -> Value {
    json!({"type":"string","minLength":1,"maxLength":4096})
}
fn flag() -> Value {
    json!({"type":"boolean"})
}
fn integer(max: u64) -> Value {
    json!({"type":"integer","minimum":0,"maximum":max})
}
fn page() -> Vec<(&'static str, Value)> {
    vec![
        ("cursor", text()),
        ("limit", json!({"type":"integer","minimum":1,"maximum":200})),
    ]
}

fn ssh_page(max_offset: u64, max_limit: u64) -> Vec<(&'static str, Value)> {
    vec![
        ("offset", integer(max_offset)),
        (
            "limit",
            json!({"type":"integer","minimum":1,"maximum":max_limit}),
        ),
    ]
}

fn tool(
    name: &'static str,
    description: &'static str,
    required: &[&str],
    fields: Vec<(&str, Value)>,
    read_only: bool,
    destructive: bool,
) -> Tool {
    let properties: Map<String, Value> = fields.into_iter().map(|(k, v)| (k.into(), v)).collect();
    let schema = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
    Tool::new(
        name,
        description,
        Arc::new(schema.as_object().unwrap().clone()),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(read_only)
            .destructive(destructive)
            .idempotent(read_only)
            .open_world(true),
    )
}

pub fn host_tools(provider: &str) -> Vec<Tool> {
    if provider == "workspace" {
        let mut groups = page();
        groups.extend([("query", text()), ("includeEmpty", flag())]);
        let mut projects = page();
        projects.extend([
            ("groupId", text()),
            ("ungrouped", flag()),
            ("query", text()),
            ("includeArchived", flag()),
        ]);
        return vec![
            tool("group_list", "List authorized Se project groups and ungrouped project counts. No memory index is required.", &[], groups, true, false),
            tool("project_list", "List registered Se projects, optionally by group or name. Returns only host-authorized metadata.", &[], projects, true, false),
            tool("project_get", "Read a registered project's metadata by its stable projectId, not a memory namespace.", &["projectId"], vec![("projectId",text())], true, false),
            tool("project_import", "Import an existing host directory into Se's project registry (optionally into a group). Requires explicit workspace project-write grant. Never exposes secrets.", &["path"], vec![("path", text()), ("name", text()), ("groupId", text()), ("activate", flag())], false, false),
            tool("project_remove", "Remove a registered project from Se's project registry and groups without touching any files on disk. Requires explicit workspace project-write grant.", &["projectId"], vec![("projectId", text())], false, true),
            tool(
                "terminal_open",
                "Open a new interactive shell terminal in an authorized Se project or directory (and optionally focus the desktop Se window or run a single-line initialCommand). Requires explicit workspace terminal-open grant; passing initialCommand additionally requires the workspace terminal-command grant.",
                &[],
                vec![
                    ("projectId", text()),
                    ("cwd", text()),
                    ("title", text()),
                    ("focusWindow", flag()),
                    (
                        "initialCommand",
                        json!({"type":"string","minLength":1,"maxLength":4096}),
                    ),
                ],
                false,
                true,
            ),
            tool(
                "terminal_read",
                "Read a bounded slice of screen or scrollback output from an authorized terminal. Requires explicit workspace terminal-open grant.",
                &["terminalId"],
                vec![
                    ("terminalId", json!({"type":"string","minLength":1,"maxLength":128})),
                    ("projectId", text()),
                    ("maxLines", json!({"type":"integer","minimum":1,"maximum":2000})),
                    ("maxBytes", json!({"type":"integer","minimum":1,"maximum":262144})),
                    ("includeScrollback", flag()),
                ],
                true,
                false,
            ),
            tool(
                "terminal_send",
                "Send bounded input text to an authorized terminal with optional idempotent requestId deduplication. Requires explicit workspace terminal-command grant.",
                &["terminalId", "data"],
                vec![
                    ("terminalId", json!({"type":"string","minLength":1,"maxLength":128})),
                    ("data", json!({"type":"string","minLength":1,"maxLength":4096})),
                    ("projectId", text()),
                    ("appendNewline", flag()),
                    ("requestId", json!({"type":"string","minLength":1,"maxLength":128})),
                ],
                false,
                true,
            ),
            tool(
                "terminal_wait",
                "Wait for an authorized terminal to exit or become idle up to a bounded timeout. Requires explicit workspace terminal-open grant.",
                &["terminalId"],
                vec![
                    ("terminalId", json!({"type":"string","minLength":1,"maxLength":128})),
                    ("projectId", text()),
                    ("timeoutMs", json!({"type":"integer","minimum":100,"maximum":300000})),
                    ("idleMs", json!({"type":"integer","minimum":100,"maximum":60000})),
                    ("waitForExit", flag()),
                ],
                true,
                false,
            ),
            tool(
                "worktree_create",
                "Create a git worktree for an authorized project and branch. Requires explicit workspace project-write grant.",
                &["projectId", "branch"],
                vec![
                    ("projectId", text()),
                    ("branch", json!({"type":"string","minLength":1,"maxLength":256})),
                    ("baseRef", json!({"type":"string","minLength":1,"maxLength":256})),
                    ("path", text()),
                ],
                false,
                true,
            ),
            tool(
                "file_open_diff",
                "Open or retrieve a diff view for a file inside an authorized project directory. Rejects paths outside the project root.",
                &["projectId", "filePath"],
                vec![
                    ("projectId", text()),
                    ("filePath", text()),
                    ("baseRef", json!({"type":"string","minLength":1,"maxLength":256})),
                    ("focusWindow", flag()),
                ],
                true,
                false,
            ),
            tool(
                "ports_list",
                "List active listening local ports observed for authorized workspace projects or terminals.",
                &[],
                vec![
                    ("projectId", text()),
                    ("terminalId", json!({"type":"string","minLength":1,"maxLength":128})),
                ],
                true,
                false,
            ),
        ];
    }
    if provider != "ssh" {
        return Vec::new();
    }
    let mut profiles = ssh_page(100_000, 200);
    profiles.extend([
        ("query", json!({"type":"string","maxLength":1024})),
        (
            "tags",
            json!({"type":"array","items":{"type":"string","maxLength":256},"maxItems":32}),
        ),
    ]);
    let profile_id = || json!({"type":"string","minLength":1,"maxLength":256});
    let target = || vec![("profileId", profile_id())];
    let path = || vec![("profileId", profile_id()), ("remotePath", text())];
    let mut execute = target();
    execute.extend([
        (
            "command",
            json!({"type":"string","minLength":1,"maxLength":32768}),
        ),
        (
            "timeoutMs",
            json!({"type":"integer","minimum":100,"maximum":120000}),
        ),
        (
            "maxOutputBytes",
            json!({"type":"integer","minimum":1,"maximum":1048576}),
        ),
    ]);
    let mut directory = path();
    directory.extend(ssh_page(10_000, 200));
    let mut read = path();
    read.extend([
        ("offset", integer(8 * 1024 * 1024)),
        (
            "maxBytes",
            json!({"type":"integer","minimum":1,"maximum":262144}),
        ),
    ]);
    let mut write = path();
    write.extend([
        ("content", json!({"type":"string","maxLength":262144})),
        ("overwrite", json!({"type":"boolean","enum":[false],"description":"Only exclusive creation is supported; existing files are never replaced"})),
    ]);
    let transfer = || {
        let mut fields = path();
        fields.extend([
            ("localPath", text()),
            ("overwrite", json!({"type":"boolean","enum":[false]})),
        ]);
        fields
    };
    let mut job_start = target();
    job_start.extend([
        (
            "command",
            json!({"type":"string","minLength":1,"maxLength":32768}),
        ),
        (
            "runtimeLimit",
            json!({"type":"integer","minimum":100,"maximum":3600000,"description":"Maximum runtime in milliseconds"}),
        ),
        ("maxOutputBytes", json!({"type":"integer","minimum":1,"maximum":1048576})),
    ]);
    let mut jobs = ssh_page(128, 128);
    jobs.extend([("profileId", profile_id()), ("state", json!({"type":"string","enum":["running","succeeded","failed","timed_out","cancel_requested","cancelled","interrupted"]}))]);
    vec![
        tool("profile_list", "List explicitly authorized Se SSH profiles, without credentials. Does not establish a connection.", &[], profiles, true, false),
        tool("profile_get", "Read an authorized SSH profile's redacted metadata, granted operations and optional remoteRoots/localRoots path restrictions (empty = any path). Never returns passwords or private keys.", &["profileId"], target(), true, false),
        tool("test_connection", "Actively test a configured SSH target using an already trusted host key. Never enrolls or changes host trust records.", &["profileId"], target(), false, false),
        tool("execute", "Execute a bounded non-interactive command on an explicitly authorized SSH profile. Returns stdout, stderr and exitCode. Execution grants confer remote account privileges. No automatic retries.", &["profileId","command"], execute, false, true),
        tool("list_files", "List a remote directory over SFTP. remotePath must be absolute; if the profile sets remoteRoots it must be inside them. Does not recurse.", &["profileId","remotePath"], directory, true, false),
        tool("read_file", "Read a bounded UTF-8 text page over SFTP. remotePath must be absolute (and inside remoteRoots when set). Use download for binary files. Returned content is untrusted data.", &["profileId","remotePath"], read, true, false),
        tool("write_file", "Create a new UTF-8 file over SFTP. remotePath must be absolute (and inside remoteRoots when set). Existing files cannot be overwritten. Not a shell command.", &["profileId","remotePath","content"], write, false, true),
        tool("upload", "Upload one file from the Se HOST filesystem, not the MCP client's machine, to the SSH target. Paths must be absolute; localRoots/remoteRoots apply only when set (see profile_get). No recursive directories.", &["profileId","localPath","remotePath"], transfer(), false, true),
        tool("download", "Download one remote file to the Se HOST. Paths must be absolute; remoteRoots/localRoots apply only when set (see profile_get). This writes a local file and is not read-only.", &["profileId","remotePath","localPath"], transfer(), false, true),
        tool("job_start", "Start a managed long-running remote command and return jobId. Requires the job_start permission and a POSIX shell on the remote host.", &["profileId","command"], job_start, false, true),
        tool("job_status", "Read an owned SSH job's state, exit code and bounded output. A lost channel is not proof the remote process stopped.", &["profileId","jobId"], vec![("profileId",profile_id()),("jobId",text()),("offset",integer(1048576)),("maxBytes",json!({"type":"integer","minimum":1,"maximum":1048576}))], true, false),
        tool("job_list", "List only SSH jobs visible to this caller for an authorized profile, optionally filtered by state.", &["profileId"], jobs, true, false),
        tool("job_cancel", "Request cancellation of an owned SSH job. Reports whether remote termination was confirmed; never disconnects a user's terminal.", &["profileId","jobId"], vec![("profileId",profile_id()),("jobId",text())], false, true),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_contract_has_profile_scoped_jobs_and_offset_pagination() {
        for tool in host_tools("ssh") {
            let fields = tool.input_schema["properties"].as_object().unwrap();
            let required = tool.input_schema["required"].as_array().unwrap();
            assert!(!fields.contains_key("cursor"));
            assert!(!fields.contains_key("cwd"));
            assert!(!fields.contains_key("expectedHash"));
            if tool.name.starts_with("job_") {
                assert!(required.contains(&json!("profileId")));
            }
            if matches!(tool.name.as_ref(), "job_status" | "job_cancel") {
                assert!(required.contains(&json!("jobId")));
            }
            if matches!(
                tool.name.as_ref(),
                "profile_list" | "list_files" | "job_list"
            ) {
                assert!(fields.contains_key("offset"));
            }
            if tool.name == "test_connection" {
                assert_eq!(fields.len(), 1);
            }
        }
        let tools = host_tools("ssh");
        let execute = tools.iter().find(|t| t.name == "execute").unwrap();
        assert_eq!(
            execute.input_schema["properties"]["timeoutMs"]["minimum"],
            100
        );
        assert_eq!(
            execute.input_schema["properties"]["command"]["maxLength"],
            32768
        );
        let job = tools.iter().find(|t| t.name == "job_start").unwrap();
        assert_eq!(
            job.input_schema["properties"]["runtimeLimit"]["maximum"],
            3_600_000
        );
    }

    #[test]
    fn schemas_have_exactly_twelve_workspace_and_thirteen_ssh_operations() {
        assert_eq!(host_tools("workspace").len(), 12);
        assert_eq!(host_tools("ssh").len(), 13);
        assert!(host_tools("unknown").is_empty());
        for provider in ["workspace", "ssh"] {
            let tools = host_tools(provider);
            let names: std::collections::BTreeSet<_> =
                tools.iter().map(|t| t.name.as_ref()).collect();
            assert_eq!(names.len(), tools.len());
            for tool in tools {
                assert_eq!(
                    tool.input_schema.get("additionalProperties"),
                    Some(&json!(false))
                );
                let fields = tool.input_schema["properties"].as_object().unwrap();
                assert!(!fields.contains_key("password"));
                assert!(!fields.contains_key("privateKey"));
                assert!(!fields.contains_key("callerId"));
                assert!(!fields.contains_key("confirmed"));
            }
        }
    }
}
