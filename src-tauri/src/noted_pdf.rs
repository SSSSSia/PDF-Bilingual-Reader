//! 从本机后端流式接收一个批注副本。只创建新文件，避免保存框误选原文或已有副本。
use crate::commands::AppState;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

struct PendingPdf {
    path: PathBuf,
    handle: Option<File>,
    header: Vec<u8>,
}

impl PendingPdf {
    fn open(path: &Path) -> Result<Self, String> {
        let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("");
        if !path.is_absolute() || !ext.eq_ignore_ascii_case("pdf") {
            return Err("请选择 PDF 副本的完整保存路径".into());
        }
        let file = File::create_new(path).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => {
                "为保护原文件，请换一个未使用的 PDF 文件名".to_owned()
            }
            _ => format!("无法创建 PDF 副本，{e}"),
        })?;
        Ok(Self {
            path: path.to_path_buf(),
            handle: Some(file),
            header: Vec::new(),
        })
    }

    fn append(&mut self, buf: &[u8]) -> Result<(), String> {
        let n = (5 - self.header.len()).min(buf.len());
        self.header.extend_from_slice(&buf[..n]);
        self.handle
            .as_mut()
            .unwrap()
            .write_all(buf)
            .map_err(|e| format!("写入副本失败，{e}"))
    }

    fn finish(mut self, expected: u64) -> Result<(), String> {
        let f = self.handle.as_ref().unwrap();
        if self.header != b"%PDF-" || f.metadata().map_err(|e| e.to_string())?.len() != expected {
            return Err("收到的 PDF 数据不完整，请重试".into());
        }
        f.sync_all().map_err(|e| format!("无法保存副本，{e}"))?;
        self.handle.take();
        Ok(())
    }
}

impl Drop for PendingPdf {
    fn drop(&mut self) {
        if let Some(file) = self.handle.take() {
            drop(file);
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn export_noted_pdf(
    state: tauri::State<'_, AppState>,
    doc_id: String,
    revision: u64,
    path: PathBuf,
) -> Result<[usize; 2], String> {
    if doc_id.len() != 16 || !doc_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("无效文献编号".into());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .post(format!("{}/api/notes/{doc_id}/pdf", state.fastapi_url))
        .json(&serde_json::json!({"revision": revision}))
        .send()
        .await
        .map_err(|_| "本地服务未响应，请稍后重试")?;
    if !response.status().is_success() {
        let error = response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        return Err(error["detail"]
            .as_str()
            .unwrap_or("无法导出 PDF 批注")
            .to_owned());
    }
    let size = response.content_length().ok_or("未能确认 PDF 副本的大小")?;
    let counts = ["x-note-highlights", "x-note-comments"].map(|key| {
        response
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .and_then(|n| n.parse().ok())
            .unwrap_or(0)
    });
    let mut pdf = PendingPdf::open(&path)?;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "下载副本时连接中断，请重试")?
    {
        pdf.append(&chunk)?;
    }
    pdf.finish(size)?;
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("阅读批注-{}-{}.pdf", std::process::id(), name))
    }

    #[test]
    fn existing_source_is_never_replaced() {
        let path = output("original");
        let mut file = std::fs::File::create_new(&path).unwrap();
        file.write_all(b"existing original").unwrap();
        drop(file);
        assert!(PendingPdf::open(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"existing original");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn invalid_paths_and_incomplete_streams_leave_no_file() {
        let path = output("incomplete");
        assert!(PendingPdf::open(Path::new("relative.pdf")).is_err());
        assert!(PendingPdf::open(&path.with_extension("md")).is_err());
        let mut pdf = PendingPdf::open(&path).unwrap();
        pdf.append(b"%PDF-1.7").unwrap();
        assert!(pdf.finish(100).is_err());
        assert!(!path.exists());
        let mut pdf = PendingPdf::open(&path).unwrap();
        pdf.append(b"wrong").unwrap();
        assert!(pdf.finish(5).is_err());
        assert!(!path.exists());
        drop(PendingPdf::open(&path).unwrap());
        assert!(!path.exists());
    }

    #[test]
    fn write_chunks_to_a_new_unicode_path() {
        let path = output("copy");
        let mut pdf = PendingPdf::open(&path).unwrap();
        pdf.append(b"%P").unwrap();
        pdf.append(b"DF-1.7\n").unwrap();
        pdf.finish(9).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"%PDF-1.7\n");
        std::fs::remove_file(path).unwrap();
    }
}
