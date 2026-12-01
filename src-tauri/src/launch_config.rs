//! 启动配置：程序本体旁边可选的 launch.local.json。
//!
//! 有这个文件就按里面的实例名与数据目录启动；没有就按默认方式启动。
//! 读取只看本体所在目录，与从哪里启动无关。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub(crate) const LAUNCH_CONFIG_FILE: &str = "launch.local.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchConfigFile {
    instance: Option<String>,
    data_dir: Option<String>,
    /// 只在开发期给前端开发服务器用；程序本身只校验它。
    dev_server_port: Option<u16>,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct LaunchConfig {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
}

static CURRENT: OnceLock<LaunchConfig> = OnceLock::new();

/// 读取本体旁边的启动配置，整个进程只读一次。
pub(crate) fn init() -> Result<&'static LaunchConfig, String> {
    let exe_dir = crate::app_layout::current_exe_dir()?;
    let config = load_from_dir(&exe_dir)?;
    Ok(CURRENT.get_or_init(|| config))
}

/// 返回启动时读到的配置；必须先在 main 里调用 init。
pub(crate) fn current() -> &'static LaunchConfig {
    CURRENT.get().expect("启动配置尚未初始化")
}

impl LaunchConfig {
    /// 有实例名时在基础标识后追加实例名，单实例锁因此按实例区分。
    pub(crate) fn desktop_identifier(&self, base: &str) -> String {
        match &self.instance {
            Some(instance) => format!("{base}.{instance}"),
            None => base.to_string(),
        }
    }

    pub(crate) fn data_dir_override(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    /// 实例根目录：指定了数据目录就用它，否则以程序本体为锚。
    pub(crate) fn instance_root(&self) -> Result<PathBuf, String> {
        match self.data_dir_override() {
            Some(dir) => Ok(dir.to_path_buf()),
            None => crate::app_layout::default_instance_root(),
        }
    }

    /// 内嵌浏览器内核的数据始终放在实例根目录下，不落到系统盘。
    pub(crate) fn configure_webview_dir(&self) -> Result<(), String> {
        let webview_dir = self.instance_root()?.join("webview2");
        fs::create_dir_all(&webview_dir)
            .map_err(|e| format!("创建浏览器内核数据目录 {} 失败: {e}", webview_dir.display()))?;
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", webview_dir);
        Ok(())
    }
}

fn load_from_dir(dir: &Path) -> Result<LaunchConfig, String> {
    let path = dir.join(LAUNCH_CONFIG_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LaunchConfig::default()),
        Err(error) => return Err(format!("读取启动配置 {} 失败: {error}", path.display())),
    };
    parse(&text).map_err(|error| format!("启动配置 {} 不合法: {error}", path.display()))
}

fn parse(text: &str) -> Result<LaunchConfig, String> {
    let file: LaunchConfigFile = serde_json::from_str(text).map_err(|error| error.to_string())?;
    if file.dev_server_port == Some(0) {
        return Err("devServerPort 不能为 0".to_string());
    }
    let instance = match file.instance {
        None => None,
        Some(raw) => {
            let value = raw.trim();
            if !is_valid_instance(value) {
                return Err(format!(
                    "instance {raw:?} 不合法：只能以字母或数字开头，且只含字母、数字、点、下划线、连字符"
                ));
            }
            Some(value.to_string())
        }
    };
    let data_dir = match file.data_dir {
        None => None,
        Some(raw) => {
            let path = PathBuf::from(raw.trim());
            if raw.trim().is_empty() || !path.is_absolute() {
                return Err(format!("dataDir {raw:?} 必须是绝对路径"));
            }
            Some(path)
        }
    };
    Ok(LaunchConfig { instance, data_dir })
}

fn is_valid_instance(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric() && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "com.fastwindow.aistudio";

    #[test]
    fn missing_file_means_default_launch() {
        let dir = std::env::temp_dir().join("launch-config-missing-probe");
        let config = load_from_dir(&dir).unwrap();
        assert_eq!(config, LaunchConfig::default());
        assert_eq!(config.desktop_identifier(BASE), BASE);
        assert_eq!(config.data_dir_override(), None);
    }

    #[test]
    fn instance_extends_identifier() {
        let config = parse(r#"{ "instance": "012-fix", "devServerPort": 20001 }"#).unwrap();
        assert_eq!(config.desktop_identifier(BASE), "com.fastwindow.aistudio.012-fix");
    }

    #[test]
    fn absolute_data_dir_is_used() {
        let dir = if cfg!(windows) { r"C:\dev-data\012-fix" } else { "/dev-data/012-fix" };
        let text = serde_json::json!({ "dataDir": dir }).to_string();
        let config = parse(&text).unwrap();
        assert_eq!(config.data_dir_override(), Some(Path::new(dir)));
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(parse(r#"{ "instance": "" }"#).is_err());
        assert!(parse(r#"{ "instance": "../prod" }"#).is_err());
        assert!(parse(r#"{ "dataDir": "relative/path" }"#).is_err());
        assert!(parse(r#"{ "devServerPort": 0 }"#).is_err());
        assert!(parse(r#"{ "unknown": 1 }"#).is_err());
        assert!(parse("not json").is_err());
    }
}
