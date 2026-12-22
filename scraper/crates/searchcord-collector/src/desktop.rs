//! Reveal a database in the desktop file manager.
use std::path::Path;

#[cfg(windows)]
pub fn reveal_database(path: &Path) -> bool {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        System::Com::{CoInitialize, CoTaskMemFree, CoUninitialize},
        UI::Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName},
    };

    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut item = ptr::null_mut();
    // SAFETY: The terminated name and output slot live through the synchronous
    // shell calls. Release the item and balance COM on this same worker thread.
    unsafe {
        if CoInitialize(ptr::null()) < 0 {
            return false;
        }
        let parsed = SHParseDisplayName(
            name.as_ptr(),
            ptr::null_mut(),
            &mut item,
            0,
            ptr::null_mut(),
        );
        // A zero child count selects the single absolute item in its parent.
        let shown = parsed >= 0
            && !item.is_null()
            && SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0) >= 0;
        CoTaskMemFree(item.cast());
        CoUninitialize();
        shown
    }
}

#[cfg(not(windows))]
pub fn reveal_database(path: &Path) -> bool {
    use std::process::{Command, Stdio};

    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "macos")]
    command.arg("-R").arg(path);

    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new("xdg-open");
    #[cfg(not(target_os = "macos"))]
    {
        let Some(folder) = path.parent() else {
            return false;
        };
        command.arg(folder);
    }

    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}
