use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, BufReader, Read, Seek, Write},
    path::Path,
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::{NamedTempFile, TempDir};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::db::{self, AppState, Db};

pub(crate) const MAX_ARCHIVE_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
const VERSION: u32 = 4;
const FORMAT: &str = "cairn-full-backup";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Kind {
    Daily,
    Manual,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    version: u32,
    app_version: String,
    exported_at: i64,
    backup_kind: Kind,
    state: Entry,
    files: BTreeMap<String, Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    bytes: u64,
    sha256: String,
}

fn state_paths(state: &AppState) -> impl Iterator<Item = &str> {
    state
        .attachments
        .iter()
        .filter_map(|record| record.get("relativePath")?.as_str())
        .filter(|path| {
            !["data:", "http://", "https://"]
                .iter()
                .any(|prefix| path.starts_with(prefix))
        })
        .chain(
            state
                .chart_imports
                .iter()
                .filter_map(|record| record.get("sourcePath")?.as_str())
                .filter(|path| !path.is_empty()),
        )
}

fn asset_path(path: &str) -> Result<&Path, String> {
    if !path.starts_with("attachments/")
        || path.split('/').any(|part| {
            part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':', '\0'])
        })
    {
        return Err("备份包含无效的附件路径。".into());
    }
    Ok(Path::new(path))
}

fn copy_hashed(mut input: impl Read, mut output: impl Write, limit: u64) -> Result<Entry, String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut bytes = 0;
    loop {
        let size = input.read(&mut buffer).map_err(io_error)?;
        if size == 0 {
            break;
        }
        bytes += size as u64;
        if bytes > limit {
            return Err("备份文件大小超出限制或与元信息不符。".into());
        }
        hasher.update(&buffer[..size]);
        output.write_all(&buffer[..size]).map_err(io_error)?;
    }
    Ok(Entry {
        bytes,
        sha256: format!("{:x}", hasher.finalize()),
    })
}

fn io_error(err: io::Error) -> String {
    format!("无法读写备份文件（{err}）。")
}

fn zip_error(err: zip::result::ZipError) -> String {
    format!("无法读取或写入完整备份（{err}）。")
}

fn has_user_data(state: &AppState) -> bool {
    [
        &state.accounts,
        &state.periods,
        &state.trades,
        &state.symbols,
        &state.notes,
        &state.tag_defs,
        &state.cases,
        &state.case_cards,
        &state.case_bindings,
        &state.case_tag_defs,
        &state.import_batches,
        &state.attachments,
        &state.chart_imports,
        &state.chart_candles,
    ]
    .into_iter()
    .any(|items| !items.is_empty())
}

