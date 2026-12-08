use std::{
    collections::BTreeMap,
    fs,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use chrono::{DateTime, Days, NaiveDate, Utc};
use quick_xml::{
    events::Event,
    name::{Namespace, ResolveResult},
    NsReader,
};
use reqwest::{header, Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tempfile::NamedTempFile;
use tokio::{
    io::AsyncWriteExt,
    sync::{Mutex as AsyncMutex, Notify},
};
use tokio_util::io::ReaderStream;

use crate::{
    ai,
    backup::{self, Kind, MAX_ARCHIVE_BYTES},
    db::Db,
    paths,
};

const COLLECTION: &str = "cairn-backups/";
const SUFFIX: &str = "-v4.cairn-backup";
const KEEP_DAILY: usize = 5;
const MAX_LIST_BYTES: u64 = 8 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const RETRY: Duration = Duration::from_secs(15 * 60);
const HOURLY: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    endpoint: String,
    username: String,
    password: String,
    automatic: bool,
    #[serde(default)]
    direct: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsInput {
    endpoint: String,
    username: String,
    password: Option<String>,
    automatic: bool,
    direct: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoStatus {
    checked_at: Option<i64>,
    message: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsView {
    endpoint: String,
    username: String,
    configured: bool,
    automatic: bool,
    direct: bool,
    status: AutoStatus,
}

#[derive(Default)]
pub(crate) struct WebDav {
    operation: AsyncMutex<()>,
    status: Mutex<AutoStatus>,
    schedule: Notify,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupItem {
    id: String,
    kind: Kind,
    day: NaiveDate,
    uploaded_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadOutcome {
    backup: BackupItem,
    cleanup_error: Option<String>,
}

fn settings_path(base: &Path) -> PathBuf {
    base.join("webdav-settings.json")
}

fn load_settings(base: &Path) -> Result<Option<Settings>, String> {
    match fs::read(settings_path(base)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| "WebDAV 设置文件无法读取，请重新配置。".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取 WebDAV 设置。".into()),
    }
}

fn write_settings(base: &Path, settings: &Settings) -> Result<(), String> {
    let write_error = |_| "无法保存 WebDAV 设置。".to_string();
    let mut file = NamedTempFile::new_in(base).map_err(write_error)?;
    {
        let mut writer = BufWriter::new(file.as_file_mut());
        serde_json::to_writer(&mut writer, settings).map_err(|_| "无法保存 WebDAV 设置。")?;
        writer.flush().map_err(write_error)?;
    }
    file.as_file().sync_all().map_err(write_error)?;
    file.persist(settings_path(base))
        .map_err(|_| "无法保存 WebDAV 设置。")?;
    Ok(())
}

fn endpoint(value: &str) -> Result<Url, String> {
    let mut url = Url::parse(value.trim()).map_err(|_| "请输入完整的 HTTPS WebDAV 地址。")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请输入不含账号、密码或查询参数的 HTTPS WebDAV 地址。".into());
    }
    if !url.path().ends_with('/') {
        url.path_segments_mut()
            .map_err(|_| "WebDAV 地址无效。")?
            .push("");
    }
    Ok(url)
}

fn settings_required(base: &Path) -> Result<Settings, String> {
    load_settings(base)?.ok_or_else(|| "请先保存 WebDAV 设置。".into())
}

struct Remote {
    settings: Settings,
    directory: Url,
    client: Client,
}

fn network_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "WebDAV 连接或传输超时，请重试。".into()
    } else if err.is_connect() {
        "无法连接 WebDAV，请检查地址、网络和证书。".into()
    } else {
        "WebDAV 请求中断，请重试。".into()
    }
}

fn status_error(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            "WebDAV 拒绝访问，请检查账号、密码和目录权限。".into()
        }
        StatusCode::NOT_FOUND => "WebDAV 文件或目录不存在，请刷新列表并检查地址。".into(),
        _ if status.is_redirection() => "WebDAV 地址发生跳转，请填写服务的最终 HTTPS 地址。".into(),
        _ => format!(
            "WebDAV 操作失败（HTTP {}），请检查服务状态和目录权限。",
            status.as_u16()
        ),
    }
}

fn nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "无法生成备份编号。")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn valid_nonce(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn backup_item(name: &str) -> Option<BackupItem> {
    let stem = name.strip_suffix(SUFFIX)?;
    let (kind, day, uploaded_at) = if let Some(value) = stem.strip_prefix("cairn-daily-") {
        let day = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()?;
        if day.format("%Y-%m-%d").to_string() != value {
            return None;
        }
        (Kind::Daily, day, None)
    } else {
        let (stamp, token) = stem.strip_prefix("cairn-manual-")?.split_once('-')?;
        let millis: i64 = stamp.parse().ok()?;
        if millis.to_string() != stamp || !valid_nonce(token) {
            return None;
        }
        let now = DateTime::from_timestamp_millis(millis)?;
        (Kind::Manual, now.date_naive(), Some(millis))
    };
    Some(BackupItem {
        id: name.into(),
        kind,
        day,
        uploaded_at,
    })
}

fn temp_stamp(name: &str) -> Option<i64> {
    let (stamp, token) = name
        .strip_prefix("cairn-upload-")?
        .strip_suffix(".part")?
        .split_once('-')?;
    let millis: i64 = stamp.parse().ok()?;
    (millis.to_string() == stamp && valid_nonce(token)).then_some(millis)
}

#[derive(Default)]
struct Listing {
    backups: Vec<BackupItem>,
    incomplete: Vec<String>,
}

fn listing(directory: &Url, body: &[u8]) -> Result<Listing, String> {
    let malformed = || "WebDAV 返回的备份列表格式不正确。".to_string();
    let mut reader = NsReader::from_reader(body);
    reader.config_mut().expand_empty_elements = true;
    let mut depth = 0;
    let mut root_seen = false;
    let mut in_response = false;
    let mut in_href = false;
    let mut href = String::new();
    let mut is_collection = false;
    let mut names = BTreeMap::new();
    loop {
        let (ns, event) = reader.read_resolved_event().map_err(|_| malformed())?;
        let dav = ns == ResolveResult::Bound(Namespace(b"DAV:"));
        match event {
            Event::Start(tag) => {
                depth += 1;
                let local_name = tag.local_name();
                let name = local_name.as_ref();
                if depth == 1 {
                    if root_seen || !dav || name != b"multistatus" {
                        return Err(malformed());
                    }
                    root_seen = true;
                }
                if depth == 2 {
                    in_response = dav && name == b"response";
                    is_collection = false;
                    href.clear();
                } else if depth == 3 && in_response && dav && name == b"href" {
                    in_href = true;
                    href.clear();
                } else if in_href {
                    return Err(malformed());
                } else if in_response && dav && name == b"collection" {
                    is_collection = true;
                }
            }
            Event::Text(content) if in_href => {
                href.push_str(&content.decode().map_err(|_| malformed())?);
            }
            Event::CData(content) if in_href => {
                href.push_str(&content.decode().map_err(|_| malformed())?);
            }
            Event::GeneralRef(reference) if in_href => {
                let name = reference.decode().map_err(|_| malformed())?;
                if let Some(ch) = reference.resolve_char_ref().map_err(|_| malformed())? {
                    href.push(ch);
                } else {
                    href.push_str(
                        quick_xml::escape::resolve_predefined_entity(&name)
                            .ok_or_else(malformed)?,
                    );
                }
            }
            Event::End(_) => {
                if depth == 3 {
                    in_href = false;
                }
                if depth == 2 && in_response && !is_collection && !href.trim().is_empty() {
                    let url = directory.join(href.trim()).map_err(|_| malformed())?;
                    if url.origin() == directory.origin()
                        && url.query().is_none()
                        && url.fragment().is_none()
                    {
                        if let Some(name) = url.path().strip_prefix(directory.path()) {
                            if !name.contains('/') {
                                names.insert(name.to_string(), backup_item(name));
                            }
                        }
                    }
                }
                depth -= 1;
            }
            Event::DocType(_) => return Err(malformed()),
            Event::Eof if depth == 0 && root_seen => break,
            Event::Eof => return Err(malformed()),
            _ => {}
        }
    }
    let mut result = Listing::default();
    for (name, item) in names {
        if let Some(item) = item {
            result.backups.push(item);
        } else if temp_stamp(&name).is_some() {
            result.incomplete.push(name);
        }
    }
    result
        .backups
        .sort_by(|a, b| (b.day, b.uploaded_at, &b.id).cmp(&(a.day, a.uploaded_at, &a.id)));
    Ok(result)
}

async fn send(request: RequestBuilder) -> Result<Response, String> {
    request.send().await.map_err(network_error)
}

impl Remote {
    fn new(settings: Settings) -> Result<Self, String> {
        let directory = endpoint(&settings.endpoint)?
            .join(COLLECTION)
            .map_err(|_| "WebDAV 地址无效。")?;
        let builder = if settings.direct {
            Client::builder().no_proxy()
        } else {
            ai::http_client()
        };
        let client = builder
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(network_error)?;
        Ok(Self {
            settings,
            directory,
            client,
        })
    }

    fn request(&self, method: &str, url: Url) -> RequestBuilder {
        self.client
            .request(
                Method::from_bytes(method.as_bytes()).expect("constant HTTP method"),
                url,
            )
            .basic_auth(&self.settings.username, Some(&self.settings.password))
    }

    fn resource(&self, name: &str) -> Url {
        let mut url = self.directory.clone();
        url.path_segments_mut()
            .expect("HTTPS URL")
            .pop_if_empty()
            .push(name);
        url
    }

    fn propfind(&self) -> RequestBuilder {
        self.request("PROPFIND", self.directory.clone())
            .header("Depth", "1")
            .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(r#"<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#)
    }

    async fn list(&self) -> Result<Listing, String> {
        let mut response = send(self.propfind()).await?;
        if response.status() == StatusCode::NOT_FOUND {
            let created = send(self.request("MKCOL", self.directory.clone())).await?;
            if !matches!(
                created.status(),
                StatusCode::CREATED | StatusCode::METHOD_NOT_ALLOWED
            ) {
                return Err(status_error(created.status()));
            }
            response = send(self.propfind()).await?;
        }
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(status_error(response.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            if body.len() as u64 + chunk.len() as u64 > MAX_LIST_BYTES {
                return Err("WebDAV 备份列表超出大小限制。".into());
            }
            body.extend_from_slice(&chunk);
        }
        listing(&self.directory, &body)
    }

    async fn remove(&self, name: &str) -> Result<(), String> {
        let response = send(self.request("DELETE", self.resource(name))).await?;
        match response.status() {
            StatusCode::NO_CONTENT | StatusCode::OK | StatusCode::NOT_FOUND => Ok(()),
            status => Err(status_error(status)),
        }
    }

    async fn publish(&self, item: &BackupItem, file: NamedTempFile) -> Result<(), String> {
        let temp = format!(
            "cairn-upload-{}-{}.part",
            Utc::now().timestamp_millis(),
            nonce()?
        );
        let temp_url = self.resource(&temp);
        let length = file
            .as_file()
            .metadata()
            .map_err(|_| "无法读取待上传的备份。")?
            .len();
        let input = tokio::fs::File::from_std(file.reopen().map_err(|_| "无法读取待上传的备份。")?);
        let uploaded = send(
            self.request("PUT", temp_url.clone())
                .header(header::CONTENT_LENGTH, length)
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::IF_NONE_MATCH, "*")
                .body(reqwest::Body::wrap_stream(ReaderStream::new(input))),
        )
        .await;
        match uploaded {
            Ok(response) if response.status() == StatusCode::CREATED => {}
            Ok(response) => return Err(status_error(response.status())),
            Err(error) => {
                let _ = self.remove(&temp).await;
                return Err(error);
            }
        }
        let result = async {
            let response = send(
                self.request("MOVE", temp_url)
                    .header("Destination", self.resource(&item.id).as_str())
                    .header("Overwrite", "F"),
            )
            .await?;
            match response.status() {
                StatusCode::CREATED => Ok(true),
                StatusCode::PRECONDITION_FAILED
                    if item.kind == Kind::Daily
                        && self
                            .list()
                            .await?
                            .backups
                            .iter()
                            .any(|other| other.id == item.id) =>
                {
                    Ok(false)
                }
                status => Err(status_error(status)),
            }
        }
        .await;
        if !matches!(result, Ok(true)) {
            let _ = self.remove(&temp).await;
        }
        result.map(|_| ())
    }

    async fn download(&self, item: &BackupItem, base: &Path) -> Result<NamedTempFile, String> {
        let mut response = send(self.request("GET", self.resource(&item.id))).await?;
        if response.status() != StatusCode::OK {
            return Err(status_error(response.status()));
        }
        let len = response.content_length();
        if len.is_some_and(|len| len > MAX_ARCHIVE_BYTES) {
            return Err("备份文件超出大小限制。".into());
        }
        let dir = base.join("backups");
        fs::create_dir_all(&dir).map_err(|_| "无法创建本地备份目录。")?;
        let file = NamedTempFile::new_in(dir).map_err(|_| "无法创建本地备份文件。")?;
        let mut output =
            tokio::fs::File::from_std(file.reopen().map_err(|_| "无法写入备份文件。")?);
        let mut written = 0;
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            written += chunk.len() as u64;
            if written > MAX_ARCHIVE_BYTES {
                return Err("备份文件超出大小限制。".into());
            }
            output
                .write_all(&chunk)
                .await
                .map_err(|_| "无法写入备份文件，请检查磁盘空间。")?;
        }
        output.flush().await.map_err(|_| "无法写入备份文件。")?;
        if len.is_some_and(|len| len != written) {
            return Err("备份下载不完整，请重试。".into());
        }
        Ok(file)
    }

    async fn prune(&self, listed: Listing, now: DateTime<Utc>) -> Result<(), String> {
        let first_expired = now
            .checked_sub_days(Days::new(2))
            .unwrap()
            .timestamp_millis();
        let expired_daily = listed
            .backups
            .into_iter()
            .filter(|item| item.kind == Kind::Daily && item.day <= now.date_naive())
            .skip(KEEP_DAILY)
            .map(|item| item.id);
        let expired_temps = listed
            .incomplete
            .into_iter()
            .filter(|name| temp_stamp(name).is_some_and(|date| date < first_expired));
        for name in expired_daily.chain(expired_temps) {
            self.remove(&name).await?;
        }
        Ok(())
    }
}

fn view(settings: Option<Settings>, webdav: &WebDav) -> SettingsView {
    let configured = settings.is_some();
    let status = webdav.status.lock().unwrap().clone();
    let settings = settings.unwrap_or(Settings {
        endpoint: String::new(),
        username: String::new(),
        password: String::new(),
        automatic: false,
        direct: false,
    });
    SettingsView {
        endpoint: settings.endpoint,
        username: settings.username,
        configured,
        automatic: settings.automatic,
        direct: settings.direct,
        status,
    }
}

#[tauri::command]
pub(crate) fn get_webdav_settings(
    app: AppHandle,
    webdav: tauri::State<'_, WebDav>,
) -> Result<SettingsView, String> {
    Ok(view(load_settings(&paths::app_data_dir(&app)?)?, &webdav))
}

#[tauri::command]
pub(crate) async fn save_webdav_settings(
    app: AppHandle,
    input: SettingsInput,
) -> Result<SettingsView, String> {
    let webdav = app.state::<WebDav>();
    let _operation = webdav.operation.lock().await;
    let base = paths::app_data_dir(&app)?;
    let endpoint = endpoint(&input.endpoint)?.to_string();
    let username = input.username.trim().to_string();
    if username.is_empty() || username.contains(':') {
        return Err("请输入有效的 WebDAV 账号。".into());
    }
    let existing = load_settings(&base).ok().flatten();
    let unchanged_account = existing
        .as_ref()
        .is_some_and(|old| old.endpoint == endpoint && old.username == username);
    let password = input
        .password
        .filter(|value| !value.is_empty())
        .or_else(|| {
            existing
                .as_ref()
                .filter(|_| unchanged_account)
                .map(|old| old.password.clone())
        })
        .ok_or("请输入 WebDAV 密码。")?;
    let settings = Settings {
        endpoint,
        username,
        password,
        automatic: input.automatic,
        direct: input.direct,
    };
    if settings.automatic
        || !unchanged_account
        || existing
            .is_some_and(|old| old.password != settings.password || old.direct != settings.direct)
    {
        Remote::new(settings.clone())?.list().await?;
    }
    write_settings(&base, &settings)?;
    *webdav.status.lock().unwrap() = AutoStatus::default();
    webdav.schedule.notify_one();
    Ok(view(Some(settings), &webdav))
}

#[tauri::command]
pub(crate) async fn list_webdav_backups(app: AppHandle) -> Result<Vec<BackupItem>, String> {
    let base = paths::app_data_dir(&app)?;
    Ok(Remote::new(settings_required(&base)?)?
        .list()
        .await?
        .backups)
}

async fn build(
    app: &AppHandle,
    base: PathBuf,
    kind: Kind,
) -> Result<Option<NamedTempFile>, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || backup::build(&base, &app.state::<Db>(), kind))
        .await
        .map_err(|_| "无法生成完整备份。")?
}

