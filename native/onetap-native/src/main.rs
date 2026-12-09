use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::path::Path;

#[cfg(windows)]
mod win32 {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetLogicalDrives() -> u32;
        pub fn GetVolumeInformationW(
            lpRootPathName: *const u16,
            lpVolumeNameBuffer: *mut u16,
            nVolumeNameSize: u32,
            lpVolumeSerialNumber: *mut u32,
            lpMaximumComponentLength: *mut u32,
            lpFileSystemFlags: *mut u32,
            lpFileSystemNameBuffer: *mut u16,
            nFileSystemNameSize: u32,
        ) -> i32;
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn get_volume_labels_json() -> String {
    let mut items: Vec<String> = Vec::new();

    #[cfg(windows)]
    unsafe {
        let mask = win32::GetLogicalDrives();
        for i in 0..26u32 {
            if (mask & (1 << i)) == 0 {
                continue;
            }
            let letter_char = (b'A' + i as u8) as char;
            let root_utf16: [u16; 4] = [letter_char as u16, b':' as u16, b'\\' as u16, 0];
            let mut label_buf: [u16; 261] = [0; 261];
            let ok = win32::GetVolumeInformationW(
                root_utf16.as_ptr(),
                label_buf.as_mut_ptr(),
                label_buf.len() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            );
            let label = if ok != 0 {
                let len = label_buf.iter().position(|&c| c == 0).unwrap_or(0);
                String::from_utf16_lossy(&label_buf[..len]).trim().to_string()
            } else {
                String::new()
            };
            items.push(format!(
                "{{\"driveLetter\":{},\"label\":{}}}",
                json_escape(&letter_char.to_string()),
                json_escape(&label)
            ));
        }
    }

    format!("[{}]", items.join(","))
}

fn get_mp4_duration_sec(file_path: &str) -> f64 {
    let mut file = match File::open(file_path) {
        Ok(f) => f,
        Err(_) => return 0.0,
    };

    let file_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => return 0.0,
    };

    let mut pos: u64 = 0;
    let mut header = [0u8; 8];

    while pos + 8 <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() || file.read_exact(&mut header).is_err() {
            return 0.0;
        }

        let mut size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        let box_type = &header[4..8];
        let mut header_size: u64 = 8;

        if size == 1 {
            let mut ext = [0u8; 8];
            if file.read_exact(&mut ext).is_err() {
                return 0.0;
            }
            size = u64::from_be_bytes(ext);
            header_size = 16;
        } else if size == 0 {
            size = file_len - pos;
        }

        if size < header_size {
            return 0.0;
        }

        if box_type == b"moov" {
            let moov_end = pos.saturating_add(size).min(file_len);
            let mut inner_pos = pos + header_size;

            while inner_pos + 8 <= moov_end {
                if file.seek(SeekFrom::Start(inner_pos)).is_err()
                    || file.read_exact(&mut header).is_err()
                {
                    return 0.0;
                }
                let mut inner_size =
                    u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
                let inner_type = &header[4..8];
                let mut inner_hdr: u64 = 8;

                if inner_size == 1 {
                    let mut ext = [0u8; 8];
                    if file.read_exact(&mut ext).is_err() {
                        return 0.0;
                    }
                    inner_size = u64::from_be_bytes(ext);
                    inner_hdr = 16;
                } else if inner_size == 0 {
                    inner_size = moov_end - inner_pos;
                }

                if inner_size < inner_hdr {
                    return 0.0;
                }

                if inner_type == b"mvhd" {
                    let mut mvhd_buf = [0u8; 32];
                    let to_read = (inner_size - inner_hdr).min(32) as usize;
                    if file.read_exact(&mut mvhd_buf[..to_read]).is_err() {
                        return 0.0;
                    }
                    let version = mvhd_buf[0];
                    if version == 0 && to_read >= 20 {
                        let timescale = u32::from_be_bytes([
                            mvhd_buf[12],
                            mvhd_buf[13],
                            mvhd_buf[14],
                            mvhd_buf[15],
                        ]);
                        let duration = u32::from_be_bytes([
                            mvhd_buf[16],
                            mvhd_buf[17],
                            mvhd_buf[18],
                            mvhd_buf[19],
                        ]);
                        if timescale > 0 {
                            return duration as f64 / timescale as f64;
                        }
                    } else if version == 1 && to_read >= 32 {
                        let timescale = u32::from_be_bytes([
                            mvhd_buf[20],
                            mvhd_buf[21],
                            mvhd_buf[22],
                            mvhd_buf[23],
                        ]);
                        let duration = u64::from_be_bytes([
                            mvhd_buf[24],
                            mvhd_buf[25],
                            mvhd_buf[26],
                            mvhd_buf[27],
                            mvhd_buf[28],
                            mvhd_buf[29],
                            mvhd_buf[30],
                            mvhd_buf[31],
                        ]);
                        if timescale > 0 {
                            return duration as f64 / timescale as f64;
                        }
                    }
                    return 0.0;
                }

                inner_pos = inner_pos.saturating_add(inner_size);
            }
            return 0.0;
        }

        pos = pos.saturating_add(size);
    }

    0.0
}

fn fast_scan_dir_summary_json(root_path: &str) -> String {
    let mut file_count: u64 = 0;
    let mut dir_count: u64 = 0;
    let mut total_bytes: u64 = 0;

    let mut stack = vec![Path::new(root_path).to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.is_dir() {
                dir_count += 1;
                stack.push(entry.path());
            } else if meta.is_file() {
                file_count += 1;
                total_bytes += meta.len();
            }
        }
    }

    format!(
        "{{\"fileCount\":{},\"dirCount\":{},\"totalBytes\":{}}}",
        file_count, dir_count, total_bytes
    )
}

fn dispatch(cmd: &str, arg: &str) -> String {
    match cmd {
        "volume-labels" => get_volume_labels_json(),
        "mp4-duration" => format!("{{\"duration\":{}}}", get_mp4_duration_sec(arg)),
        "dir-summary" => fast_scan_dir_summary_json(arg),
        _ => "{\"error\":\"unknown command\"}".to_string(),
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() >= 2 && args[1] == "--worker" {
        let stdin = io::stdin();
        let mut stdout = io::stdout();
        for line in stdin.lock().lines().flatten() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            // Protocol: <id>\t<cmd>\t<arg>
            let parts: Vec<&str> = trimmed.splitn(3, '\t').collect();
            let id = parts.first().copied().unwrap_or("0");
            let cmd = parts.get(1).copied().unwrap_or("");
            let arg = parts.get(2).copied().unwrap_or("");
            let res = dispatch(cmd, arg);
            let _ = writeln!(stdout, "{}\t{}", id, res);
            let _ = stdout.flush();
        }
        return;
    }

    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("");
    let arg = args.get(2).map(|s| s.as_str()).unwrap_or("");
    println!("{}", dispatch(cmd, arg));
}