pub(crate) fn build(base: &Path, db: &Db, kind: Kind) -> Result<Option<NamedTempFile>, String> {
    let state = {
        let conn = db.conn()?;
        db::read_state(&conn)?
    };
    if kind == Kind::Daily && !has_user_data(&state) {
        return Ok(None);
    }
    let backup_dir = base.join("backups");
    fs::create_dir_all(&backup_dir).map_err(io_error)?;
    let mut output = NamedTempFile::new_in(&backup_dir).map_err(io_error)?;
    let mut snapshot = tempfile::tempfile_in(&backup_dir).map_err(io_error)?;
    {
        let mut writer = io::BufWriter::new(&mut snapshot);
        serde_json::to_writer(&mut writer, &state).map_err(|err| err.to_string())?;
        writer.flush().map_err(io_error)?;
    }
    snapshot.rewind().map_err(io_error)?;

    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(true);
    let mut archive = ZipWriter::new(output.as_file_mut());
    archive
        .start_file("state.json", options)
        .map_err(zip_error)?;
    let state_entry = copy_hashed(snapshot, &mut archive, MAX_ARCHIVE_BYTES)?;
    let mut remaining = MAX_ARCHIVE_BYTES - state_entry.bytes;

    let canonical_attachments = base.canonicalize().map_err(io_error)?.join("attachments");
    let paths: BTreeSet<&str> = state_paths(&state).collect();
    let mut files = BTreeMap::new();
    for (index, path) in paths.into_iter().enumerate() {
        let file = base.join(asset_path(path)?);
        let canonical = file
            .canonicalize()
            .map_err(|_| format!("找不到附件或行情源文件「{path}」，无法创建完整备份。"))?;
        if !canonical.starts_with(&canonical_attachments) || !canonical.is_file() {
            return Err(format!("附件或行情源文件「{path}」无法读取。"));
        }
        archive
            .start_file(format!("files/{index}"), options)
            .map_err(zip_error)?;
        let entry = copy_hashed(
            File::open(canonical).map_err(io_error)?,
            &mut archive,
            remaining,
        )?;
        remaining -= entry.bytes;
        files.insert(path.to_string(), entry);
    }

    let manifest = Manifest {
        format: FORMAT.into(),
        version: VERSION,
        app_version: env!("CARGO_PKG_VERSION").into(),
        exported_at: Utc::now().timestamp_millis(),
        backup_kind: kind,
        state: state_entry,
        files,
    };
    let metadata = serde_json::to_vec(&manifest).map_err(|err| err.to_string())?;
    if metadata.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("备份元信息超出大小限制。".into());
    }
    archive
        .start_file("manifest.json", options)
        .map_err(zip_error)?;
    archive.write_all(&metadata).map_err(io_error)?;
    archive.finish().map_err(zip_error)?;
    if output.as_file().metadata().map_err(io_error)?.len() > MAX_ARCHIVE_BYTES {
        return Err("备份文件超出大小限制。".into());
    }
    Ok(Some(output))
}

fn extract_entry(
    archive: &mut ZipArchive<File>,
    name: &str,
    entry: &Entry,
    target: &mut File,
) -> Result<(), String> {
    let file = archive.by_name(name).map_err(zip_error)?;
    if file.is_dir()
        || file.compression() != CompressionMethod::Stored
        || file.size() != entry.bytes
        || file.compressed_size() != entry.bytes
    {
        return Err("备份文件与元信息不符。".into());
    }
    let found = copy_hashed(file, &mut *target, entry.bytes)?;
    if found.bytes != entry.bytes || found.sha256 != entry.sha256 {
        return Err("备份完整性校验失败。".into());
    }
    target.rewind().map_err(io_error)
}

fn decode(file: File, expected_kind: Kind, staging: &Path) -> Result<(AppState, Manifest), String> {
    if file.metadata().map_err(io_error)?.len() > MAX_ARCHIVE_BYTES {
        return Err("备份文件超出大小限制。".into());
    }
    let mut archive = ZipArchive::new(file).map_err(zip_error)?;
    let metadata = {
        let file = archive.by_name("manifest.json").map_err(zip_error)?;
        if file.size() > MAX_MANIFEST_BYTES || file.compression() != CompressionMethod::Stored {
            return Err("备份元信息格式不正确。".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_MANIFEST_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err("备份元信息超出大小限制。".into());
        }
        bytes
    };
    #[derive(Deserialize)]
    struct Header {
        format: String,
        version: u32,
    }
    let header: Header = serde_json::from_slice(&metadata).map_err(|_| "备份元信息格式不正确。")?;
    if header.format != FORMAT || header.version != VERSION {
        return Err(format!(
            "当前 Cairn 不支持此备份格式（版本 {}）。",
            header.version
        ));
    }
    let manifest: Manifest =
        serde_json::from_slice(&metadata).map_err(|_| "备份元信息格式不正确。")?;
    if manifest.backup_kind != expected_kind || archive.len() != manifest.files.len() + 2 {
        return Err("备份清单与文件不符。".into());
    }

    let mut remaining = MAX_ARCHIVE_BYTES
        .checked_sub(manifest.state.bytes)
        .ok_or("备份文件超出大小限制。")?;
    let mut snapshot = tempfile::tempfile_in(staging).map_err(io_error)?;
    extract_entry(&mut archive, "state.json", &manifest.state, &mut snapshot)?;
    let state: AppState =
        serde_json::from_reader(BufReader::new(snapshot)).map_err(|_| "备份数据格式不正确。")?;
    if state_paths(&state).collect::<BTreeSet<_>>()
        != manifest.files.keys().map(String::as_str).collect()
    {
        return Err("备份缺少数据引用的附件或行情源文件。".into());
    }
    for (index, (path, entry)) in manifest.files.iter().enumerate() {
        asset_path(path)?;
        remaining = remaining
            .checked_sub(entry.bytes)
            .ok_or("备份文件超出大小限制。")?;
        let mut target = File::create(staging.join(index.to_string())).map_err(io_error)?;
        extract_entry(&mut archive, &format!("files/{index}"), entry, &mut target)?;
        target.sync_all().map_err(io_error)?;
    }
    Ok((state, manifest))
}

fn installed_path(path: &str, digest: &str) -> String {
    let extension = Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| ext.len() <= 16 && ext.bytes().all(|byte| byte.is_ascii_alphanumeric()))
        .unwrap_or("bin");
    format!("attachments/restored/{digest}.{extension}")
}

