//! 原生读取 exe 版本资源（ProductName / ProductVersion），替代 PowerShell `Get-Item .VersionInfo`。

use std::path::Path;

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "version")]
    extern "system" {
        fn GetFileVersionInfoSizeW(filename: *const u16, handle: *mut u32) -> u32;
        fn GetFileVersionInfoW(filename: *const u16, handle: u32, len: u32, data: *mut c_void) -> i32;
        fn VerQueryValueW(
            block: *const c_void,
            sub_block: *const u16,
            buffer: *mut *mut c_void,
            len: *mut u32,
        ) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe fn query_str(data: &[u8], sub: &str) -> Option<String> {
        let w = wide(sub);
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut len: u32 = 0;
        if VerQueryValueW(data.as_ptr() as *const c_void, w.as_ptr(), &mut ptr, &mut len) == 0
            || ptr.is_null()
            || len <= 1
        {
            return None;
        }
        let slice = std::slice::from_raw_parts(ptr as *const u16, len as usize / 2);
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    /// 返回 (ProductName 或 FileDescription, ProductVersion 或固定版本号)。
    pub fn product_info(path: &Path) -> Option<(String, String)> {
        let w = wide(&path.to_string_lossy());
        let mut handle: u32 = 0;
        let size = unsafe { GetFileVersionInfoSizeW(w.as_ptr(), &mut handle) };
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if unsafe { GetFileVersionInfoW(w.as_ptr(), 0, size, data.as_mut_ptr() as *mut c_void) } == 0 {
            return None;
        }
        // 读取翻译表（语言/代码页）
        let mut pairs: Vec<(u16, u16)> = Vec::new();
        unsafe {
            let sub = wide(r"\VarFileInfo\Translation");
            let mut ptr: *mut c_void = std::ptr::null_mut();
            let mut len: u32 = 0;
            if VerQueryValueW(data.as_ptr() as *const c_void, sub.as_ptr(), &mut ptr, &mut len) != 0
                && !ptr.is_null()
                && len >= 4
            {
                let count = len as usize / 4;
                let arr = std::slice::from_raw_parts(ptr as *const u16, count * 2);
                for i in 0..count {
                    pairs.push((arr[i * 2], arr[i * 2 + 1]));
                }
            }
        }
        if pairs.is_empty() {
            pairs.push((0x0409, 0x04b0));
        }
        let mut name: Option<String> = None;
        let mut ver: Option<String> = None;
        for (lang, cp) in pairs {
            let prefix = format!(r"\StringFileInfo\{:04x}{:04x}\", lang, cp);
            if name.is_none() {
                name = unsafe { query_str(&data, &format!("{prefix}ProductName")) }
                    .or_else(|| unsafe { query_str(&data, &format!("{prefix}FileDescription")) });
            }
            if ver.is_none() {
                ver = unsafe { query_str(&data, &format!("{prefix}ProductVersion")) };
            }
        }
        // 固定版本信息兜底（VS_FIXEDFILEINFO）
        if ver.is_none() {
            unsafe {
                let root = wide(r"\");
                let mut ptr: *mut c_void = std::ptr::null_mut();
                let mut len: u32 = 0;
                if VerQueryValueW(data.as_ptr() as *const c_void, root.as_ptr(), &mut ptr, &mut len) != 0
                    && !ptr.is_null()
                    && len as usize >= 16
                {
                    let bytes = std::slice::from_raw_parts(ptr as *const u8, len as usize);
                    let at = |off: usize| -> u32 {
                        u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
                    };
                    let ms = at(8);
                    let ls = at(12);
                    ver = Some(format!(
                        "{}.{}.{}.{}",
                        ms >> 16,
                        ms & 0xffff,
                        ls >> 16,
                        ls & 0xffff
                    ));
                }
            }
        }
        match (name, ver) {
            (Some(n), Some(v)) => Some((n, v)),
            _ => None,
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn product_info(_path: &Path) -> Option<(String, String)> {
        None
    }
}

pub fn product_info(path: &Path) -> Option<(String, String)> {
    imp::product_info(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_current_exe_version_info_without_powershell() {
        // 当前测试二进制可能没有版本资源，不应 panic；notepad 通常有版本资源
        let _ = product_info(&std::env::current_exe().unwrap_or_default());
        #[cfg(windows)]
        {
            let p = Path::new(r"C:\Windows\System32\notepad.exe");
            if p.is_file() {
                let info = product_info(p).expect("notepad.exe 应有版本资源");
                assert!(!info.0.is_empty());
                assert!(!info.1.is_empty());
            }
        }
    }
}