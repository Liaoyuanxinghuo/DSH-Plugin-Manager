//! 原生 Authenticode 签名校验（WinVerifyTrust + 证书主体），替代 PowerShell `Get-AuthenticodeSignature`。
//! 不创建任何子进程，避免被 360 等安全软件拦截。

use std::path::Path;

#[cfg(windows)]
pub fn verify_signature_subject(path: &Path) -> Result<String, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Security::Cryptography::{
        CertGetNameStringW, CERT_NAME_RDN_TYPE, CERT_NAME_SIMPLE_DISPLAY_TYPE,
    };
    use windows::Win32::Security::WinTrust::*;

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        hFile: Default::default(),
        pgKnownSubject: std::ptr::null_mut(),
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let mut wtd = WINTRUST_DATA {
        cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut file_info,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        ..Default::default()
    };

    let hwnd = HWND(std::ptr::null_mut());
    let status = unsafe { WinVerifyTrustEx(hwnd, &mut action, &mut wtd) };

    let mut subject = String::new();
    if status == 0 {
        unsafe {
            let pdata = WTHelperProvDataFromStateData(wtd.hWVTStateData);
            if !pdata.is_null() {
                let psgnr = WTHelperGetProvSignerFromChain(pdata, 0, false, 0);
                if !psgnr.is_null() {
                    let pcert = WTHelperGetProvCertFromChain(psgnr, 0);
                    if !pcert.is_null() && !(*pcert).pCert.is_null() {
                        let cert = (*pcert).pCert;
                        let read_name = |ty: u32| -> String {
                            let len = CertGetNameStringW(cert, ty, 0, None, None);
                            if len <= 1 {
                                return String::new();
                            }
                            let mut buf = vec![0u16; len as usize];
                            let n = CertGetNameStringW(cert, ty, 0, None, Some(&mut buf));
                            if n <= 1 {
                                return String::new();
                            }
                            String::from_utf16_lossy(&buf[..(n - 1) as usize])
                        };
                        let simple = read_name(CERT_NAME_SIMPLE_DISPLAY_TYPE);
                        let is_deepseek = |s: &str| {
                            s.to_ascii_lowercase().contains("deepseek") || s.contains("深度求索")
                        };
                        if is_deepseek(&simple) {
                            subject = simple;
                        } else {
                            let rdn = read_name(CERT_NAME_RDN_TYPE);
                            subject = match (simple.is_empty(), rdn.is_empty()) {
                                (false, false) => format!("{simple} / {rdn}"),
                                (false, true) => simple,
                                (true, false) => rdn,
                                (true, true) => String::new(),
                            };
                        }
                    }
                }
            }
        }
    }

    // 关闭 WinVerifyTrust 状态数据（避免句柄泄漏）
    wtd.dwStateAction = WTD_STATEACTION_CLOSE;
    let _ = unsafe { WinVerifyTrustEx(hwnd, &mut action, &mut wtd) };

    if status != 0 {
        return Err(format!("签名无效（WinVerifyTrust=0x{:08X}）", status as u32));
    }
    if subject.trim().is_empty() {
        return Err("无法读取签名者信息".to_string());
    }
    Ok(subject.trim().to_string())
}

#[cfg(not(windows))]
pub fn verify_signature_subject(_path: &Path) -> Result<String, String> {
    Err("仅支持 Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_signature_is_rejected() {
        // 临时文本文件没有数字签名
        let p = std::env::temp_dir().join(format!(
            "dshpm-verify-test-{}-{}.txt",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&p, b"not signed").unwrap();
        assert!(verify_signature_subject(&p).is_err());
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn reads_signer_of_system_binary() {
        #[cfg(windows)]
        {
            #[cfg(windows)]
        {
            // 系统 cmd/notepad 是 Catalog 签名，WinVerifyTrust 文件校验会报无签名；
            // 用通常为 Authenticode 签名的浏览器 exe 做验证（存在时才测）。
            for path in [
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            ] {
                if Path::new(path).is_file() {
                    let subj = verify_signature_subject(Path::new(path))
                        .expect("已签名浏览器应有有效签名");
                    assert!(!subj.is_empty());
                    break;
                }
            }
        }
        }
    }
}