fn install_files(
    base: &Path,
    staging: &Path,
    state: &mut AppState,
    manifest: &Manifest,
) -> Result<(), String> {
    if manifest.files.is_empty() {
        return Ok(());
    }
    let target_dir = base.join("attachments").join("restored");
    fs::create_dir_all(&target_dir).map_err(io_error)?;
    if target_dir.canonicalize().map_err(io_error)?
        != base
            .canonicalize()
            .map_err(io_error)?
            .join("attachments")
            .join("restored")
    {
        return Err("附件目录指向了其他位置。".into());
    }
    let mut paths = BTreeMap::new();
    for (index, (path, entry)) in manifest.files.iter().enumerate() {
        let relative = installed_path(path, &entry.sha256);
        let destination = base.join(&relative);
        match fs::hard_link(staging.join(index.to_string()), &destination) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&destination)
                    .map_err(io_error)?
                    .is_file()
                {
                    return Err("已存在的附件无法校验。".into());
                }
                let found = copy_hashed(
                    File::open(&destination).map_err(io_error)?,
                    io::sink(),
                    entry.bytes,
                )?;
                if found.bytes != entry.bytes || found.sha256 != entry.sha256 {
                    return Err("已存在的附件未通过完整性校验。".into());
                }
            }
            Err(err) => return Err(io_error(err)),
        }
        paths.insert(path.as_str(), relative);
    }
    for (records, field) in [
        (&mut state.attachments, "relativePath"),
        (&mut state.chart_imports, "sourcePath"),
    ] {
        for record in records {
            if let Some(replacement) = record
                .get(field)
                .and_then(Value::as_str)
                .and_then(|path| paths.get(path))
            {
                record[field] = Value::String(replacement.clone());
            }
        }
    }
    Ok(())
}

