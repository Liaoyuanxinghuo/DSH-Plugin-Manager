//! 最小 ASAR 只读解析（官方 DSH Desktop 的运行时打包在 `resources/app.asar` 里）。
//!
//! 格式：`u32[0]=4`（pickle 头）、`u32[4]=header_size`、`u32[12]=json_len`、
//! JSON 从偏移 16 开始；数据区起点 = `8 + header_size`，文件 offset 相对数据区。
//! 只用于读取 `package.json` / `cordis.patch.yml` 这类小文本，不整包解压。

use serde_json::Value;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub struct AsarArchive {
    path: PathBuf,
    data_base: u64,
    root: Value,
}

fn u64_of(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
}

impl AsarArchive {
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut f = File::open(path).map_err(|e| format!("打开 asar 失败: {e}"))?;
        let mut b4 = [0u8; 4];
        f.seek(SeekFrom::Start(4))
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        f.read_exact(&mut b4)
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        let header_size = u32::from_le_bytes(b4) as u64;
        f.seek(SeekFrom::Start(12))
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        f.read_exact(&mut b4)
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        let json_len = u32::from_le_bytes(b4) as usize;
        if json_len == 0 || json_len > 64 * 1024 * 1024 {
            return Err(format!("asar 头长度异常: {json_len}"));
        }
        f.seek(SeekFrom::Start(16))
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        let mut json = vec![0u8; json_len];
        f.read_exact(&mut json)
            .map_err(|e| format!("读取 asar 头失败: {e}"))?;
        let root: Value = serde_json::from_slice(&json).map_err(|e| format!("解析 asar 头失败: {e}"))?;
        Ok(Self {
            path: path.to_path_buf(),
            data_base: 8 + header_size,
            root,
        })
    }

    fn node(&self, rel: &str) -> Option<&Value> {
        let mut cur = &self.root;
        for part in rel.split(['/', '\\']).filter(|s| !s.is_empty()) {
            if part == "." || part == ".." {
                return None;
            }
            cur = cur.get("files")?.get(part)?;
        }
        Some(cur)
    }

    /// 列出目录下的直接子项（文件名 / 目录名）
    pub fn list_dir(&self, rel: &str) -> Vec<String> {
        self.node(rel)
            .and_then(|n| n.get("files"))
            .and_then(|f| f.as_object())
            .map(|o| o.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// 读取一个文本文件；不存在 / 是目录 / 越界时返回 None
    pub fn read_text(&self, rel: &str) -> Option<String> {
        let n = self.node(rel)?;
        let size = u64_of(n.get("size")?)?;
        let offset = u64_of(n.get("offset")?)?;
        if size > 16 * 1024 * 1024 {
            return None;
        }
        let mut f = File::open(&self.path).ok()?;
        f.seek(SeekFrom::Start(self.data_base + offset)).ok()?;
        let mut buf = vec![0u8; size as usize];
        f.read_exact(&mut buf).ok()?;
        Some(String::from_utf8_lossy(&buf).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// 造一个只含一个文件的迷你 asar，验证头解析与读取
    #[test]
    fn reads_minimal_asar() {
        let dir = std::env::temp_dir().join(format!("dshpm-asar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app.asar");
        let json = serde_json::json!({
            "files": {
                "dsh": { "files": {
                    "node_modules": { "files": {
                        "@deepseek-ai": { "files": {
                            "dsh-base": { "files": {
                                "hello.txt": { "size": 5, "offset": "0" }
                            }}
                        }}
                    }}
                }}
            }
        });
        let json_text = serde_json::to_string(&json).unwrap();
        let json_len = json_text.len();
        let pad = (4 - (json_len % 4)) % 4;
        let header_size = 8 + json_len + pad;
        let mut f = File::create(&path).unwrap();
        f.write_all(&4u32.to_le_bytes()).unwrap();
        f.write_all(&(header_size as u32).to_le_bytes()).unwrap();
        f.write_all(&(json_len as u32 + 7).to_le_bytes()).unwrap();
        f.write_all(&(json_len as u32).to_le_bytes()).unwrap();
        f.write_all(json_text.as_bytes()).unwrap();
        f.write_all(&vec![0u8; pad]).unwrap();
        f.write_all(b"hello").unwrap();
        drop(f);

        let a = AsarArchive::open(&path).unwrap();
        assert_eq!(
            a.list_dir("dsh/node_modules/@deepseek-ai"),
            vec!["dsh-base".to_string()]
        );
        assert_eq!(
            a.read_text("dsh/node_modules/@deepseek-ai/dsh-base/hello.txt")
                .as_deref(),
            Some("hello")
        );
        assert!(a.read_text("dsh/node_modules/@deepseek-ai/dsh-base/../secret").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
