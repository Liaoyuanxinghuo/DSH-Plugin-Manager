//! 官方自带插件：读取 DSH 官方组合包（`@deepseek-ai/*`）的插件行，
//! 并支持「组合包级」与「行级」两层启停。
//!
//! 组合包本体位置因运行方式而异：
//! - CLI / 普通 profile：`<profile>/node_modules` → `<profiles>/node_modules`（根级提升）
//!   → DSH CLI 包自带 node_modules；
//! - 官方桌面端（DSH Desktop）：运行时打包在安装目录 `resources/app.asar` 的
//!   `dsh/node_modules/@deepseek-ai/` 下，用本项目的 asar 只读解析读取。
//!
//! 组合包可能「已安装但未启用」（不在 `dsh.profile.bundles`）：本模块会一并枚举，
//! 由 UI 先开启组合包，再管理其插件行。

use crate::asar::AsarArchive;
use crate::models::DshEnv;
use crate::patchfile;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// 基础组合包：停用会导致 profile 无法启动，禁止关闭
pub const INBOX_BUNDLES: [&str; 3] = [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@deepseek-ai/dsh-headless",
];

/// 安装自带、默认关闭、允许用户开启的官方组合包
/// （与 `@deepseek-ai/dsh-official-bundles` 的 `OPTIONAL_BUNDLES` 对齐）
pub const OPTIONAL_BUNDLES: [&str; 16] = [
    "@deepseek-ai/dsh-personalized-recommendations",
    "@deepseek-ai/dsh-cua-bundle",
    "@deepseek-ai/dsh-experimental-session-search",
    "@deepseek-ai/dsh-experimental-ralph-bundle",
    "@deepseek-ai/dsh-experimental-terminal-bundle",
    "@deepseek-ai/dsh-experimental-badge-skill-bundle",
    "@deepseek-ai/dsh-experimental-session-titles-bundle",
    "@deepseek-ai/dsh-experimental-voice-input-bundle",
    "@deepseek-ai/dsh-experimental-cot-translation-bundle",
    "@deepseek-ai/dsh-experimental-auto-review",
    "@deepseek-ai/dsh-experimental-inspector-profile",
    "@deepseek-ai/dsh-experimental-liveshare",
    "@deepseek-ai/dsh-experimental-plugin-market-bundle",
    "@deepseek-ai/dsh-experimental-tool-worktree",
    "@deepseek-ai/dsh-experimental-forge-bundle",
    "@deepseek-ai/dsh-deepseek-chat-import",
];

/// 插件管理器运行所必需、禁止停用的插件模块（官方 `PROTECTED_PLUGINS`）
pub const PROTECTED_PLUGINS: [&str; 17] = [
    "@deepseek-ai/dsh-plugin-manager",
    "@deepseek-ai/cordis-plugin-loader",
    "@deepseek-ai/cordis-plugin-include",
    "@deepseek-ai/dsh-api-gateway",
    "@deepseek-ai/dsh-host-webserver",
    "@deepseek-ai/dsh-client-modules",
    "@deepseek-ai/dsh-client-ui-settings-plugin-inventory",
    "@deepseek-ai/dsh-client-ui-plugin-manager",
    "@deepseek-ai/dsh-host-plugin-inventory",
    "@deepseek-ai/dsh-typert-registry",
    "@deepseek-ai/dsh-api-remotes",
    "@deepseek-ai/dsh-api-remote-access",
    "@deepseek-ai/cordis-plugin-timer",
    "@deepseek-ai/dsh-client-connection",
    "@deepseek-ai/dsh-host-frontend-static",
    "@deepseek-ai/dsh-tools",
    "@deepseek-ai/dsh-hmr",
];

pub fn is_inbox(bundle: &str) -> bool {
    INBOX_BUNDLES.contains(&bundle)
}

pub fn is_optional(bundle: &str) -> bool {
    OPTIONAL_BUNDLES.contains(&bundle)
}

pub fn is_protected(module: &str) -> bool {
    PROTECTED_PLUGINS.contains(&module)
}

