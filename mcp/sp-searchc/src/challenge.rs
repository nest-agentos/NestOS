//! Runs the compiled `challenge` solver the same way upstream `fetch.py` does.
//!
//! The solver reads `{"url", "html"}` on stdin, runs the page's scripts without network access,
//! and prints the navigation they trigger as `{"method", "url", "body"?, "type"?, "cookie"?}`.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

use crate::network::Failure;

/// Seconds for one solver run, matching `CHALLENGE_SECONDS` in `fetch.py`.
const SECONDS: Duration = Duration::from_secs(10);
/// `RLIMIT_DATA` for the solver: `challenge.mjs` reserves about 370 MB at start.
const DATA_KB: usize = 768 << 10;

#[derive(Serialize)]
struct Page<'a> {
    url: &'a str,
    html: &'a str,
}

#[derive(Deserialize)]
struct Step {
    url: Option<String>,
    method: Option<String>,
    body: Option<String>,
    #[serde(rename = "type")]
    content_type: Option<String>,
    cookie: Option<String>,
}

/// The navigation the page's scripts trigger, ready to be requested again.
pub(crate) struct Navigation {
    pub(crate) method: Method,
    pub(crate) url: Url,
    pub(crate) body: Option<String>,
    pub(crate) content_type: Option<String>,
    pub(crate) cookies: Vec<(String, String)>,
}

pub(crate) async fn solve(page: &Url, html: &str) -> Result<Option<Navigation>, Failure> {
    let solver = solver().ok_or_else(|| Failure::new("CHALLENGE_UNAVAILABLE"))?;
    solve_with(&solver, page, html).await
}

/// The solver sits next to the service executable, like `challenge` next to `fetch.py`.
fn solver() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(path) = SOLVER.lock().expect("solver override").clone() {
        return Some(path);
    }
    if let Some(path) = std::env::var_os("SP_SEARCHC_CHALLENGE") {
        return Some(path.into());
    }
    let path = std::env::current_exe().ok()?.parent()?.join("challenge");
    path.is_file().then_some(path)
}

#[cfg(test)]
static SOLVER: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn override_solver(path: Option<PathBuf>) {
    *SOLVER.lock().expect("solver override") = path;
}

async fn solve_with(solver: &Path, page: &Url, html: &str) -> Result<Option<Navigation>, Failure> {
    if !solver.is_file() {
        return Err(Failure::new("CHALLENGE_UNAVAILABLE"));
    }
    let input = serde_json::to_vec(&Page {
        url: page.as_str(),
        html,
    })
    .map_err(|_| Failure::new("CHALLENGE_INPUT_INVALID"))?;
    let mut child = shell(solver)
        .spawn()
        .map_err(|_| Failure::new("CHALLENGE_UNAVAILABLE"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| Failure::new("CHALLENGE_FAILED"))?;
    // The page can exceed a pipe buffer, so feed it while the solver runs.
    let writer = tokio::spawn(async move {
        let _ = stdin.write_all(&input).await;
    });
    let answer = timeout(SECONDS, child.wait_with_output()).await;
    writer.abort();
    let answer = answer
        .map_err(|_| Failure::new("CHALLENGE_TIMEOUT"))?
        .map_err(|_| Failure::new("CHALLENGE_FAILED"))?;
    if !answer.status.success() {
        return Err(Failure::new("CHALLENGE_FAILED"));
    }
    let step: Step = serde_json::from_slice(&answer.stdout)
        .map_err(|_| Failure::new("CHALLENGE_OUTPUT_INVALID"))?;
    step.navigate(page)
}

fn shell(solver: &Path) -> Command {
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(format!("ulimit -d {DATA_KB} && exec \"$0\""))
        .arg(solver)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

impl Step {
    fn navigate(self, page: &Url) -> Result<Option<Navigation>, Failure> {
        // The solver prints "{}" when the scripts never navigate.
        let (Some(url), Some(method)) = (self.url, self.method) else {
            return Ok(None);
        };
        let target = Url::parse(&url).map_err(|_| rejected())?;
        if !same_netloc(page, &target) {
            return Err(rejected());
        }
        Ok(Some(Navigation {
            method: Method::from_bytes(method.as_bytes()).map_err(|_| rejected())?,
            url: target,
            body: self.body,
            content_type: self.content_type,
            cookies: cookies(self.cookie.as_deref()),
        }))
    }
}

/// A bot check navigates within its own site; anything else keeps the fetch on the checked host.
fn same_netloc(page: &Url, target: &Url) -> bool {
    matches!(target.scheme(), "http" | "https")
        && target.username().is_empty()
        && target.password().is_none()
        && target.port() == page.port()
        && target.host_str().is_some_and(|host| {
            page.host_str()
                .is_some_and(|site| host.eq_ignore_ascii_case(site))
        })
}

fn rejected() -> Failure {
    Failure::new("CHALLENGE_NAVIGATION_REJECTED")
}

fn cookies(header: Option<&str>) -> Vec<(String, String)> {
    header
        .unwrap_or_default()
        .split(';')
        .filter_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            (!name.is_empty()).then(|| (name.to_owned(), value.to_owned()))
        })
        .collect()
}

