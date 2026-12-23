//! 桌面壁纸平均亮度采样模块。
//!
//! 仅读取 `NSWorkspace.desktopImageURLForScreen` 返回的壁纸文件，
//! 无需触发 macOS 屏幕录制隐私权限弹窗。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

/// 壁纸亮度阈值：低于此值时判定为暗壁纸，自动启用暗调玻璃。
pub(crate) const DARK_LUMINANCE_THRESHOLD: f64 = 0.58;

struct CachedWallpaper {
    path: PathBuf,
    modified: Option<SystemTime>,
    resolved: &'static str,
}

static CACHE: Mutex<Option<CachedWallpaper>> = Mutex::new(None);

/// 按 WCAG 相对亮度权重计算 RGBA 像素数组的平均亮度（0.0 = 纯黑，1.0 = 纯白）。
pub(crate) fn compute_average_luminance(rgba: &[u8]) -> Option<f64> {
    let mut sum = 0.0_f64;
    let mut count = 0_usize;
    for px in rgba.chunks_exact(4) {
        if px[3] < 16 {
            continue;
        }
        let r = f64::from(px[0]) / 255.0;
        let g = f64::from(px[1]) / 255.0;
        let b = f64::from(px[2]) / 255.0;
        sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        count += 1;
    }
    if count == 0 {
        None
    } else {
        Some(sum / count as f64)
    }
}

/// 根据壁纸平均亮度选择小组件玻璃外观。
pub(crate) fn choose_appearance_for_luminance(luminance: f64) -> &'static str {
    if luminance < DARK_LUMINANCE_THRESHOLD {
        "dark"
    } else {
        "light-silver"
    }
}

/// 读取并解码指定壁纸文件的平均亮度，失败时返回 `None`。
fn sample_wallpaper_file(path: &Path) -> Option<f64> {
    let img = image::open(path).ok()?;
    let thumb = img.thumbnail_exact(64, 36).to_rgba8();
    compute_average_luminance(thumb.as_raw())
}

/// 获取主屏壁纸文件路径（仅 macOS）。
#[cfg(target_os = "macos")]
fn main_screen_wallpaper_path() -> Option<PathBuf> {
    use objc2_app_kit::{NSScreen, NSWorkspace};
    use objc2_foundation::MainThreadMarker;

    let mtm = MainThreadMarker::new()?;
    let screen = NSScreen::mainScreen(mtm)?;
    let workspace = NSWorkspace::sharedWorkspace();
    let url = workspace.desktopImageURLForScreen(&screen)?;
    let path_str = url.path()?;
    Some(PathBuf::from(path_str.to_string()))
}

/// 检测当前主屏壁纸并映射为 `dark` 或 `light-silver`；无法读取或解码时安全回退为 `dark`。
pub(crate) fn detect_wallpaper_appearance() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        let Some(path) = main_screen_wallpaper_path() else {
            return "dark";
        };
        let modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        if let Ok(guard) = CACHE.lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.path == path && cached.modified == modified {
                    return cached.resolved;
                }
            }
        }
        let resolved = sample_wallpaper_file(&path)
            .map(choose_appearance_for_luminance)
            .unwrap_or("dark");
        if let Ok(mut guard) = CACHE.lock() {
            *guard = Some(CachedWallpaper {
                path,
                modified,
                resolved,
            });
        }
        resolved
    }
    #[cfg(not(target_os = "macos"))]
    {
        "dark"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_luminance_for_black_white_and_midgray() {
        let black = [0, 0, 0, 255, 0, 0, 0, 255];
        let white = [255, 255, 255, 255];
        let mid = [128, 128, 128, 255];
        assert!((compute_average_luminance(&black).unwrap() - 0.0).abs() < 1e-6);
        assert!((compute_average_luminance(&white).unwrap() - 1.0).abs() < 1e-6);
        assert!((compute_average_luminance(&mid).unwrap() - 128.0 / 255.0).abs() < 1e-3);
        assert_eq!(compute_average_luminance(&[255, 255, 255, 0]), None);
    }

    #[test]
    fn chooses_appearance_by_threshold() {
        assert_eq!(choose_appearance_for_luminance(0.1), "dark");
        assert_eq!(choose_appearance_for_luminance(0.57), "dark");
        assert_eq!(choose_appearance_for_luminance(0.58), "light-silver");
        assert_eq!(choose_appearance_for_luminance(0.92), "light-silver");
    }
}