/// 组合包是否进入「官方插件」视图：已启用的都展示，未启用的只展示安装自带的可选包
fn should_show(name: &str, enabled: bool) -> bool {
    enabled || is_optional(name)
}

/// 官方插件视图的一条记录：组合包头（kind=bundle）或插件行（kind=row）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficialPluginInfo {
    /// 行 id；组合包头时为组合包全名
    pub id: String,
    /// 行声明的模块名；组合包头时为短名
    pub name: String,
    /// 所属官方组合包（全名）
    pub bundle: String,
    /// 行：生效禁用状态；组合包头：是否未启用
    pub disabled: bool,
    /// 组合包自身是否默认停用该行（UI 提示用）
    pub builtin_disabled: bool,
    /// "bundle" | "row"
    pub kind: String,
    /// 所在组合包是否已在 profile 启用
    pub bundle_enabled: bool,
    /// 组合包头：是否为不可停用的基础组合包
    pub locked: bool,
    /// 组合包在 dsh.profile.bundles 中有记录，但本机找不到包文件（残留 / 已被删除）
    pub files_missing: bool,
}

/// 官方组合包来源
#[derive(Debug, Clone)]
enum Source {
    Dir(PathBuf),
    Asar(PathBuf),
    /// 仅存在于 dsh.profile.bundles 的残留条目（本机找不到组合包本体）
    Missing,
}

struct BundleEntry {
    name: String,
    source: Source,
}

fn read_pkg_json(text: &str) -> Option<serde_json::Value> {
    serde_json::from_str(text).ok()
}

fn declares_bundle(json: &serde_json::Value) -> bool {
    json.get("dsh").and_then(|d| d.get("bundle")).is_some()
}

fn patch_rel(json: &serde_json::Value) -> String {
    json.pointer("/dsh/bundle/patch")
        .and_then(|p| p.as_str())
        .unwrap_or("cordis.patch.yml")
        .trim_start_matches("./")
        .to_string()
}

fn is_desktop_profile(profile: &str, profile_dir: &Path) -> bool {
    profile.eq_ignore_ascii_case("desktop")
        || profile_dir
            .to_string_lossy()
            .to_lowercase()
            .contains("dsh-desktop")
}