#[tauri::command]
pub(crate) async fn upload_webdav_backup(app: AppHandle) -> Result<UploadOutcome, String> {
    let webdav = app.state::<WebDav>();
    let _operation = webdav.operation.lock().await;
    let base = paths::app_data_dir(&app)?;
    let remote = Remote::new(settings_required(&base)?)?;
    remote.list().await?;
    let file = build(&app, base, Kind::Manual)
        .await?
        .ok_or("无法生成完整备份。")?;
    let now = Utc::now();
    let item = backup_item(&format!(
        "cairn-manual-{}-{}{SUFFIX}",
        now.timestamp_millis(),
        nonce()?
    ))
    .ok_or("无法生成备份编号。")?;
    remote.publish(&item, file).await?;
    let cleanup_error = match remote.list().await {
        Ok(list) => remote.prune(list, now).await.err(),
        Err(error) => Some(error),
    };
    Ok(UploadOutcome {
        backup: item,
        cleanup_error,
    })
}

#[tauri::command]
pub(crate) async fn restore_webdav_backup(app: AppHandle, id: String) -> Result<(), String> {
    let item = backup_item(&id).ok_or("备份编号无效。")?;
    let webdav = app.state::<WebDav>();
    let _operation = webdav.operation.lock().await;
    let base = paths::app_data_dir(&app)?;
    let remote = Remote::new(settings_required(&base)?)?;
    let expected_changes = app.state::<Db>().conn()?.total_changes();
    let file = remote.download(&item, &base).await?;
    let restore_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let input = file.reopen().map_err(|_| "无法读取已下载的备份。")?;
        backup::restore(
            &base,
            &restore_app.state::<Db>(),
            input,
            item.kind,
            expected_changes,
        )
    })
    .await
    .map_err(|_| "无法恢复完整备份。")??;
    let _ = app.emit("cairn://data-changed", ());
    Ok(())
}

