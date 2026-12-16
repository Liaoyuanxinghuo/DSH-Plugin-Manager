//! 官方桌面端（DeepSeek Harness）版本识别与版本回退。
//!
//! 回退思路：官方安装包是 electron-builder NSIS 安装包，新版本/旧版本使用同一套
//! 覆盖安装机制；旧版安装包仍托管在官方 CDN 上（按版本号拼固定地址），
//! 下载/复用缓存后静默安装到原安装目录即可，只替换程序目录，不触碰
//! `%APPDATA%\dsh-desktop` 下的 desktop Profile 数据。

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Emitter;

/// 经过验证的官方 Windows x64 历史版本清单（官方 stable 更新源只公布最新版，没有历史列表）。
/// 顺序无所谓，对外返回时按版本号从新到旧排序；只展示比当前已安装版本更旧的条目。
struct ManifestEntry {
    version: &'static str,
    url: &'static str,
    size: Option<u64>,
}

const DESKTOP_VERSION_MANIFEST: &[ManifestEntry] = &[
    ManifestEntry {
        version: "0.3.0-rc.2",
        url: "https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe",
        size: Some(312_603_688),
    },
    ManifestEntry {
        version: "0.3.0-rc.1",
        url: "https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.1-win-x64.exe",
        size: Some(311_474_648),
    },
    ManifestEntry {
        version: "0.2.2-rc.5",
        url: "https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.2.2-rc.5-win-x64.exe",
        size: Some(299_594_368),
    },
    ManifestEntry {
        version: "0.1.7-rc.2",
        url: "https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.1.7-rc.2-win-x64.exe",
        size: Some(288_245_480),
    },
    ManifestEntry {
        version: "0.1.7-rc.1.20260924.1",
        url: "https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.1.7-rc.1.20260924.1-win-x64.exe",
        size: Some(322_049_488),
    },
];

/// 前端「版本回退」弹窗里的一条可回退版本
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRollbackVersion {
    pub version: String,
    pub url: String,
    pub size: Option<u64>,
    /// 本机更新器缓存或我们已下载的安装包中是否已有该版本
    pub cached: bool,
}

/// 回退进度事件 payload（事件名 desktop-rollback-progress）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackProgress {
    pub stage: String,
    pub message: String,
    pub percent: Option<f64>,
}

// ==================== 版本号比较（semver 风格，支持 -rc.N / 多段预发布） ====================

fn parse_version(v: &str) -> ((u64, u64, u64), Vec<String>) {
    let v = v.trim().trim_start_matches('v');
    let (core, pre) = match v.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (v, None),
    };
    let mut nums = core.split('.').map(|x| x.parse::<u64>().unwrap_or(0));
    let triple = (
        nums.next().unwrap_or(0),
        nums.next().unwrap_or(0),
        nums.next().unwrap_or(0),
    );
    let pre_list = pre
        .map(|p| p.split('.').map(|s| s.to_string()).collect())
        .unwrap_or_default();
    (triple, pre_list)
}

