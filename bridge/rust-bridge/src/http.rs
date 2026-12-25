//! 零依赖 HTTP/1.1：带超时/体积上限的请求解析 + 内部 JSON GET + 原字节反向代理。
//!
//! 设计判据：
//! - 读请求用自研前缀读取器 + BufReader：既不会预读丢字节，也不用逐字节 syscall。
//! - Expect: 100-continue：体积检查通过后先回客户端 100；转发上游时剥掉 Expect，避免上游再回 100。
//! - 响应上游 1xx（100 Continue 等）跳过，只把最终响应头原样写给客户端；SSE chunk 帧不解析不重编码。
//! - 入站 socket 一律有读/写超时，Content-Length / chunked 都有上限，防半开连接与 OOM。

use std::collections::HashSet;
use std::io::{self, BufRead, BufReader, IoSlice, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::types::BridgeError;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_HEADER_LINES_BYTES: usize = 64 * 1024;
const MAX_PROXY_TIMEOUT_SECS: u64 = 600;

#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String, // 原始 request-target（含 query，供原样转发）
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// 去掉 query 的路由匹配路径（只用于本地路由表，转发上游用完整 path）。
    pub fn route(&self) -> &str { self.path.split('?').next().unwrap_or(&self.path) }
}

#[derive(Debug)]
pub struct ReadError {
    pub status: u16,
    pub message: String,
}
impl ReadError {
    fn new(status: u16, msg: impl Into<String>) -> Self { Self { status, message: msg.into() } }
}

#[derive(Debug)]
pub struct ProxyFailure {
    /// true = 已经开始向客户端写响应（绝不能再补写 JSON 错误头）；false = 还没碰客户端，可回 502。
    pub started: bool,
    pub error: BridgeError,
}

struct Prefixed<'a> {
    rest: std::io::Cursor<Vec<u8>>,
    inner: &'a mut TcpStream,
}
impl<'a> Read for Prefixed<'a> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.rest.read(buf)?;
        if n > 0 { Ok(n) } else { self.inner.read(buf) }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4);
    let lf = buf.windows(2).position(|w| w == b"\n\n").map(|i| i + 2);
    match (crlf, lf) { (Some(a), Some(b)) => Some(a.min(b)), (Some(a), None) => Some(a), (None, b) => b }
}

fn io_read_err(e: io::Error) -> ReadError {
    match e.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => ReadError::new(408, "读取请求超时"),
        _ => ReadError::new(400, format!("连接读取失败: {e}")),
    }
}

fn header_line_of(line: &[u8]) -> Option<(String, String)> {
    let text = std::str::from_utf8(line).ok()?;
    let at = text.find(':')?;
    Some((text[..at].trim().to_string(), text[at + 1..].trim().to_string()))
}

/// 解析 Content-Length：重复且不一致直接 400（防请求走私）。
fn content_length_of(headers: &[(String, String)]) -> Result<Option<usize>, String> {
    let vals: Vec<&str> = headers.iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.trim()).collect();
    if vals.is_empty() { return Ok(None); }
    if vals.iter().any(|v| *v != vals[0]) { return Err("冲突的 Content-Length".into()); }
    vals[0].parse::<usize>().map(Some).map_err(|_| "非法 Content-Length".into())
}

fn is_chunked_headers(headers: &[(String, String)]) -> bool {
    headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
        .any(|(_, v)| v.to_ascii_lowercase().contains("chunked"))
}

#[allow(dead_code)]
pub fn read_request(stream: &mut TcpStream, max_body_bytes: usize) -> Result<Request, ReadError> {
    read_request_with_timeout(stream, max_body_bytes, Duration::from_secs(15))
}

