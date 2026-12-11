use rustix::fs::{Mode, OFlags, ResolveFlags, openat2};
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::Read,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path},
};

const MAX_FILE: u64 = 524_288;
const MAX_DIR: usize = 1024;
const MAX_SCAN: u64 = 4 * MAX_FILE;
pub const TOOLS: &[(&str, &str, bool)] = &[
    ("read_file", "Read a UTF-8 file within the project", false),
    (
        "list_directory",
        "List visible entries in a project directory",
        false,
    ),
    (
        "search_files",
        "Find a literal in visible files under a project directory",
        true,
    ),
];

pub fn root(path: &Path, device: u64, inode: u64) -> anyhow::Result<File> {
    anyhow::ensure!(path.is_absolute(), "project root must be absolute");
    let fd = openat2(
        rustix::fs::CWD,
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )?;
    let file = File::from(fd);
    let metadata = file.metadata()?;
    anyhow::ensure!(
        metadata.dev() == device && metadata.ino() == inode,
        "project root identity changed"
    );
    Ok(file)
}

fn visible(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    !(name.starts_with('.')
        || name.contains(".env")
        || name.ends_with(".pem")
        || name.ends_with(".key")
        || name.chars().any(char::is_control))
}

fn open(root: &File, path: &str) -> Result<File, &'static str> {
    let component_ok = |component| match component {
        Component::CurDir => true,
        Component::Normal(name) => name.to_str().is_some_and(visible),
        _ => false,
    };
    let valid = path == "."
        || (!path.is_empty()
            && path.len() <= 4096
            && Path::new(path).components().all(component_ok));
    if !valid {
        return Err("PATH_DENIED");
    }
    let flags = OFlags::PATH | OFlags::CLOEXEC;
    let scope = ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV;
    openat2(root, path, flags, Mode::empty(), scope)
        .map(File::from)
        .map_err(|_| "PATH_UNAVAILABLE")
}

fn read(root: &File, path: &str, maximum: u64) -> Result<String, &'static str> {
    let (file, length) = readable(root, path, maximum)?;
    read_content(file, length)
}

fn readable(root: &File, path: &str, maximum: u64) -> Result<(File, u64), &'static str> {
    let file = open(root, path)?;
    let metadata = file.metadata().map_err(|_| "PATH_UNAVAILABLE")?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err("PATH_DENIED");
    }
    if metadata.len() > maximum {
        return Err("FILE_LIMIT");
    }
    Ok((file, metadata.len()))
}

fn read_content(file: File, maximum: u64) -> Result<String, &'static str> {
    let mut content = OpenOptions::new()
        .read(true)
        .custom_flags(OFlags::NONBLOCK.bits() as i32)
        .open(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| "READ_FAILED")?;
    let mut bytes = Vec::new();
    (&mut content)
        .take(maximum + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "READ_FAILED")?;
    if bytes.len() as u64 > maximum {
        return Err("FILE_LIMIT");
    }
    String::from_utf8(bytes).map_err(|_| "FILE_ENCODING")
}

fn entries(root: &File, path: &str) -> Result<(Vec<(String, bool)>, bool), &'static str> {
    let file = open(root, path)?;
    if !file.metadata().map_err(|_| "PATH_UNAVAILABLE")?.is_dir() {
        return Err("PATH_NOT_DIRECTORY");
    }
    let entries = std::fs::read_dir(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| "READ_FAILED")?;
    let mut entries = entries;
    let mut found = entries
        .by_ref()
        .take(MAX_DIR)
        .filter_map(|entry| entry.ok().and_then(visible_entry))
        .collect::<Vec<_>>();
    found.sort_unstable();
    Ok((found, entries.next().is_some()))
}

fn visible_entry(entry: std::fs::DirEntry) -> Option<(String, bool)> {
    let name = entry.file_name().into_string().ok()?;
    let kind = entry.file_type().ok()?;
    (visible(&name) && (kind.is_file() || kind.is_dir())).then_some((name, kind.is_dir()))
}