/// 比较两个版本号：a < b 返回 Less
pub fn cmp_versions(a: &str, b: &str) -> Ordering {
    let ((a0, a1, a2), ap) = parse_version(a);
    let ((b0, b1, b2), bp) = parse_version(b);
    match (a0, a1, a2).cmp(&(b0, b1, b2)) {
        Ordering::Equal => {}
        other => return other,
    }
    // 无预发布后缀的正式版 > 同核心号的预发布版
    match (ap.is_empty(), bp.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    for (x, y) in ap.iter().zip(bp.iter()) {
        let xn = x.parse::<u64>();
        let yn = y.parse::<u64>();
        let ord = match (xn, yn) {
            (Ok(nx), Ok(ny)) => nx.cmp(&ny),
            (Ok(_), Err(_)) => Ordering::Less,    // 数字标识 < 字母标识（semver）
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => x.cmp(y),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    ap.len().cmp(&bp.len())
}

// ==================== 安装版本识别 ====================

/// 按 exe 路径 + app.asar 修改时间缓存版本，避免状态轮询（3s/次）反复解析 asar 头
static VERSION_CACHE: Mutex<Option<(String, u64, String)>> = Mutex::new(None);

fn asar_mtime_stamp(asar: &Path) -> u64 {
    std::fs::metadata(asar)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 从 `resources/app.asar` 内 `dsh/package.json`（或根 package.json）读取版本
fn read_version_from_asar(exe_path: &str) -> Option<String> {
    let exe = Path::new(exe_path);
    let asar = exe.parent()?.join("resources").join("app.asar");
    if !asar.is_file() {
        return None;
    }
    let archive = crate::asar::AsarArchive::open(&asar).ok()?;
    for rel in ["dsh/package.json", "package.json"] {
        if let Some(text) = archive.read_text(rel) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(ver) = v.get("version").and_then(|x| x.as_str()) {
                    let ver = ver.trim();
                    if !ver.is_empty() {
                        return Some(ver.to_string());
                    }
                }
            }
        }
    }
    None
}

/// 注册表卸载项里的 DisplayVersion（兜底）
fn registry_desktop_version() -> Option<String> {
    let script = r#"
        $roots = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*');
        foreach ($r in $roots) {
            $m = Get-ItemProperty $r -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'DeepSeek Harness' } | Select-Object -First 1;
            if ($m -and $m.DisplayVersion) { Write-Output $m.DisplayVersion; exit 0 }
        }
    "#;
    let out = crate::fsutil::hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 读取指定安装路径对应的官方桌面端版本
pub fn installed_desktop_version(exe_path: &str) -> Option<String> {
    let exe = Path::new(exe_path);
    let asar = exe.parent().map(|p| p.join("resources").join("app.asar"));
    let stamp = asar
        .as_deref()
        .map(asar_mtime_stamp)
        .or_else(|| {
            std::fs::metadata(exe)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
        })
        .unwrap_or(0);
    if let Ok(g) = VERSION_CACHE.lock() {
        if let Some((p, s, v)) = g.as_ref() {
            if p == exe_path && *s == stamp {
                return Some(v.clone());
            }
        }
    }
    let found = read_version_from_asar(exe_path).or_else(registry_desktop_version)?;
    if let Ok(mut g) = VERSION_CACHE.lock() {
        *g = Some((exe_path.to_string(), stamp, found.clone()));
    }
    Some(found)
}

/// 当前系统已安装官方桌面端的版本（未安装返回 None）
pub fn current_desktop_version() -> Option<String> {
    let exe = crate::runner::find_official_desktop_exe()?;
    installed_desktop_version(&exe)
}

// ==================== 缓存安装包扫描 ====================

/// DSH Manager 自己下载的安装包存放目录：`%APPDATA%\dsh-plugin-manager\desktop-installers`
pub fn desktop_installers_dir() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("dsh-plugin-manager")
        .join("desktop-installers")
}

fn local_app_data() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
}

/// 官方 electron-updater 的缓存目录（新版包名 @deepseek-ai/dsh-desktop）
fn updater_cache_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(lad) = local_app_data() {
        let root = lad.join("@deepseek-aidsh-desktop-updater");
        dirs.push(root.join("pending"));
        dirs.push(root);
    }
    dirs
}