/// 与 read_request 相同，但允许调用方指定请求头读取超时（用于慢连接洪峰下的急停降级通道）。
pub fn read_request_with_timeout(
    stream: &mut TcpStream, max_body_bytes: usize, head_timeout: Duration,
) -> Result<Request, ReadError> {
    stream.set_read_timeout(Some(head_timeout)).ok();
    let mut raw = Vec::with_capacity(1024);
    let header_end = loop {
        if let Some(end) = find_header_end(&raw) { break end; }
        if raw.len() > MAX_HEADER_BYTES { return Err(ReadError::new(431, "请求头过大")); }
        let mut tmp = [0u8; 4096];
        let n = stream.read(&mut tmp).map_err(io_read_err)?;
        if n == 0 { return Err(ReadError::new(400, "请求头提前结束")); }
        raw.extend_from_slice(&tmp[..n]);
    };

    let head_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = head_text.split('\n');
    let first = lines.next().unwrap_or("").trim_end_matches('\r');
    let mut parts = first.split_whitespace();
    let method = parts.next().ok_or_else(|| ReadError::new(400, "无请求方法"))?.to_string();
    let path = parts.next().ok_or_else(|| ReadError::new(400, "无请求路径"))?.to_string();
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/") || !path.starts_with('/')
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
        || path.len() > MAX_HEADER_BYTES
    {
        return Err(ReadError::new(400, "请求行非法"));
    }

    let mut headers = Vec::new();
    for line in lines {
        let line = line.trim_end_matches('\r');
        if line.is_empty() { continue; }
        if let Some(h) = header_line_of(line.as_bytes()) { headers.push(h); }
    }

    let chunked = is_chunked_headers(&headers);
    let cl = content_length_of(&headers).map_err(|m| ReadError::new(400, m))?;
    if chunked && cl.is_some() { return Err(ReadError::new(400, "Content-Length 与 chunked 冲突")); }
    if let Some(n) = cl {
        if n > max_body_bytes { return Err(ReadError::new(413, "请求体超过体积上限")); }
    }

    let leftover = raw[header_end..].to_vec();
    // 体积已检查合格，客户端若在等 100 Continue 现在可以发 body。
    let expect_continue = headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("expect")
        && v.to_ascii_lowercase().contains("100-continue"));
    if expect_continue {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").map_err(io_read_err)?;
        stream.flush().map_err(io_read_err)?;
    }

    stream.set_read_timeout(Some(Duration::from_secs(60))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(60))).ok();
    let mut reader = BufReader::new(Prefixed { rest: std::io::Cursor::new(leftover), inner: stream });
    let body = if chunked {
        read_chunked_body(&mut reader, max_body_bytes).map_err(|(s, m)| ReadError::new(s, m))?
    } else {
        let n = cl.unwrap_or(0);
        let mut v = vec![0u8; n];
        if n > 0 { reader.read_exact(&mut v).map_err(io_read_err)?; }
        v
    };
    drop(reader);
    stream.set_read_timeout(None).ok();

    Ok(Request { method, path, headers, body })
}

/// 读一行（最多 max 字节），供 BufReader 流使用。
fn read_line_limited<R: BufRead>(r: &mut R, max: usize) -> io::Result<Vec<u8>> {
    let mut line = Vec::with_capacity(128);
    loop {
        if line.len() > max { return Err(io::Error::new(io::ErrorKind::InvalidData, "行超长")); }
        let buf = r.fill_buf()?;
        if buf.is_empty() { break; }
        let take = match buf.iter().position(|&c| c == b'\n') {
            Some(p) => p + 1,
            None => buf.len(),
        };
        line.extend_from_slice(&buf[..take]);
        r.consume(take);
        if take > 0 && line.last() == Some(&b'\n') { break; }
    }
    Ok(line)
}

/// 解码 HTTP chunked 体（返回 (状态码, 错误说明) 便于请求与内部响应共用）。
fn read_chunked_body<R: BufRead>(r: &mut R, limit: usize) -> Result<Vec<u8>, (u16, String)> {
    let mut out = Vec::new();
    loop {
        let line = read_line_limited(r, 8192).map_err(|e| (400, format!("读 chunk 头失败: {e}")))?;
        if line.is_empty() { return Err((400, "chunk 提前结束".into())); }
        let text = String::from_utf8_lossy(&line);
        let hex = text.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex, 16).map_err(|_| (400, "非法 chunk 长度".into()))?;
        if size == 0 {
            for _ in 0..100 {
                let t = read_line_limited(r, 8192).map_err(|e| (400, format!("读 trailer 失败: {e}")))?;
                if t.is_empty() || t == b"\r\n" || t == b"\n" { return Ok(out); }
            }
            return Err((400, "trailer 行数过多".into()));
        }
        if out.len().saturating_add(size) > limit { return Err((413, "chunked 体积超限".into())); }
        let mut chunk = vec![0u8; size];
        r.read_exact(&mut chunk).map_err(|e| (400, format!("读 chunk 体失败: {e}")))?;
        out.extend_from_slice(&chunk);
        let end = read_line_limited(r, 8).map_err(|e| (400, format!("读 chunk 尾失败: {e}")))?;
        if end != b"\r\n" && end != b"\n" { return Err((400, "chunk 后缺换行".into())); }
    }
}

