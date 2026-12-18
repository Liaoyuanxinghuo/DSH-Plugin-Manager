//! 文件系统快捷操作：资源管理器打开、URL 打开、隐藏控制台子进程

use std::path::{Path, PathBuf};
use std::process::Command;

/// 构造**后台**子进程命令：Windows 下带 CREATE_NO_WINDOW，不弹 cmd/PowerShell 黑框。
/// GUI 应用（explorer / rundll32 / 浏览器）不受影响，照常显示自己的窗口；
/// 控制台程序（powershell / cmd / node / npm / tasklist…）则静默执行。
/// 所有非交互 spawn 都应走这里，别直接 Command::new。
pub fn hidden_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// 原生 ShellExecuteW：不 spawn explorer / rundll32 子进程，降低安全软件行为拦截概率。
#[cfg(windows)]
fn shell_open(target: &str, params: Option<&str>) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    type HINSTANCE = *mut std::ffi::c_void;
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lpOperation: *const u16,
            lpFile: *const u16,
            lpParameters: *const u16,
            lpDirectory: *const u16,
            nShowCmd: i32,
        ) -> HINSTANCE;
    }
    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let op = wide("open");
    let file = wide(target);
    let param = params.map(wide);
    let r = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            param.as_ref().map(|v| v.as_ptr()).unwrap_or(std::ptr::null()),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    // ShellExecuteW 返回值 > 32 表示成功
    if (r as isize) > 32 {
        Ok(())
    } else {
        Err(format!("系统无法打开：{target}（错误码 {}）", r as isize))
    }
}

/// 在 Windows 资源管理器中打开指定路径（原生 ShellExecuteW，无子进程）。
/// 传入的是文件时打开其所在文件夹（避免 ShellExecute 直接运行 exe 文件）。
pub fn open_in_explorer(path: &str) -> Result<(), String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("路径为空".to_string());
    }
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("路径不存在: {path}"));
    }
    let target: &Path = if p.is_file() {
        p.parent().unwrap_or(p)
    } else {
        p
    };
    let target_s = target.to_string_lossy().to_string();
    shell_open(&target_s, None).map_err(|e| format!("无法打开资源管理器: {e}"))
}

/// 使用默认浏览器打开 URL（原生 ShellExecuteW，无子进程）。
/// 注意：不能用 `explorer.exe <url>`——带查询参数/token 的 URL 会被 explorer
/// 误判为文件路径而打开资源管理器。
pub fn open_url(url: &str) -> Result<(), String> {
    if url.is_empty() {
        return Err("URL 为空".to_string());
    }
    shell_open(url, None).map_err(|e| format!("无法打开浏览器: {e}"))
}

fn pathext_list() -> Vec<String> {
    let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    raw.split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 原生模拟 `where`：按 PATH + PATHEXT 查找可执行文件（不 spawn cmd）。
pub fn which_all(name: &str) -> Vec<PathBuf> {
    let name = name.trim().trim_matches('"');
    if name.is_empty() {
        return Vec::new();
    }
    let p = Path::new(name);
    // 带路径分隔符：直接按给定路径检查
    if name.contains('\\') || name.contains('/') {
        let mut cands = vec![p.to_path_buf()];
        if p.extension().is_none() {
            for ext in pathext_list() {
                cands.push(PathBuf::from(format!("{name}{ext}")));
            }
        }
        return cands.into_iter().filter(|x| x.is_file()).collect();
    }
    let exts: Vec<String> = if p.extension().is_some() {
        vec![String::new()]
    } else {
        pathext_list()
    };
    let path_env = std::env::var_os("PATH").unwrap_or_default();
    let mut out: Vec<PathBuf> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dir in std::env::split_paths(&path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for ext in &exts {
            let cand = dir.join(format!("{name}{ext}"));
            if cand.is_file() {
                let key = cand.to_string_lossy().to_lowercase();
                if seen.insert(key) {
                    out.push(cand);
                }
            }
        }
    }
    out
}

/// PATH 中第一个可执行文件（不 spawn cmd）。
pub fn which(name: &str) -> Option<PathBuf> {
    which_all(name).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_open_empty() {
        assert!(open_in_explorer("").is_err());
        assert!(open_url("").is_err());
    }

    #[test]
    fn test_open_valid_url_no_panic() {
        // 打开 URL 不应 panic（是否真正打开浏览器不做断言，避免测试副作用）
        let _ = open_url("https://example.com");
    }

    /// 功能测试：hidden_command 的子进程必须没有控制台窗口（GetConsoleWindow()==0）。
    /// GUI 应用（Tauri）启动后台 powershell/cmd 时不闪黑框，靠的就是这个标志。
    #[test]
    fn hidden_command_child_has_no_console_window() {
        let script = r#"Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'; [N.W]::GetConsoleWindow().ToInt64()"#;
        let out = hidden_command("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
            .expect("spawn powershell");
        assert!(out.status.success(), "stderr={}", String::from_utf8_lossy(&out.stderr));
        let s = String::from_utf8_lossy(&out.stdout);
        assert_eq!(s.trim(), "0", "hidden_command 子进程不应持有控制台窗口, got={s}");
    }

    /// 功能测试：hidden_command 管道输出仍可用（隐藏≠吞输出）
    #[test]
    fn hidden_command_captures_stdout() {
        let out = hidden_command("cmd")
            .args(["/C", "echo hidden-ok"])
            .output()
            .expect("spawn cmd");
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("hidden-ok"));
    }
}