/// 从文件名 `deepseek-harness-<ver>-win-x64.exe` 提取版本号
fn version_from_installer_filename(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let rest = lower.strip_prefix("deepseek-harness-")?;
    let ver = rest.strip_suffix("-win-x64.exe")?;
    if ver.is_empty() {
        None
    } else {
        Some(ver.to_string())
    }
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// 读取 exe 的 ProductName / ProductVersion（用于识别 updater 缓存里统一改名为 installer.exe 的安装包）
fn exe_product_info(path: &Path) -> Option<(String, String)> {
    let script = format!(
        "$i = Get-Item -LiteralPath {} -ErrorAction SilentlyContinue; if ($i) {{ Write-Output (($i.VersionInfo.ProductName) + \"`t\" + ($i.VersionInfo.ProductVersion)) }}",
        ps_quote(&path.to_string_lossy())
    );
    let out = crate::fsutil::hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let line = s.lines().next()?.trim();
    let (name, ver) = line.split_once('\t')?;
    Some((name.trim().to_string(), ver.trim().to_string()))
}

/// 扫描本机已有的官方安装包缓存：版本号 -> 路径
pub fn scan_cached_installers() -> HashMap<String, PathBuf> {
    let mut map: HashMap<String, PathBuf> = HashMap::new();
    let mut dirs_to_scan = updater_cache_dirs();
    dirs_to_scan.push(desktop_installers_dir());
    for dir in dirs_to_scan {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for ent in entries.flatten() {
            let path = ent.path();
            if !path.is_file() {
                continue;
            }
            let name = ent.file_name().to_string_lossy().to_string();
            if let Some(ver) = version_from_installer_filename(&name) {
                map.entry(ver).or_insert(path);
            } else if name.eq_ignore_ascii_case("installer.exe") {
                if let Some((product, ver)) = exe_product_info(&path) {
                    if product.to_ascii_lowercase().contains("deepseek harness") && !ver.is_empty() {
                        map.entry(ver).or_insert(path);
                    }
                }
            }
        }
    }
    map
}

fn find_cached_installer(version: &str) -> Option<PathBuf> {
    scan_cached_installers().remove(version)
}

// ==================== 可回退版本列表 ====================

/// 返回比 current 更旧的可回退版本（从新到旧），并标记本机是否已缓存安装包
pub fn list_rollback_versions(current: Option<&str>) -> Vec<DesktopRollbackVersion> {
    let Some(cur) = current else {
        return Vec::new();
    };
    let cached = scan_cached_installers();
    let mut list: Vec<DesktopRollbackVersion> = DESKTOP_VERSION_MANIFEST
        .iter()
        .filter(|e| cmp_versions(e.version, cur) == Ordering::Less)
        .map(|e| DesktopRollbackVersion {
            version: e.version.to_string(),
            url: e.url.to_string(),
            size: e.size,
            cached: cached.contains_key(e.version),
        })
        .collect();
    list.sort_by(|a, b| cmp_versions(&b.version, &a.version));
    list
}

fn manifest_entry(version: &str) -> Option<&'static ManifestEntry> {
    DESKTOP_VERSION_MANIFEST.iter().find(|e| e.version == version)
}

// ==================== 签名校验 / 下载 / 安装 ====================