#[cfg(all(test, unix))]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn script(name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;

        let directory = std::env::temp_dir().join(format!(
            "sp-searchc-challenge-{}-{name}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("challenge");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn step(json: &str) -> PathBuf {
        script("step", &format!("cat >/dev/null\nprintf '%s\\n' '{json}'"))
    }

    fn page() -> Url {
        Url::parse("https://www.reddit.com/r/rust/").unwrap()
    }

    #[tokio::test]
    async fn runs_the_solver_and_returns_its_navigation() {
        let solver = step(
            r#"{"method":"POST","url":"https://www.reddit.com/svc/check","body":"a=1","type":"application/x-www-form-urlencoded","cookie":"session=abc; other=1"}"#,
        );
        let navigation = solve_with(&solver, &page(), "<script></script>")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(navigation.method, Method::POST);
        assert_eq!(navigation.url.as_str(), "https://www.reddit.com/svc/check");
        assert_eq!(navigation.body.as_deref(), Some("a=1"));
        assert_eq!(
            navigation.content_type.as_deref(),
            Some("application/x-www-form-urlencoded")
        );
        assert_eq!(
            navigation.cookies,
            [
                ("session".to_owned(), "abc".to_owned()),
                ("other".to_owned(), "1".to_owned())
            ]
        );
    }

    #[tokio::test]
    async fn an_empty_answer_means_no_navigation() {
        assert!(
            solve_with(&step("{}"), &page(), "<script></script>")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn keeps_the_fetch_on_the_challenged_site() {
        for json in [
            r#"{"method":"GET","url":"https://example.org/check"}"#,
            r#"{"method":"GET","url":"https://www.reddit.com:8443/check"}"#,
            r#"{"method":"GET","url":"https://name:secret@www.reddit.com/check"}"#,
            r#"{"method":"GET","url":"ftp://www.reddit.com/check"}"#,
            r#"{"method":"GE T","url":"https://www.reddit.com/check"}"#,
            "not json",
        ] {
            assert!(
                solve_with(&step(json), &page(), "<script></script>")
                    .await
                    .is_err(),
                "{json}"
            );
        }
    }

    #[tokio::test]
    async fn reports_a_solver_that_fails() {
        let error = solve_with(&script("failing", "cat >/dev/null\nexit 3"), &page(), "")
            .await
            .err()
            .unwrap();
        assert_eq!(error.code, "CHALLENGE_FAILED");
        let missing = std::env::temp_dir().join("sp-searchc-missing-challenge");
        let error = solve_with(&missing, &page(), "").await.err().unwrap();
        assert_eq!(error.code, "CHALLENGE_UNAVAILABLE");
    }
}