pub fn connect(host: &str, port: u16, timeout: Duration) -> io::Result<TcpStream> {
    let addr = (host, port).to_socket_addrs()?.next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no addr"))?;
    let stream = TcpStream::connect_timeout(&addr, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.set_nodelay(true)?;
    Ok(stream)
}

/// 写完整多个 IoSlice：write_vectored 不保证一次写全所有 buffer，循环推进直到全部写完。
pub fn write_all_vectored(stream: &mut TcpStream, bufs: &mut [IoSlice<'_>]) -> io::Result<()> {
    let mut i = 0;
    while i < bufs.len() {
        if bufs[i..].iter().all(|b| b.is_empty()) { break; }
        let n = stream.write_vectored(&bufs[i..])?;
        if n == 0 { return Err(io::Error::new(io::ErrorKind::WriteZero, "写入返回 0")); }
        let mut left = n;
        while left > 0 && i < bufs.len() {
            if left >= bufs[i].len() { left -= bufs[i].len(); i += 1; }
            else { bufs[i].advance(left); left = 0; }
        }
    }
    Ok(())
}

/// 读上游响应头：跳过 100/102/103 等 1xx 临时响应，返回最终 (status, 原始头字节)。
/// body 字节全部留在 BufReader `r` 中（包括已预读部分），调用方直接从 r 消费即可，绝不重复/丢失。
pub fn read_response_head<R: BufRead>(r: &mut R) -> Result<(u16, Vec<u8>), BridgeError> {
    for _ in 0..8 {
        let first = read_line_limited(r, 16384)
            .map_err(|e| BridgeError::Upstream(format!("读状态行失败: {e}")))?;
        if first.is_empty() { return Err(BridgeError::Upstream("响应提前结束".into())); }
        let status: u16 = String::from_utf8_lossy(&first).split_whitespace().nth(1)
            .and_then(|s| s.parse().ok()).unwrap_or(0);
        if !(100..=599).contains(&status) {
            return Err(BridgeError::Upstream(format!("非法 HTTP 状态行: {}", String::from_utf8_lossy(&first))));
        }
        let mut head = Vec::with_capacity(512);
        head.extend_from_slice(&first);
        loop {
            let line = read_line_limited(r, 16384)
                .map_err(|e| BridgeError::Upstream(format!("读响应头失败: {e}")))?;
            if line.is_empty() { return Err(BridgeError::Upstream("响应头提前结束".into())); }
            let is_end = line == b"\r\n" || line == b"\n";
            head.extend_from_slice(&line);
            if head.len() > MAX_HEADER_LINES_BYTES {
                return Err(BridgeError::Upstream("响应头过大".into()));
            }
            if is_end { break; }
        }
        // 1xx（除 101 升级）只是中间通知，继续读下一份最终响应头
        if status >= 100 && status < 200 && status != 101 { continue; }
        return Ok((status, head));
    }
    Err(BridgeError::Upstream("1xx 临时响应过多".into()))
}

fn response_header_value(head: &[u8], name: &str) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    for line in text.split('\n').skip(1) {
        if let Some((k, v)) = line.trim_end_matches('\r').split_once(':') {
            if k.trim().eq_ignore_ascii_case(name) { return Some(v.trim().to_string()); }
        }
    }
    None
}

/// 读完整内部响应 body（支持 Content-Length 与 chunked；支持 keep-alive 下按长度精确读取）。
fn read_response_body<R: BufRead>(r: &mut R, head: &[u8], limit: usize) -> Result<Vec<u8>, BridgeError> {
    let transfer = response_header_value(head, "transfer-encoding").unwrap_or_default();
    if transfer.to_ascii_lowercase().contains("chunked") {
        return read_chunked_body(r, limit)
            .map_err(|(s, m)| BridgeError::Invalid(format!("上游分块响应错误({s}): {m}")));
    }
    if let Some(cl) = response_header_value(head, "content-length") {
        let n: usize = cl.parse().map_err(|_| BridgeError::Upstream("上游 Content-Length 非法".into()))?;
        if n > limit { return Err(BridgeError::Upstream("上游响应体积超限".into())); }
        let mut v = vec![0u8; n];
        r.read_exact(&mut v).map_err(BridgeError::Io)?;
        return Ok(v);
    }
    let mut v = Vec::new();
    r.take((limit as u64).saturating_add(1)).read_to_end(&mut v).map_err(BridgeError::Io)?;
    if v.len() > limit { return Err(BridgeError::Upstream("上游响应体积超限".into())); }
    Ok(v)
}

/// 内部 GET JSON：返回 (HTTP 状态码, 解析出的 JSON)。非 200 但 body 是合法 JSON 时也返回 body（供 503 starting 判态）。
pub fn get_json_response(
    host: &str, port: u16, path: &str, timeout: Duration,
) -> Result<(u16, Option<crate::json::Json>), BridgeError> {
    let mut upstream = connect(host, port, timeout)?;
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    upstream.write_all(req.as_bytes())?;
    let mut r = BufReader::new(upstream);
    let (status, head) = read_response_head(&mut r)?;
    let body = read_response_body(&mut r, &head, 32 * 1024 * 1024)?;
    let text = String::from_utf8_lossy(&body);
    match crate::json::parse(text.trim()) {
        Ok(j) => Ok((status, Some(j))),
        Err(e) if status == 200 => Err(BridgeError::Invalid(format!("上游 JSON 解析失败: {e}"))),
        Err(_) => Ok((status, None)),
    }
}

pub fn get_json(
    host: &str, port: u16, path: &str, timeout: Duration,
) -> Result<crate::json::Json, BridgeError> {
    let (status, j) = get_json_response(host, port, path, timeout)?;
    if status != 200 { return Err(BridgeError::Upstream(format!("HTTP {status}"))); }
    j.ok_or_else(|| BridgeError::Invalid("上游空 JSON".into()))
}

/// 原字节代理：上游 chunk 帧与最终响应头原样转发。失败时通过 ProxyFailure.started 告知能否回 502。
pub fn proxy_raw(
    client: &mut TcpStream,
    request: &Request,
    body_bytes: &[u8],
    upstream_host: &str,
    upstream_port: u16,
    cors_origin: Option<&str>,
) -> Result<(), ProxyFailure> {
    let mut upstream = connect(upstream_host, upstream_port, Duration::from_secs(5))
        .map_err(|e| ProxyFailure { started: false, error: BridgeError::Io(e) })?;
    // 首字节/流间空闲上限 10 分钟（长题面 prefill 可能数分钟）；一旦超过判上游卡死，释放线程与 GPU 连接。
    upstream.set_read_timeout(Some(Duration::from_secs(MAX_PROXY_TIMEOUT_SECS))).ok();
    upstream.set_write_timeout(Some(Duration::from_secs(60))).ok();

    // Connection 头里列出的逐跳头也必须剥掉
    let mut hop: HashSet<String> = [
        "host", "connection", "accept-encoding", "content-length", "transfer-encoding",
        "expect", "keep-alive", "upgrade", "proxy-connection", "te", "trailer",
    ].into_iter().map(String::from).collect();
    for (k, v) in &request.headers {
        if k.eq_ignore_ascii_case("connection") {
            for tok in v.split(',') { hop.insert(tok.trim().to_ascii_lowercase()); }
        }
    }

    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        request.method, request.path, upstream_host, upstream_port
    );
    for (k, v) in &request.headers {
        if hop.contains(&k.to_ascii_lowercase()) { continue; }
        if v.contains('\r') || v.contains('\n') { continue; }
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str(&format!("Content-Length: {}\r\n\r\n", body_bytes.len()));

    write_all_vectored(&mut upstream, &mut [IoSlice::new(head.as_bytes()), IoSlice::new(body_bytes)])
        .map_err(|e| ProxyFailure { started: false, error: BridgeError::Io(e) })?;

    let mut r = BufReader::new(upstream);
    let (_status, raw_head) = read_response_head(&mut r)
        .map_err(|e| ProxyFailure { started: false, error: e })?;

    let mut out_head = Vec::with_capacity(raw_head.len() + 128);
    let mut lines = raw_head.split(|&c| c == b'\n');
    if let Some(first) = lines.next() {
        out_head.extend_from_slice(&trim_cr(first));
        out_head.extend_from_slice(b"\r\n");
    }
    for line in lines {
        let line = trim_cr(line);
        if line.is_empty() { continue; }
        if is_hop_response_line(line) || header_key_is(line, b"access-control-allow-origin") { continue; }
        out_head.extend_from_slice(line);
        out_head.extend_from_slice(b"\r\n");
    }
    if let Some(o) = cors_origin {
        if !o.contains('\r') && !o.contains('\n') {
            out_head.extend_from_slice(format!("Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\n").as_bytes());
        }
    }
    out_head.extend_from_slice(b"Connection: close\r\n\r\n");

    // 一旦开始向客户端写响应，任何后续错误都只关闭流，绝不能再追加 502 HTTP 头。
    write_all_vectored(client, &mut [IoSlice::new(&out_head)])
        .map_err(|e| ProxyFailure { started: true, error: BridgeError::Io(e) })?;
    client.flush().map_err(|e| ProxyFailure { started: true, error: BridgeError::Io(e) })?;

    io::copy(&mut r, client).map_err(|e| ProxyFailure { started: true, error: BridgeError::Io(e) })?;
    client.flush().map_err(|e| ProxyFailure { started: true, error: BridgeError::Io(e) })?;
    Ok(())
}

fn trim_cr(line: &[u8]) -> &[u8] {
    if line.last() == Some(&b'\r') { &line[..line.len() - 1] } else { line }
}

fn header_key_is(line: &[u8], key: &[u8]) -> bool {
    let trimmed = trim_ascii(line);
    match trimmed.iter().position(|&c| c == b':') {
        Some(at) => trim_ascii(&trimmed[..at]).eq_ignore_ascii_case(key),
        None => false,
    }
}
fn is_hop_response_line(line: &[u8]) -> bool {
    header_key_is(line, b"connection") || header_key_is(line, b"keep-alive")
}
fn trim_ascii(mut s: &[u8]) -> &[u8] {
    while let Some((first, rest)) = s.split_first() {
        if first.is_ascii_whitespace() { s = rest; } else { break; }
    }
    while let Some((last, rest)) = s.split_last() {
        if last.is_ascii_whitespace() { s = rest; } else { break; }
    }
    s
}

fn reason_of(status: u16) -> &'static str {
    match status {
        200 => "OK", 201 => "Created", 202 => "Accepted", 204 => "No Content",
        400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found",
        405 => "Method Not Allowed", 408 => "Request Timeout", 413 => "Payload Too Large",
        414 => "URI Too Long", 422 => "Unprocessable Entity", 429 => "Too Many Requests",
        431 => "Request Header Fields Too Large", 500 => "Internal Server Error",
        502 => "Bad Gateway", 503 => "Service Unavailable", 504 => "Gateway Timeout",
        _ => "OK",
    }
}