/// 校验安装包 Authenticode 签名：必须 Valid 且签发主体含 DeepSeek / 深度求索
pub fn verify_installer_signature(path: &Path) -> Result<(), String> {
    let script = format!(
        "$s = Get-AuthenticodeSignature -LiteralPath {} -ErrorAction SilentlyContinue; \
         if ($s -and $s.Status -eq 'Valid' -and $s.SignerCertificate -and ($s.SignerCertificate.Subject -match 'DeepSeek|深度求索')) {{ Write-Output 'OK' }} \
         else {{ $st = if ($s) {{ $s.Status }} else {{ 'Missing' }}; $sub = if ($s -and $s.SignerCertificate) {{ $s.SignerCertificate.Subject }} else {{ '' }}; Write-Output ('BAD|' + $st + '|' + $sub) }}",
        ps_quote(&path.to_string_lossy())
    );
    let out = crate::fsutil::hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .map_err(|e| format!("校验安装包签名失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if stdout.starts_with("OK") {
        Ok(())
    } else {
        Err(format!(
            "安装包数字签名校验未通过（{}），已取消安装",
            if stdout.is_empty() { "未知原因" } else { stdout.as_str() }
        ))
    }
}

fn emit_progress(app: &tauri::AppHandle, stage: &str, message: &str, percent: Option<f64>) {
    let _ = app.emit(
        "desktop-rollback-progress",
        RollbackProgress {
            stage: stage.to_string(),
            message: message.to_string(),
            percent,
        },
    );
}

/// 下载指定版本官方安装包到本地目录（带进度事件）
fn download_installer(
    app: &tauri::AppHandle,
    entry: &ManifestEntry,
) -> Result<PathBuf, String> {
    let dir = desktop_installers_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建安装包缓存目录失败: {e}"))?;
    let dest = dir.join(format!(
        "deepseek-harness-{}-win-x64.exe",
        entry.version
    ));
    if dest.is_file() {
        return Ok(dest);
    }
    let tmp = dir.join(format!(
        "deepseek-harness-{}-win-x64.exe.download",
        entry.version
    ));
    let _ = std::fs::remove_file(&tmp);

    emit_progress(
        app,
        "download",
        &format!("正在下载官方桌面端 v{} 安装包…", entry.version),
        Some(0.0),
    );
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;
    let mut resp = client
        .get(entry.url)
        .send()
        .map_err(|e| format!("下载 v{} 安装包失败: {e}", entry.version))?;
    if !resp.status().is_success() {
        return Err(format!(
            "下载 v{} 安装包失败：HTTP {}",
            entry.version,
            resp.status()
        ));
    }
    let total = resp.content_length().or(entry.size);
    let mut file = std::fs::File::create(&tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("读取下载数据失败: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("写入安装包失败: {e}"))?;
        downloaded += n as u64;
        if downloaded - last_emit >= 4 * 1024 * 1024 {
            last_emit = downloaded;
            let pct = total.map(|t| (downloaded as f64 / t as f64 * 100.0).min(100.0));
            let msg = match total {
                Some(t) => format!(
                    "正在下载 v{} 安装包… {:.0} MB / {:.0} MB",
                    entry.version,
                    downloaded as f64 / 1_048_576.0,
                    t as f64 / 1_048_576.0
                ),
                None => format!(
                    "正在下载 v{} 安装包… {:.0} MB",
                    entry.version,
                    downloaded as f64 / 1_048_576.0
                ),
            };
            emit_progress(app, "download", &msg, pct);
        }
    }
    drop(file);
    if downloaded == 0 {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("下载 v{} 安装包失败：文件为空", entry.version));
    }
    std::fs::rename(&tmp, &dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存安装包失败: {e}")
    })?;
    emit_progress(
        app,
        "download",
        &format!("v{} 安装包下载完成", entry.version),
        Some(100.0),
    );
    Ok(dest)
}

/// 静默运行旧版 NSIS 安装包，覆盖安装到原目录
fn run_installer(installer: &Path, install_dir: Option<&Path>) -> Result<(), String> {
    let mut cmd = crate::fsutil::hidden_command(installer);
    cmd.arg("/S");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(dir) = install_dir {
            // NSIS 的 /D= 必须是最后一个参数且不能带引号，用 raw_arg 避免 Rust 自动加引号
            cmd.raw_arg(format!("/D={}", dir.display()));
        }
    }
    let status = cmd
        .status()
        .map_err(|e| format!("运行官方安装包失败: {e}"))?;
    if !status.success() {
        return Err(format!(
            "官方安装包执行失败（退出码 {}）",
            status.code().unwrap_or(-1)
        ));
    }
    Ok(())
}

// ==================== 回退主流程 ====================