/// 官方桌面端的 app.asar（仅 desktop / dsh-desktop 管理的 profile 使用）
fn desktop_asar_path(env: &DshEnv, profile: &str, profile_dir: &Path) -> Option<PathBuf> {
    if !is_desktop_profile(profile, profile_dir) {
        return None;
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Some(bin) = env
        .bin_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(dir) = Path::new(bin).parent() {
            cands.push(dir.join("resources").join("app.asar"));
        }
    }
    if let Some(exe) = crate::runner::find_official_desktop_exe() {
        if let Some(dir) = Path::new(&exe).parent() {
            cands.push(dir.join("resources").join("app.asar"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        cands.push(
            Path::new(&local)
                .join("Programs")
                .join("DeepSeek Harness")
                .join("resources")
                .join("app.asar"),
        );
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        cands.push(
            Path::new(&pf)
                .join("DeepSeek Harness")
                .join("resources")
                .join("app.asar"),
        );
    }
    cands.into_iter().find(|p| p.is_file())
}

fn is_dsh_cli_pkg(dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(dir.join("package.json")) else {
        return false;
    };
    let Some(json) = read_pkg_json(&raw) else {
        return false;
    };
    json.get("name").and_then(|v| v.as_str()) == Some("@deepseek-ai/dsh")
}

/// DSH CLI 包根目录（bin_path 上溯 / npm shim / 全局 npm 兜底）
fn dsh_cli_root(env: &DshEnv) -> Option<PathBuf> {
    if let Some(bin) = env
        .bin_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = Path::new(bin);
        for anc in p.ancestors().take(7) {
            if is_dsh_cli_pkg(anc) {
                return Some(anc.to_path_buf());
            }
        }
        if let Some(parent) = p.parent() {
            let cand = parent.join("node_modules").join("@deepseek-ai").join("dsh");
            if is_dsh_cli_pkg(&cand) {
                return Some(cand);
            }
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let cand = Path::new(&appdata)
            .join("npm")
            .join("node_modules")
            .join("@deepseek-ai")
            .join("dsh");
        if is_dsh_cli_pkg(&cand) {
            return Some(cand);
        }
    }
    None
}

/// 普通 profile 可能解析到官方组合包的目录（按 Node 解析顺序）
fn disk_scope_dirs(profile_dir: &Path, env: &DshEnv) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    dirs.push(
        profile_dir
            .join("node_modules")
            .join("@deepseek-ai"),
    );
    if let Some(root) = profile_dir.parent() {
        let p = root.join("node_modules").join("@deepseek-ai");
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    if let Some(cli) = dsh_cli_root(env) {
        let p = cli.join("node_modules").join("@deepseek-ai");
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    dirs
}

fn scan_scope_bundles(scope: &Path) -> Vec<BundleEntry> {
    let Ok(entries) = std::fs::read_dir(scope) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(dir.join("package.json")) else {
            continue;
        };
        let Some(json) = read_pkg_json(&raw) else {
            continue;
        };
        if !declares_bundle(&json) {
            continue;
        }
        let Some(name) = json.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        out.push(BundleEntry {
            name: name.to_string(),
            source: Source::Dir(dir),
        });
    }
    out
}

fn asar_scope_bundles(asar: &Path) -> Vec<BundleEntry> {
    let Ok(a) = AsarArchive::open(asar) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for name in a.list_dir("dsh/node_modules/@deepseek-ai") {
        let pkg_path = format!("dsh/node_modules/@deepseek-ai/{name}/package.json");
        let Some(raw) = a.read_text(&pkg_path) else {
            continue;
        };
        let Some(json) = read_pkg_json(&raw) else {
            continue;
        };
        if !declares_bundle(&json) {
            continue;
        }
        out.push(BundleEntry {
            name: format!("@deepseek-ai/{name}"),
            source: Source::Asar(asar.to_path_buf()),
        });
    }
    out
}

fn bundle_order(name: &str) -> (u8, String) {
    let rank = match name {
        "@deepseek-ai/dsh-base" => 0,
        "@deepseek-ai/dsh-web-app" => 1,
        "@deepseek-ai/dsh-headless" => 2,
        _ => 3,
    };
    (rank, name.to_string())
}

/// 枚举当前 profile 可用的官方组合包（含未启用的）
fn available_bundles(env: &DshEnv, profile: &str, profile_dir: &Path) -> Vec<BundleEntry> {
    let mut out: Vec<BundleEntry> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(asar) = desktop_asar_path(env, profile, profile_dir) {
        for b in asar_scope_bundles(&asar) {
            if seen.insert(b.name.clone()) {
                out.push(b);
            }
        }
        // 桌面端 asar 读不到任何组合包时才回退磁盘（避免混用两套 DSH 版本的行）
    }

    if out.is_empty() {
        for scope in disk_scope_dirs(profile_dir, env) {
            for b in scan_scope_bundles(&scope) {
                if seen.insert(b.name.clone()) {
                    out.push(b);
                }
            }
        }
    }

    out.sort_by_key(|b| bundle_order(&b.name));
    out
}

fn bundle_patch_content(
    b: &BundleEntry,
    asar_cache: &mut Option<(PathBuf, AsarArchive)>,
) -> Option<String> {
    match &b.source {
        Source::Dir(dir) => {
            let raw = std::fs::read_to_string(dir.join("package.json")).ok()?;
            let json = read_pkg_json(&raw)?;
            let rel = patch_rel(&json);
            std::fs::read_to_string(dir.join(rel)).ok()
        }
        Source::Asar(path) => {
            // 同一次列表里复用已解析的 asar 头（桌面端有 20+ 个组合包，逐包重开很慢）
            let need_open = asar_cache
                .as_ref()
                .map(|(p, _)| p != path)
                .unwrap_or(true);
            if need_open {
                *asar_cache = AsarArchive::open(path).ok().map(|a| (path.clone(), a));
            }
            let a = &asar_cache.as_ref()?.1;
            let base = format!("dsh/node_modules/{}", b.name);
            let raw = a.read_text(&format!("{base}/package.json"))?;
            let json = read_pkg_json(&raw)?;
            let rel = patch_rel(&json);
            a.read_text(&format!("{base}/{rel}"))
        }
        Source::Missing => None,
    }
}

/// 读取某 profile 的官方组合包与插件行（组合包头在前，行随其后）
pub fn list(env: &DshEnv, profile: &str, profile_dir: &Path) -> Result<Vec<OfficialPluginInfo>, String> {
    let pkg = crate::scanner::read_profile_package_full(profile_dir)
        .ok_or_else(|| "无法读取 profile 的 package.json".to_string())?;
    let patch = std::fs::read_to_string(profile_dir.join("cordis.patch.yml")).unwrap_or_default();
    let mut bundles = available_bundles(env, profile, profile_dir);

    // 反向补齐：dsh.profile.bundles 里仍列着、但本机找不到文件的官方组合包也应被扫到，
    // 让用户能看到残留条目并停用（从启用清单移除），而不是整包凭空消失。
    let mut seen: HashSet<String> = bundles.iter().map(|b| b.name.clone()).collect();
    for name in &pkg.bundles {
        if name.starts_with("@deepseek-ai/") && seen.insert(name.clone()) {
            bundles.push(BundleEntry {
                name: name.clone(),
                source: Source::Missing,
            });
        }
    }
    bundles.sort_by_key(|b| bundle_order(&b.name));

    if bundles.is_empty() {
        let has_official = pkg.bundles.iter().any(|b| b.starts_with("@deepseek-ai/"));
        return if has_official {
            Err("未找到官方组合包本体（DSH 程序可能不可读或未扫描到），请先在左栏重新扫描环境"
                .to_string())
        } else {
            Ok(Vec::new())
        };
    }

    let mut out: Vec<OfficialPluginInfo> = Vec::new();
    let mut asar_cache: Option<(PathBuf, AsarArchive)> = None;
    for b in &bundles {
        let enabled = pkg.bundles.iter().any(|x| x == &b.name);
        // 未启用的只展示「安装自带、默认关闭」的可选包；
        // sdk / acp / headless 等模式模板不提供给普通 profile 开关
        if !should_show(&b.name, enabled) {
            continue;
        }
        let short = b.name.rsplit('/').next().unwrap_or(&b.name).to_string();
        out.push(OfficialPluginInfo {
            id: b.name.clone(),
            name: short,
            bundle: b.name.clone(),
            disabled: !enabled,
            builtin_disabled: false,
            kind: "bundle".to_string(),
            bundle_enabled: enabled,
            locked: is_inbox(&b.name),
            files_missing: matches!(b.source, Source::Missing),
        });
        let Some(content) = bundle_patch_content(b, &mut asar_cache) else {
            continue;
        };
        for row in patchfile::parse_insert_rows(&content) {
            let builtin_disabled = row.disabled.unwrap_or(false);
            let disabled = patchfile::explicit_row_flag(&patch, &row.id, row.name.as_deref())
                .unwrap_or(builtin_disabled);
            let module = row.name.unwrap_or_default();
            out.push(OfficialPluginInfo {
                id: row.id,
                name: module.clone(),
                bundle: b.name.clone(),
                disabled,
                builtin_disabled,
                kind: "row".to_string(),
                bundle_enabled: enabled,
                locked: is_protected(&module),
                files_missing: false,
            });
        }
    }
    Ok(out)
}

fn read_profile_package(profile_dir: &Path) -> Result<serde_json::Value, String> {
    let raw = std::fs::read_to_string(profile_dir.join("package.json"))
        .map_err(|e| format!("读取 profile package.json 失败: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("解析 profile package.json 失败: {e}"))
}

fn write_profile_package(profile_dir: &Path, json: &serde_json::Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(json)
        .map_err(|e| format!("序列化 profile package.json 失败: {e}"))?;
    std::fs::write(profile_dir.join("package.json"), format!("{text}\n"))
        .map_err(|e| format!("写入 profile package.json 失败: {e}"))
}

/// 启停一条官方插件行（只写 profile 用户层 patch；组合包未启用时拒绝）
pub fn set_row_enabled(
    env: &DshEnv,
    profile: &str,
    profile_dir: &Path,
    row_id: &str,
    _module: &str,
    enabled: bool,
) -> Result<(), String> {
    let row_id = row_id.trim();
    if row_id.is_empty() {
        return Err("插件行 id 不能为空".to_string());
    }
    if row_id.contains('\n') || row_id.contains('\r') {
        return Err("插件行 id 非法".to_string());
    }
    let items = list(env, profile, profile_dir)?;
    let Some(item) = items.iter().find(|p| p.kind == "row" && p.id == row_id) else {
        return Err(format!(
            "未找到官方插件行「{row_id}」，可能该 DSH 版本已更新或组合包已停用"
        ));
    };
    if !item.bundle_enabled && !enabled {
        return Err(format!(
            "组合包「{}」未启用，其中的插件当前未加载，无需停用",
            item.bundle
        ));
    }
    if item.locked && !enabled {
        return Err(format!(
            "「{row_id}」是插件管理器运行所必需，禁止停用"
        ));
    }
    // 启用未启用组合包里的行：先开启整个组合包（否则该行根本不会加载），
    // 再在用户层写 enabled 覆盖；失败时回滚组合包开关
    let mut bundle_turned_on = false;
    if enabled && !item.bundle_enabled {
        set_bundle_enabled(env, profile, profile_dir, &item.bundle, true)?;
        bundle_turned_on = true;
    }
    let patch_path = profile_dir.join("cordis.patch.yml");
    let current = std::fs::read_to_string(&patch_path).unwrap_or_default();
    // 行已在组合包 patch 里声明，用户层只按 id 覆盖（不重复声明模块名）
    let next = match patchfile::set_plugin_disabled_for(&current, row_id, None, !enabled) {
        Ok(n) => n,
        Err(e) => {
            if bundle_turned_on {
                let _ = set_bundle_enabled(env, profile, profile_dir, &item.bundle, false);
            }
            return Err(e);
        }
    };
    if next != current {
        if let Err(e) = std::fs::write(&patch_path, next) {
            if bundle_turned_on {
                let _ = set_bundle_enabled(env, profile, profile_dir, &item.bundle, false);
            }
            return Err(format!("写入 cordis.patch.yml 失败: {e}"));
        }
    }
    Ok(())
}

/// 启用 / 停用整个官方组合包（改 `dsh.profile.bundles`；基础组合包禁止停用）
pub fn set_bundle_enabled(
    env: &DshEnv,
    profile: &str,
    profile_dir: &Path,
    bundle: &str,
    enabled: bool,
) -> Result<(), String> {
    let bundle = bundle.trim();
    if bundle.is_empty() {
        return Err("组合包名不能为空".to_string());
    }
    let available = available_bundles(env, profile, profile_dir);
    let installed = available.iter().any(|b| b.name == bundle);
    if !installed {
        if enabled {
            return Err(format!(
                "未找到官方组合包「{bundle}」的文件（可能已被删除），无法启用"
            ));
        }
        // 允许把 dsh.profile.bundles 中残留的官方组合包名移除（文件已缺失）
        let configured = read_profile_package(profile_dir)
            .ok()
            .and_then(|j| {
                j.pointer("/dsh/profile/bundles")
                    .and_then(|b| b.as_array())
                    .map(|arr| arr.iter().any(|v| v.as_str() == Some(bundle)))
            })
            .unwrap_or(false);
        if !bundle.starts_with("@deepseek-ai/") || !configured {
            return Err(format!("未找到官方组合包「{bundle}」"));
        }
    }
    if is_inbox(bundle) && !enabled {
        return Err(format!(
            "「{bundle}」是基础组合包，停用会导致 profile 无法启动，已拒绝"
        ));
    }
    let mut json = read_profile_package(profile_dir)?;
    let arr = json
        .get_mut("dsh")
        .and_then(|d| d.get_mut("profile"))
        .and_then(|p| p.get_mut("bundles"))
        .and_then(|b| b.as_array_mut())
        .ok_or_else(|| "profile package.json 缺少 dsh.profile.bundles".to_string())?;
    let has = arr.iter().any(|v| v.as_str() == Some(bundle));
    if enabled && !has {
        arr.push(serde_json::Value::String(bundle.to_string()));
    } else if !enabled && has {
        arr.retain(|v| v.as_str() != Some(bundle));
    }
    if enabled != has {
        write_profile_package(profile_dir, &json)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE_PATCH: &str = r#"
- insert:
    - id: timer
      name: '@deepseek-ai/cordis-plugin-timer'

    - id: session-title
      name: '@deepseek-ai/dsh-session-title'
      config:
        fallbackMaxWords: 5

    - id: experimental-x
      name: '@deepseek-ai/dsh-experimental-x'
      disabled: true
"#;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dshpm-official2-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, text: &str) {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).unwrap();
        }
        std::fs::write(path, text).unwrap();
    }

    /// profile + profiles 根 node_modules（3 个组合包：base / web-app / headless）
    fn fixture(tag: &str) -> (PathBuf, DshEnv, DshEnv) {
        let root = temp_root(tag);
        let profile = root.join("profiles").join("web");
        write(
            &profile.join("package.json"),
            r#"{"name":"dsh-profile-web","dependencies":{},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}}}"#,
        );
        let shared = root.join("profiles").join("node_modules").join("@deepseek-ai");
        let base = shared.join("dsh-base");
        write(
            &base.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh-base","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}"#,
        );
        write(&base.join("cordis.patch.yml"), BASE_PATCH);

        let web = shared.join("dsh-web-app");
        write(
            &web.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh-web-app","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}"#,
        );
        write(
            &web.join("cordis.patch.yml"),
            "- insert:\n    - id: web-frontend\n      name: '@deepseek-ai/dsh-web-frontend'\n",
        );

        // 已安装但未启用的官方可选包
        let optional = shared.join("dsh-experimental-auto-review");
        write(
            &optional.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh-experimental-auto-review","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}"#,
        );
        write(
            &optional.join("cordis.patch.yml"),
            "- insert:\n    - id: auto-review\n      name: '@deepseek-ai/dsh-experimental-auto-review'\n",
        );

        // 模式模板（headless）：未启用时不进入官方插件视图
        let headless = shared.join("dsh-headless");
        write(
            &headless.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh-headless","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}"#,
        );
        write(
            &headless.join("cordis.patch.yml"),
            "- insert:\n    - id: headless\n      name: '@deepseek-ai/dsh-headless'\n",
        );

        let env = DshEnv {
            id: "global".into(),
            name: "全局 CLI".into(),
            source: crate::models::EnvSource::GlobalCli,
            version: "0.1.0-rc.7".into(),
            home_dir: root.join("dsh-home").to_string_lossy().to_string(),
            run_command: "dsh".into(),
            bin_path: None,
            scan_profiles_dir: None,
        };
        (profile, env.clone(), env)
    }

    fn rows(items: &[OfficialPluginInfo]) -> Vec<&OfficialPluginInfo> {
        items.iter().filter(|p| p.kind == "row").collect()
    }

    fn bundle_item<'a>(items: &'a [OfficialPluginInfo], name: &str) -> &'a OfficialPluginInfo {
        items
            .iter()
            .find(|p| p.kind == "bundle" && p.id == name)
            .unwrap()
    }

    #[test]
    fn lists_bundle_headers_and_rows_including_disabled_bundle() {
        let (profile, env, _) = fixture("list");
        let items = list(&env, "web", &profile).unwrap();
        assert_eq!(items.iter().filter(|p| p.kind == "bundle").count(), 3);
        // 模式模板 headless 未启用时不展示
        assert!(items
            .iter()
            .all(|p| !(p.kind == "bundle" && p.id == "@deepseek-ai/dsh-headless")));
        let optional = bundle_item(&items, "@deepseek-ai/dsh-experimental-auto-review");
        assert!(!optional.bundle_enabled);
        assert!(optional.disabled);
        assert!(!optional.locked, "可选包不锁定，允许整包开启");
        // 未启用组合包的行仍可被扫到
        let orows: Vec<_> = rows(&items)
            .into_iter()
            .filter(|r| r.bundle == "@deepseek-ai/dsh-experimental-auto-review")
            .collect();
        assert_eq!(orows.len(), 1);
        assert!(!orows[0].bundle_enabled);
        let timer = rows(&items)
            .into_iter()
            .find(|r| r.id == "timer")
            .unwrap()
            .clone();
        assert_eq!(timer.bundle, "@deepseek-ai/dsh-base");
        assert!(!timer.disabled);
        assert!(timer.locked, "timer 属于管理必需插件，应锁定");
        let x = rows(&items)
            .into_iter()
            .find(|r| r.id == "experimental-x")
            .unwrap()
            .clone();
        assert!(x.disabled);
        assert!(x.builtin_disabled);
        let _ = std::fs::remove_dir_all(profile.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn user_layer_overrides_bundle_default() {
        let (profile, env, _) = fixture("override");
        write(
            &profile.join("cordis.patch.yml"),
            "- id: experimental-x\n  disabled: false\n",
        );
        let items = list(&env, "web", &profile).unwrap();
        let x = rows(&items)
            .into_iter()
            .find(|r| r.id == "experimental-x")
            .unwrap();
        assert!(!x.disabled, "用户显式 disabled:false 应推翻组合包默认");
        let _ = std::fs::remove_dir_all(profile.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn row_toggle_round_trips_and_respects_bundle_state() {
        let (profile, env, _) = fixture("toggle");
        set_row_enabled(
            &env,
            "web",
            &profile,
            "session-title",
            "@deepseek-ai/dsh-session-title",
            false,
        )
        .unwrap();
        let patch = std::fs::read_to_string(profile.join("cordis.patch.yml")).unwrap();
        assert!(patch.contains("- id: session-title"), "{patch}");
        assert!(patch.contains("disabled: true"), "{patch}");
        let items = list(&env, "web", &profile).unwrap();
        assert!(
            rows(&items)
                .iter()
                .find(|r| r.id == "session-title")
                .unwrap()
                .disabled
        );

        // 管理必需插件禁止停用
        let err = set_row_enabled(
            &env,
            "web",
            &profile,
            "timer",
            "@deepseek-ai/cordis-plugin-timer",
            false,
        )
        .unwrap_err();
        assert!(err.contains("禁止停用"), "{err}");

        // 未启用组合包的行：停用没有意义（拒绝）；启用会自动开启所属组合包
        let err = set_row_enabled(&env, "web", &profile, "auto-review", "", false).unwrap_err();
        assert!(err.contains("无需停用"), "{err}");
        set_row_enabled(&env, "web", &profile, "auto-review", "", true).unwrap();
        let pkg = read_profile_package(&profile).unwrap();
        let bundles: Vec<_> = pkg
            .pointer("/dsh/profile/bundles")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(
            bundles.contains(&"@deepseek-ai/dsh-experimental-auto-review"),
            "启用行应自动开启所属组合包: {bundles:?}"
        );
        let items = list(&env, "web", &profile).unwrap();
        let row = rows(&items)
            .into_iter()
            .find(|r| r.id == "auto-review")
            .unwrap()
            .clone();
        assert!(row.bundle_enabled);
        assert!(!row.disabled);

        set_row_enabled(
            &env,
            "web",
            &profile,
            "session-title",
            "@deepseek-ai/dsh-session-title",
            true,
        )
        .unwrap();
        let patch = std::fs::read_to_string(profile.join("cordis.patch.yml")).unwrap();
        assert!(!patch.contains("disabled: true"), "启用后不应残留禁用行: {patch}");
        let _ = std::fs::remove_dir_all(profile.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn bundle_toggle_updates_bundles_and_rejects_inbox_off() {
        let (profile, env, _) = fixture("bundle");
        // 开启 headless
        set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-headless", true).unwrap();
        let pkg = read_profile_package(&profile).unwrap();
        let bundles: Vec<_> = pkg
            .pointer("/dsh/profile/bundles")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(bundles.contains(&"@deepseek-ai/dsh-headless"));
        let items = list(&env, "web", &profile).unwrap();
        assert!(bundle_item(&items, "@deepseek-ai/dsh-headless").bundle_enabled);
        assert!(
            rows(&items)
                .iter()
                .find(|r| r.id == "headless")
                .unwrap()
                .bundle_enabled
        );

        // 基础组合包禁止停用
        let err =
            set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-base", false).unwrap_err();
        assert!(err.contains("基础组合包"), "{err}");
        // 非基础组合包可停用（先造一个普通官方组合包）
        let extra = profile
            .parent()
            .unwrap()
            .join("node_modules")
            .join("@deepseek-ai")
            .join("dsh-experimental-bundle");
        write(
            &extra.join("package.json"),
            r#"{"name":"@deepseek-ai/dsh-experimental-bundle","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}"#,
        );
        write(
            &extra.join("cordis.patch.yml"),
            "- insert:\n    - id: exp\n      name: '@deepseek-ai/dsh-experimental-x'\n",
        );
        set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-experimental-bundle", true)
            .unwrap();
        set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-experimental-bundle", false)
            .unwrap();
        let pkg = read_profile_package(&profile).unwrap();
        let bundles: Vec<_> = pkg
            .pointer("/dsh/profile/bundles")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!bundles.contains(&"@deepseek-ai/dsh-experimental-bundle"));
        let _ = std::fs::remove_dir_all(profile.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn stale_bundle_in_profile_bundles_is_scanned_and_can_be_removed() {
        let (profile, env, _) = fixture("ghost-bundle");
        // 模拟：dsh.profile.bundles 里还有记录，但本机官方组合包文件已删除
        write(
            &profile.join("package.json"),
            r#"{"name":"dsh-profile-web","dependencies":{},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","@deepseek-ai/dsh-ghost-bundle"]}}}"#,
        );
        let items = list(&env, "web", &profile).unwrap();
        let ghost = bundle_item(&items, "@deepseek-ai/dsh-ghost-bundle");
        assert!(ghost.files_missing, "残留组合包应被扫到并标记文件缺失");
        assert!(ghost.bundle_enabled, "它在 bundles 清单里，应视为已启用");
        assert!(!ghost.locked, "非基础组合包应允许停用/移除");
        assert!(
            rows(&items).iter().all(|r| r.bundle != "@deepseek-ai/dsh-ghost-bundle"),
            "文件缺失的组合包不应有插件行"
        );
        // 尝试重新启用缺失组合包应报错
        let err = set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-ghost-bundle", true)
            .unwrap_err();
        assert!(err.contains("无法启用"), "{err}");
        // 停用 = 从 dsh.profile.bundles 移除残留条目
        set_bundle_enabled(&env, "web", &profile, "@deepseek-ai/dsh-ghost-bundle", false).unwrap();
        let pkg = read_profile_package(&profile).unwrap();
        let bundles: Vec<_> = pkg
            .pointer("/dsh/profile/bundles")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!bundles.contains(&"@deepseek-ai/dsh-ghost-bundle"), "{bundles:?}");
        let items2 = list(&env, "web", &profile).unwrap();
        assert!(items2
            .iter()
            .all(|p| !(p.kind == "bundle" && p.id == "@deepseek-ai/dsh-ghost-bundle")));
        let _ = std::fs::remove_dir_all(profile.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn official_scope_predicate() {
        assert!(is_inbox("@deepseek-ai/dsh-base"));
        assert!(!is_inbox("@michengai/dsh-codex-ui"));
        assert!(!is_inbox("@deepseek-ai/dsh-experimental-x"));
    }
}