fn safe_origin_header(origin: Option<&str>) -> String {
    match origin {
        Some(o) if !o.is_empty() && !o.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) => {
            format!("Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\n")
        }
        _ => String::new(),
    }
}

pub fn write_json(
    client: &mut TcpStream, status: u16, value: &crate::json::Json, origin: Option<&str>,
) -> Result<(), BridgeError> {
    let body = value.to_json();
    let cors = safe_origin_header(origin);
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\n{cors}Access-Control-Allow-Headers: Content-Type, Authorization\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reason_of(status), body.len()
    );
    write_all_vectored(client, &mut [IoSlice::new(head.as_bytes()), IoSlice::new(body.as_bytes())])?;
    client.flush()?;
    Ok(())
}

pub fn write_text(
    client: &mut TcpStream, status: u16, content_type: &str, text: &str, origin: Option<&str>,
) -> Result<(), BridgeError> {
    let cors = safe_origin_header(origin);
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\n{cors}Content-Length: {}\r\nConnection: close\r\n\r\n",
        reason_of(status), text.len()
    );
    write_all_vectored(client, &mut [IoSlice::new(head.as_bytes()), IoSlice::new(text.as_bytes())])?;
    client.flush()?;
    Ok(())
}

pub fn write_options(
    client: &mut TcpStream, origin: Option<&str>, request_headers: Option<&str>,
) -> Result<(), BridgeError> {
    let cors = safe_origin_header(origin);
    let allow_headers = match request_headers {
        Some(h) if !h.is_empty() && !h.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) => h,
        _ => "Content-Type, Authorization",
    };
    let head = format!(
        "HTTP/1.1 204 No Content\r\n{cors}Access-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: {allow_headers}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    client.write_all(head.as_bytes())?;
    client.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_100_continue_before_final_head() {
        let raw = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
        let mut r = BufReader::new(&raw[..]);
        let (status, head) = read_response_head(&mut r).unwrap();
        assert_eq!(status, 200);
        assert!(String::from_utf8_lossy(&head).contains("Content-Length: 5"));
        assert_eq!(read_response_body(&mut r, &head, 1024).unwrap(), b"hello");
    }

    #[test]
    fn chunked_body_decoded() {
        let raw = b"4\r\nWiki\r\n5\r\npedia\r\nE\r\n in\r\n\r\nchunks.\r\n0\r\n\r\n";
        let mut r = BufReader::new(&raw[..]);
        let body = read_chunked_body(&mut r, 1024).unwrap();
        assert_eq!(&body, b"Wikipedia in\r\n\r\nchunks.");
    }

    #[test]
    fn chunked_response_decoded_via_read_body() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        let mut r = BufReader::new(&raw[..]);
        let (_s, head) = read_response_head(&mut r).unwrap();
        let body = read_response_body(&mut r, &head, 1024).unwrap();
        let j = crate::json::parse(&String::from_utf8_lossy(&body)).unwrap();
        assert_eq!(j.num("a"), Some(1.0));
    }
}
