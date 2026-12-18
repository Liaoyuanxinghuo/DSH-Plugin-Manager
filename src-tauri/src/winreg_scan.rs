//! 原生读取 Windows 注册表探测官方桌面端（DeepSeek Harness）。
//!
//! 旧实现通过 `powershell.exe` 执行 `Get-ItemProperty` 查询 Uninstall 列表，
//! 会被 360 等安全软件拦截，导致开着安全软件时完全扫描不到客户端。
//! 这里改用 Win32 注册表 API（winreg），不创建任何子进程，也不执行脚本。

use std::path::Path;

#[cfg(windows)]
mod imp {
    use super::*;
    use winreg::enums::{
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
    };
    use winreg::RegKey;

    const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    const UNINSTALL_32: &str = r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall";
    const APP_PATHS: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths\DeepSeek Harness.exe";

    fn exe_from_install_location(loc: &str) -> Option<String> {
        let t = loc.trim().trim_matches('"');
        if t.is_empty() {
            return None;
        }
        let p = Path::new(t).join("DeepSeek Harness.exe");
        if p.is_file() {
            Some(p.to_string_lossy().to_string())
        } else {
            None
        }
    }

    fn exe_from_display_icon(icon: &str) -> Option<String> {
        let first = icon.split(',').next().unwrap_or("").trim().trim_matches('"');
        if !first.is_empty() && Path::new(first).is_file() {
            Some(first.to_string())
        } else {
            None
        }
    }

    fn find_in_app_paths() -> Option<String> {
        for (root, flags) in [
            (HKEY_CURRENT_USER, KEY_READ),
            (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_64KEY),
            (HKEY_LOCAL_MACHINE, KEY_READ | KEY_WOW64_32KEY),
        ] {
            let Ok(base) = RegKey::predef(root).open_subkey_with_flags(APP_PATHS, flags) else {
                continue;
            };
            if let Ok(path) = base.get_value::<String, _>("") {
                let p = path.trim().trim_matches('"');
                if !p.is_empty() && Path::new(p).is_file() {
                    return Some(p.to_string());
                }
            }
        }
        None
    }

    /// 返回 (exe 路径, DisplayVersion)。找不到的项为 None。
    pub fn scan_registry() -> (Option<String>, Option<String>) {
        let mut exe: Option<String> = None;
        let mut version: Option<String> = None;

        let roots: [(winreg::HKEY, &str, u32); 3] = [
            (HKEY_CURRENT_USER, UNINSTALL, 0),
            (HKEY_LOCAL_MACHINE, UNINSTALL, KEY_WOW64_64KEY),
            (HKEY_LOCAL_MACHINE, UNINSTALL_32, KEY_WOW64_32KEY),
        ];

        for (root, path, flags) in roots {
            let Ok(key) = RegKey::predef(root).open_subkey_with_flags(path, KEY_READ | flags) else {
                continue;
            };
            for sub in key.enum_keys().flatten() {
                let Ok(k) = key.open_subkey(&sub) else {
                    continue;
                };
                let name: String = match k.get_value("DisplayName") {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if !name.to_ascii_lowercase().contains("deepseek harness") {
                    continue;
                }
                if exe.is_none() {
                    if let Ok(loc) = k.get_value::<String, _>("InstallLocation") {
                        exe = exe_from_install_location(&loc);
                    }
                    if exe.is_none() {
                        if let Ok(icon) = k.get_value::<String, _>("DisplayIcon") {
                            exe = exe_from_display_icon(&icon);
                        }
                    }
                }
                if version.is_none() {
                    if let Ok(v) = k.get_value::<String, _>("DisplayVersion") {
                        let v = v.trim();
                        if !v.is_empty() {
                            version = Some(v.to_string());
                        }
                    }
                }
                if exe.is_some() && version.is_some() {
                    return (exe, version);
                }
            }
        }

        if exe.is_none() {
            exe = find_in_app_paths();
        }
        (exe, version)
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn scan_registry() -> (Option<String>, Option<String>) {
        (None, None)
    }
}

/// 从注册表 Uninstall / App Paths 查找官方桌面端 exe。
pub fn find_desktop_exe() -> Option<String> {
    imp::scan_registry().0
}

/// 从注册表 Uninstall 条目查找官方桌面端 DisplayVersion（兜底版本号来源）。
pub fn find_desktop_version() -> Option<String> {
    imp::scan_registry().1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_registry_does_not_panic() {
        let _ = imp::scan_registry();
    }
}