pub fn rollback_official_desktop(
    app: &tauri::AppHandle,
    target_version: &str,
) -> Result<String, String> {
    let target_version = target_version.trim();
    let entry = manifest_entry(target_version)
        .ok_or_else(|| format!("版本 v{target_version} 不在可回退的官方版本清单中"))?;
    let exe = crate::runner::find_official_desktop_exe()
        .ok_or_else(|| "未检测到官方桌面客户端（DeepSeek Harness.exe）".to_string())?;
    let current = installed_desktop_version(&exe)
        .ok_or_else(|| "无法读取当前官方桌面端版本".to_string())?;
    if cmp_versions(target_version, &current) != Ordering::Less {
        return Err(format!(
            "目标版本 v{target_version} 不低于当前版本 v{current}，无需回退"
        ));
    }
    let install_dir = Path::new(&exe).parent().map(|p| p.to_path_buf());

    // 1. 运行中先停止，释放程序文件占用
    emit_progress(app, "stop", "正在停止官方桌面端…", None);
    let was_running = crate::runner::probe_official_desktop_running().is_some();
    if was_running {
        crate::runner::stop_official_desktop()?;
        for _ in 0..20 {
            if crate::runner::probe_official_desktop_running().is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        std::thread::sleep(Duration::from_millis(500));
    }

    // 2. 复用本地缓存安装包，没有则从官方 CDN 下载
    let installer = match find_cached_installer(target_version) {
        Some(p) => {
            emit_progress(
                app,
                "verify",
                &format!("使用本机缓存的 v{target_version} 安装包"),
                None,
            );
            p
        }
        None => download_installer(app, entry)?,
    };

    // 3. 校验数字签名
    emit_progress(app, "verify", "正在校验安装包数字签名…", None);
    verify_installer_signature(&installer)?;

    // 4. 静默覆盖安装到原安装目录
    emit_progress(
        app,
        "install",
        &format!("正在安装 v{target_version}（请稍候，安装完成前不要关闭本窗口）…"),
        None,
    );
    run_installer(&installer, install_dir.as_deref())?;

    // 5. 校验版本已切换（安装器退出后文件落盘可能有短暂延迟，最多等 15s）
    emit_progress(app, "verify", "正在核对回退后的版本…", None);
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut after = String::new();
    loop {
        if let Some(v) = installed_desktop_version(&exe) {
            if v == target_version {
                after = v;
                break;
            }
            after = v;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if after != target_version {
        return Err(format!(
            "安装包已执行完成，但版本校验未通过（检测到 {}，期望 {target_version}）",
            if after.is_empty() { "未知" } else { after.as_str() }
        ));
    }

    emit_progress(
        app,
        "done",
        &format!("已回退到 v{target_version}"),
        Some(100.0),
    );
    Ok(after)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_with_prerelease() {
        assert_eq!(cmp_versions("0.3.0-rc.2", "0.3.0-rc.1"), Ordering::Greater);
        assert_eq!(cmp_versions("0.3.0-rc.1", "0.2.2-rc.5"), Ordering::Greater);
        assert_eq!(cmp_versions("0.2.2-rc.5", "0.1.7-rc.2"), Ordering::Greater);
        assert_eq!(
            cmp_versions("0.1.7-rc.2", "0.1.7-rc.1.20260924.1"),
            Ordering::Greater
        );
        assert_eq!(cmp_versions("0.3.0", "0.3.0-rc.2"), Ordering::Greater);
        assert_eq!(cmp_versions("0.2.2-rc.5", "0.2.2-rc.5"), Ordering::Equal);
    }

    #[test]
    fn parses_installer_filename_version() {
        assert_eq!(
            version_from_installer_filename("deepseek-harness-0.2.2-rc.5-win-x64.exe").as_deref(),
            Some("0.2.2-rc.5")
        );
        assert_eq!(version_from_installer_filename("installer.exe"), None);
        assert_eq!(version_from_installer_filename("other.exe"), None);
    }

    #[test]
    fn lists_only_older_versions_desc() {
        let list = list_rollback_versions(Some("0.3.0-rc.2"));
        let versions: Vec<&str> = list.iter().map(|v| v.version.as_str()).collect();
        assert_eq!(
            versions,
            vec!["0.3.0-rc.1", "0.2.2-rc.5", "0.1.7-rc.2", "0.1.7-rc.1.20260924.1"]
        );
        let list2 = list_rollback_versions(Some("0.2.2-rc.5"));
        let versions2: Vec<&str> = list2.iter().map(|v| v.version.as_str()).collect();
        assert_eq!(versions2, vec!["0.1.7-rc.2", "0.1.7-rc.1.20260924.1"]);
        assert!(list_rollback_versions(Some("0.1.7-rc.1.20260924.1")).is_empty());
        assert!(list_rollback_versions(None).is_empty());
    }

    #[test]
    fn manifest_versions_have_https_deepseek_urls() {
        for e in DESKTOP_VERSION_MANIFEST {
            assert!(e.url.starts_with("https://download.deepseek.com/"), "{}", e.url);
            assert!(e.url.contains(e.version), "{}", e.url);
        }
    }
}