pub fn invoke(root: &File, name: &str, args: &Value) -> Result<Value, &'static str> {
    if !valid_args(name, args) {
        return Err("INVALID_ARGUMENTS");
    }
    let path = args.get("path").and_then(Value::as_str).unwrap_or(".");
    match name {
        "read_file" => Ok(json!({"text": read(root, path, MAX_FILE)?})),
        "list_directory" => {
            let (entries, truncated) = entries(root, path)?;
            Ok(
                json!({"entries": entries.into_iter().map(|(name, directory)| json!({"name":name,"directory":directory})).collect::<Vec<_>>(), "truncated":truncated}),
            )
        }
        "search_files" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .filter(|q| !q.is_empty() && q.len() <= 256)
                .ok_or("INVALID_ARGUMENTS")?;
            search(root, path, query)
        }
        _ => Err("TOOL_NOT_FOUND"),
    }
}

fn valid_args(name: &str, args: &Value) -> bool {
    if args.is_null() {
        return name == "list_directory";
    }
    let Some(args) = args.as_object() else {
        return false;
    };
    args.iter().all(|(key, value)| {
        value.is_string() && (key == "path" || name == "search_files" && key == "query")
    }) && (name != "read_file" || args.contains_key("path"))
}

fn search(root: &File, path: &str, query: &str) -> Result<Value, &'static str> {
    let (items, mut truncated) = entries(root, path)?;
    let mut matches = Vec::new();
    let mut bytes = MAX_SCAN;
    for (name, directory) in items {
        if directory {
            continue;
        }
        if bytes == 0 || matches.len() >= 100 {
            truncated = true;
            break;
        }
        let path = format!("{path}/{name}");
        let Ok((file, size)) = readable(root, &path, bytes.min(MAX_FILE)) else {
            truncated = true;
            continue;
        };
        bytes = bytes.saturating_sub(size + 1);
        let Ok(text) = read_content(file, size) else {
            truncated = true;
            continue;
        };
        for (line, content) in text
            .lines()
            .enumerate()
            .filter(|(_, content)| content.contains(query))
        {
            if matches.len() >= 100 {
                truncated = true;
                break;
            }
            matches.push(json!({"path":path,"line":line+1,"text":content.chars().take(500).collect::<String>()}));
        }
    }
    Ok(json!({"matches":matches,"truncated":truncated}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn pinned_root_does_not_follow_links_or_read_private_entries() -> anyhow::Result<()> {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir)?;
        let result = verify(&dir);
        fs::remove_dir_all(dir)?;
        result
    }

    fn verify(dir: &Path) -> anyhow::Result<()> {
        fs::write(dir.join("visible.txt"), "content")?;
        fs::write(dir.join(".env"), "secret")?;
        fs::hard_link(dir.join(".env"), dir.join("hard.txt"))?;
        symlink(dir.join(".env"), dir.join("linked.txt"))?;
        let meta = dir.metadata()?;
        let file = root(dir, meta.dev(), meta.ino())?;
        assert_eq!(
            search(&file, ".", "content").unwrap()["matches"][0]["text"],
            "content"
        );
        assert_eq!(
            read(&file, "visible.txt", MAX_FILE),
            Ok("content".to_owned())
        );
        assert_eq!(read(&file, ".env", MAX_FILE), Err("PATH_DENIED"));
        assert_eq!(read(&file, "linked.txt", MAX_FILE), Err("PATH_UNAVAILABLE"));
        assert_eq!(read(&file, "hard.txt", MAX_FILE), Err("PATH_DENIED"));
        assert_eq!(read(&file, "../.env", MAX_FILE), Err("PATH_DENIED"));
        assert!(
            !entries(&file, ".")
                .unwrap()
                .0
                .iter()
                .any(|(name, _)| name == ".env")
        );
        assert!(root(dir, meta.dev(), 0).is_err());
        Ok(())
    }
}
