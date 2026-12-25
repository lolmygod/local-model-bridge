//! Windows 内核态只读查询：TCP 监听表（iphlpapi）与进程快照（ToolHelp32）。
//! 零第三方 crate：替代高频 `netstat -ano` / `tasklist` 子进程（每次创建进程 50–300ms）。
//! 返回 None 代表 API 不可用，由调用方回落到 netstat/tasklist 命令行，双保险。

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(
            p_tcp_table: *mut c_void,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> *mut c_void;
        fn Process32FirstW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: *mut c_void, lppe: *mut ProcessEntry32W) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_PID_LISTENER: u32 = 3;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const ERROR_SUCCESS: u32 = 0;
    const MIB_TCP_STATE_LISTEN: u32 = 2; // Windows MIB_TCP_STATE: CLOSED=1, LISTEN=2
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    /// 查指定端口处于 LISTENING 的 PID 列表（返回内核全部事实，不排除本进程；是否排除由调用方决定）。
    /// Some(v)：查询成功（空 v = 确实无人监听）；None：查询失败需回落。
    pub fn listening_pids(port: u16) -> Option<Vec<u32>> {
        unsafe {
            let mut size: u32 = 16 * 1024;
            let mut buf: Vec<u8> = Vec::new();
            let mut ret = 0u32;
            for _ in 0..4 {
                buf.resize(size as usize, 0);
                ret = GetExtendedTcpTable(
                    buf.as_mut_ptr() as *mut c_void,
                    &mut size,
                    0,
                    AF_INET,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                );
                if ret != ERROR_INSUFFICIENT_BUFFER { break; }
            }
            if ret != ERROR_SUCCESS || size < 4 { return None; }
            buf.resize(size as usize, 0);

            let ptr = buf.as_ptr();
            let num_entries = (ptr as *const u32).read_unaligned() as usize;
            // 表头 dwNumEntries 4 字节，MIB_TCPROW_OWNER_PID 每项 6 个 DWORD = 24 字节（4 字节对齐）
            const ROW_SIZE: usize = 24;
            if 4usize.checked_add(num_entries.checked_mul(ROW_SIZE)?)? > buf.len() { return None; }

            let mut out = Vec::new();
            for i in 0..num_entries {
                let row = (ptr.add(4 + i * ROW_SIZE)) as *const u32;
                let dw_state = row.add(0).read_unaligned();
                if dw_state != MIB_TCP_STATE_LISTEN { continue; }
                let local_port_raw = row.add(2).read_unaligned() & 0xFFFF;
                let row_port = u16::from_be(local_port_raw as u16);
                let pid = row.add(5).read_unaligned();
                if row_port == port && pid != 0 && !out.contains(&pid) {
                    out.push(pid);
                }
            }
            Some(out)
        }
    }

    /// 统计指定可执行文件名（不区分大小写）的运行进程数；Some(n)=成功，None=失败。
    pub fn count_process_image(image: &str) -> Option<usize> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() { return None; }
            let mut entry = ProcessEntry32W {
                dw_size: std::mem::size_of::<ProcessEntry32W>() as u32,
                cnt_usage: 0,
                th32_process_id: 0,
                th32_default_heap_id: 0,
                th32_module_id: 0,
                cnt_threads: 0,
                th32_parent_process_id: 0,
                pc_pri_class_base: 0,
                dw_flags: 0,
                sz_exe_file: [0u16; 260],
            };
            let mut count = 0usize;
            let mut ok = Process32FirstW(snap, &mut entry);
            while ok != 0 {
                let end = entry.sz_exe_file.iter().position(|&c| c == 0).unwrap_or(260);
                let name: String = String::from_utf16_lossy(&entry.sz_exe_file[..end]);
                if name.eq_ignore_ascii_case(image) { count += 1; }
                ok = Process32NextW(snap, &mut entry);
            }
            CloseHandle(snap);
            Some(count)
        }
    }
}

#[cfg(windows)]
#[allow(unused_imports)]
pub use imp::{count_process_image, listening_pids};

#[cfg(not(windows))]
pub fn listening_pids(_port: u16) -> Option<Vec<u32>> { None }
#[cfg(not(windows))]
pub fn count_process_image(_image: &str) -> Option<usize> { None }

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn native_tcp_table_finds_real_listener_pid() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let me = std::process::id();
        let pids = listening_pids(port).expect("GetExtendedTcpTable 可用");
        assert_eq!(pids, vec![me], "端口 {port} 的监听 PID 应精确为本进程 {me}");
        // 释放后应立即查不到（内核表直读，无 netstat 缓存延迟）
        drop(l);
        std::thread::sleep(std::time::Duration::from_millis(80));
        assert!(listening_pids(port).unwrap().is_empty());
    }

    #[test]
    fn native_process_count_matches_current_exe() {
        let exe = std::env::current_exe().unwrap();
        let name = exe.file_name().unwrap().to_string_lossy().to_string();
        let n = count_process_image(&name).expect("ToolHelp32 快照可用");
        assert!(n >= 1, "至少能找到当前测试进程 {name}");
        assert_eq!(count_process_image("definitely-not-running-lmb-xyz.exe"), Some(0));
    }
}