pub(crate) fn restore(
    base: &Path,
    db: &Db,
    file: File,
    kind: Kind,
    expected_changes: u64,
) -> Result<(), String> {
    let backup_dir = base.join("backups");
    let staging = TempDir::new_in(&backup_dir).map_err(io_error)?;
    let (mut state, manifest) = decode(file, kind, staging.path())?;
    install_files(base, staging.path(), &mut state, &manifest)?;

    // Files are installed without replacing existing bytes. The recovery snapshot keeps
    // its original paths, and the database transaction is the final publication step.
    let mut conn = db.conn()?;
    if conn.total_changes() != expected_changes {
        return Err("下载期间本机数据有更新，请重新确认后恢复。".into());
    }
    let original = db::read_state(&conn)?;
    let recovery = backup_dir.join(format!(
        "cairn-before-webdav-restore-{}.json",
        Utc::now().timestamp_millis()
    ));
    db::write_backup_state(recovery, "pre-webdav-restore", original)?;
    db::replace_state(&mut conn, state)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    fn database() -> Db {
        let conn = Connection::open_in_memory().unwrap();
        db::migrate(&conn).unwrap();
        Db::from_conn(conn)
    }

    #[test]
    fn full_backup_restores_assets_and_keeps_the_previous_snapshot() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let source_db = database();
        let destination_db = database();
        let image = "attachments/note/image.png";
        let chart = "attachments/chart-data/source.csv";
        for (path, bytes) in [(image, b"image".as_slice()), (chart, b"price,volume")] {
            let path = source.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
        db::save_record(&source_db, "notes", "n1", json!({"id": "n1"})).unwrap();
        db::save_record(
            &source_db,
            "attachments",
            "a1",
            json!({
                "id": "a1", "ownerType": "note", "ownerId": "n1",
                "kind": "note-image", "relativePath": image
            }),
        )
        .unwrap();
        db::save_record(
            &source_db,
            "chartImports",
            "c1",
            json!({
                "id": "c1", "symbolId": "ES", "timeframe": "1m",
                "status": "parsed", "sourcePath": chart
            }),
        )
        .unwrap();
        db::save_record(
            &destination_db,
            "notes",
            "original",
            json!({"id": "original"}),
        )
        .unwrap();
        fs::create_dir_all(destination.path().join("backups")).unwrap();
        let file = build(source.path(), &source_db, Kind::Manual)
            .unwrap()
            .unwrap();
        let baseline = destination_db.conn().unwrap().total_changes();
        restore(
            destination.path(),
            &destination_db,
            file.reopen().unwrap(),
            Kind::Manual,
            baseline,
        )
        .unwrap();

        let state = db::read_state(&destination_db.conn().unwrap()).unwrap();
        assert_eq!(state.notes[0]["id"], "n1");
        let restored_image = state.attachments[0]["relativePath"].as_str().unwrap();
        let restored_chart = state.chart_imports[0]["sourcePath"].as_str().unwrap();
        assert_eq!(
            fs::read(destination.path().join(restored_image)).unwrap(),
            b"image"
        );
        assert_eq!(
            fs::read(destination.path().join(restored_chart)).unwrap(),
            b"price,volume"
        );

        let recovery = fs::read_dir(destination.path().join("backups"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let state: Value = serde_json::from_slice(&fs::read(recovery).unwrap()).unwrap();
        assert_eq!(state["state"]["notes"][0]["id"], "original");
    }

    #[test]
    fn restore_rejects_corruption_and_a_stale_local_revision() {
        let profile = tempfile::tempdir().unwrap();
        let db = database();
        assert!(build(profile.path(), &db, Kind::Daily).unwrap().is_none());
        db::save_record(&db, "notes", "n1", json!({"id": "n1"})).unwrap();
        let file = build(profile.path(), &db, Kind::Manual).unwrap().unwrap();
        let baseline = db.conn().unwrap().total_changes();
        db::save_record(&db, "notes", "n2", json!({"id": "n2"})).unwrap();
        let error = restore(
            profile.path(),
            &db,
            file.reopen().unwrap(),
            Kind::Manual,
            baseline,
        )
        .unwrap_err();
        assert!(error.contains("本机数据有更新"));

        let mut corrupted = fs::read(file.path()).unwrap();
        let position = corrupted
            .windows(5)
            .position(|bytes| bytes == b"\"n1\"}")
            .unwrap();
        corrupted[position + 2] = b'9';
        let damaged = NamedTempFile::new_in(profile.path()).unwrap();
        fs::write(damaged.path(), corrupted).unwrap();
        let baseline = db.conn().unwrap().total_changes();
        assert!(restore(
            profile.path(),
            &db,
            damaged.reopen().unwrap(),
            Kind::Manual,
            baseline
        )
        .is_err());
        assert_eq!(db::read_state(&db.conn().unwrap()).unwrap().notes.len(), 2);
    }
}