async fn daily(app: &AppHandle, base: PathBuf, settings: Settings) -> Result<&'static str, String> {
    let remote = Remote::new(settings)?;
    let now = Utc::now();
    let id = format!("cairn-daily-{}{SUFFIX}", now.format("%Y-%m-%d"));
    let item = backup_item(&id).ok_or("无法生成备份编号。")?;
    let mut listed = remote.list().await?;
    let message = if listed.backups.iter().any(|other| other.id == item.id) {
        "今日备份已在云端"
    } else if let Some(file) = build(app, base, Kind::Daily).await? {
        remote.publish(&item, file).await?;
        listed = remote.list().await?;
        "已上传今日备份"
    } else {
        // A fresh installation can look for a remote snapshot without claiming the day.
        return Ok("本机暂无资料，等待首次备份");
    };
    remote.prune(listed, Utc::now()).await?;
    Ok(message)
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let webdav = app.state::<WebDav>();
        let mut interval = Duration::from_secs(60);
        loop {
            let _ = tokio::time::timeout(interval, webdav.schedule.notified()).await;
            let _operation = webdav.operation.lock().await;
            let result = async {
                let base = paths::app_data_dir(&app)?;
                match load_settings(&base)? {
                    Some(settings) if settings.automatic => {
                        daily(&app, base, settings).await.map(Some)
                    }
                    _ => Ok(None),
                }
            }
            .await;
            interval = if result.is_err() { RETRY } else { HOURLY };
            let status = match result {
                Ok(Some(message)) => AutoStatus {
                    checked_at: Some(Utc::now().timestamp_millis()),
                    message: Some(message.into()),
                    error: None,
                },
                Ok(None) => AutoStatus::default(),
                Err(error) => AutoStatus {
                    checked_at: Some(Utc::now().timestamp_millis()),
                    error: Some(error),
                    message: None,
                },
            };
            *webdav.status.lock().unwrap() = status;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiny_http::{Response as MockResponse, Server};

    #[test]
    fn listing_accepts_direct_files_and_filters_collections_and_other_origins() {
        let directory = Url::parse("https://dav.example/dav/cairn-backups/").unwrap();
        let xml = br#"<d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/dav/cairn-backups/cairn-daily-2026-12-04-v4.cairn-backup</d:href></d:response>
          <d:response><d:href>cairn-daily-2026&#45;12-03-v4.cairn-backup</d:href></d:response>
          <d:response><d:href>/dav/cairn-backups/cairn-daily-2026-12-02-v4.cairn-backup</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response><d:href>https://elsewhere.example/dav/cairn-backups/cairn-daily-2026-12-01-v4.cairn-backup</d:href></d:response>
          <d:response><d:href>nested/cairn-daily-2026-11-30-v4.cairn-backup</d:href></d:response>
          <d:response><d:href>cairn-daily-2026-11-29-v5.cairn-backup</d:href></d:response>
        </d:multistatus>"#;
        let listed = listing(&directory, xml).unwrap();
        assert_eq!(listed.backups.len(), 2);
        assert_eq!(listed.backups[0].day.to_string(), "2026-12-04");
        assert_eq!(listed.backups[1].day.to_string(), "2026-12-03");
        assert!(endpoint("https://name:password@dav.example/dav").is_err());
        assert_eq!(endpoint("https://dav.example/dav").unwrap().path(), "/dav/");
    }

    #[test]
    fn upload_race_preserves_the_first_daily_snapshot_and_prunes_only_old_daily_files() {
        let server = Server::http("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.server_addr().to_ip().unwrap());
        let directory = Url::parse(&format!("{origin}/dav/cairn-backups/")).unwrap();
        let item = backup_item("cairn-daily-2026-12-04-v4.cairn-backup").unwrap();
        let newest = item.id.clone();
        let names: Vec<String> = ["12-04", "12-03", "12-02", "12-01", "11-30", "11-29"]
            .iter()
            .map(|day| format!("cairn-daily-2026-{day}{SUFFIX}"))
            .collect();
        let mut xml = String::from(r#"<multistatus xmlns="DAV:">"#);
        for name in names.iter().chain(
            [
                "cairn-manual-1796342400000-00000000000000000000000000000000-v4.cairn-backup"
                    .to_string(),
                "keep-me.txt".to_string(),
            ]
            .iter(),
        ) {
            xml.push_str(&format!("<response><href>{name}</href></response>"));
        }
        xml.push_str("</multistatus>");
        let worker = std::thread::spawn(move || {
            let recv = || {
                server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap()
            };
            let mut put = recv();
            let temp = put.url().to_string();
            assert!(temp.ends_with(".part"));
            assert_eq!(put.method().as_str(), "PUT");
            assert!(put
                .headers()
                .iter()
                .any(|h| h.field.equiv("If-None-Match") && h.value.as_str() == "*"));
            let mut body = String::new();
            put.as_reader().read_to_string(&mut body).unwrap();
            assert_eq!(body, "snapshot");
            put.respond(MockResponse::empty(201)).unwrap();
            let publish = recv();
            assert_eq!(publish.method().as_str(), "MOVE");
            assert_eq!(publish.url(), temp);
            let destination = format!("{origin}/dav/cairn-backups/{newest}");
            assert!(publish
                .headers()
                .iter()
                .any(|h| h.field.equiv("Destination") && h.value.as_str() == destination));
            assert!(publish
                .headers()
                .iter()
                .any(|h| h.field.equiv("Overwrite") && h.value.as_str() == "F"));
            publish.respond(MockResponse::empty(412)).unwrap();
            let list = recv();
            assert_eq!(list.method().as_str(), "PROPFIND");
            list.respond(MockResponse::from_string(xml.clone()).with_status_code(207))
                .unwrap();
            let remove_temp = recv();
            assert_eq!(remove_temp.method().as_str(), "DELETE");
            assert_eq!(remove_temp.url(), temp);
            remove_temp.respond(MockResponse::empty(204)).unwrap();
            let list = recv();
            list.respond(MockResponse::from_string(xml).with_status_code(207))
                .unwrap();
            let remove_oldest = recv();
            assert_eq!(remove_oldest.method().as_str(), "DELETE");
            assert!(remove_oldest.url().ends_with(&names[5]));
            remove_oldest.respond(MockResponse::empty(204)).unwrap();
        });
        tauri::async_runtime::block_on(async {
            let remote = Remote {
                client: Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(5))
                    .build()
                    .unwrap(),
                directory,
                settings: Settings {
                    endpoint: String::new(),
                    username: "user".into(),
                    password: "mock".into(),
                    automatic: true,
                    direct: true,
                },
            };
            let mut file = NamedTempFile::new().unwrap();
            file.write_all(b"snapshot").unwrap();
            remote.publish(&item, file).await.unwrap();
            let listed = remote.list().await.unwrap();
            let now = DateTime::parse_from_rfc3339("2026-12-04T17:00:00Z")
                .unwrap()
                .to_utc();
            remote.prune(listed, now).await.unwrap();
        });
        worker.join().unwrap();
    }
}
