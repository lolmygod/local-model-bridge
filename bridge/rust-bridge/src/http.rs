//! 零依赖 HTTP/1.1：请求解析 + 内部 GET + 原字节反向代理。
//! SSE 的 chunked 帧与响应头一起原样转发，不解析、不重编码 —— 与 Node 桥的契约一致。

use std::io::{self, BufRead, BufReader, IoSlice, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::types::BridgeError;

#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// 去掉 query string 的路径部分。
    pub fn route(&self) -> &str { self.path.split('?').next().unwrap_or(&self.path) }
}

/// 逐字节读一行（到 \n），不用 BufReader 套 socket：
/// 避免 BufReader 预读了 body 甚至下一个 pipelined 请求后，在 return 时被 drop 丢失。
fn read_line(stream: &mut TcpStream) -> io::Result<Vec<u8>> {
    let mut line = Vec::with_capacity(128);
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte)? {
            0 => break,
            _ => {
                line.push(byte[0]);
                if byte[0] == b'\n' { break; }
            }
        }
    }
    Ok(line)
}

fn header_of(line: &[u8]) -> Option<(String, String)> {
    let text = std::str::from_utf8(line).ok()?;
    let at = text.find(':')?;
    Some((text[..at].trim().to_string(), text[at + 1..].trim().to_string()))
}

pub fn read_request(stream: &mut TcpStream) -> Result<Request, BridgeError> {
    let first = read_line(stream)?;
    if first.is_empty() { return Err(BridgeError::Invalid("空请求".into())); }
    let first = String::from_utf8_lossy(&first);
    let mut parts = first.trim_end().split_whitespace();
    let method = parts.next().ok_or_else(|| BridgeError::Invalid("无请求方法".into()))?.to_string();
    let path = parts.next().ok_or_else(|| BridgeError::Invalid("无请求路径".into()))?.to_string();

    let mut headers = Vec::new();
    loop {
        let line = read_line(stream)?;
        if line.is_empty() || line == b"\r\n" || line == b"\n" { break; }
        if let Some(h) = header_of(&line) { headers.push(h); }
    }

    let len = headers.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    if len > 0 { stream.read_exact(&mut body)?; }
    Ok(Request { method, path, headers, body })
}

/// 读响应头，返回 (status, 原始头字节, BufRead 缓冲里已到的 body 前缀)。
/// 前缀必须交回调用方，否则 BufReader 会把首批 SSE 事件吞掉。
pub fn read_response_head<R: BufRead>(r: &mut R) -> Result<(u16, Vec<u8>, Vec<u8>), BridgeError> {
    let mut head = Vec::with_capacity(512);
    let mut status = 0u16;
    loop {
        let mut buf = Vec::new();
        r.read_until(b'\n', &mut buf)?;
        if buf.is_empty() { return Err(BridgeError::Upstream("响应提前结束".into())); }
        if status == 0 {
            status = String::from_utf8_lossy(&buf)
                .split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        }
        let is_end = buf == b"\r\n" || buf == b"\n";
        head.extend_from_slice(&buf);
        if is_end { break; }
    }
    let prefix = r.fill_buf()?.to_vec();
    r.consume(prefix.len());
    Ok((status, head, prefix))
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

/// 内部 GET，读完整 body 并解析 JSON（用于 /health、/metrics）。
pub fn get_json(host: &str, port: u16, path: &str, timeout: Duration) -> Result<crate::json::Json, BridgeError> {
    let mut upstream = connect(host, port, timeout)?;
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    upstream.write_all(req.as_bytes())?;
    let mut r = BufReader::new(upstream);
    let (status, _, prefix) = read_response_head(&mut r)?;
    if status != 200 { return Err(BridgeError::Upstream(format!("HTTP {status}"))); }
    let mut body = prefix;
    r.read_to_end(&mut body)?;
    let text = String::from_utf8_lossy(&body);
    crate::json::parse(text.trim()).map_err(BridgeError::Invalid)
}

/// 原字节代理：上游的 chunked 帧完整保留，SSE 客户端拿到的字节与直连引擎一致。
pub fn proxy_raw(
    client: &mut TcpStream,
    request: &Request,
    upstream_host: &str,
    upstream_port: u16,
    upstream_path: &str,
    timeout: Duration,
) -> Result<(), BridgeError> {
    let mut upstream = connect(upstream_host, upstream_port, timeout)?;
    // 推理请求会跑很久（长题面首字 45 s、输出按分钟计），不能在读/写上设超时
    upstream.set_read_timeout(None).ok();
    upstream.set_write_timeout(None).ok();

    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        request.method, upstream_path, upstream_host, upstream_port
    );
    for (k, v) in &request.headers {
        // Authorization 必须原样带走：pi-ai 路由靠它过客户端库的 key 检查
        if k.eq_ignore_ascii_case("host") || k.eq_ignore_ascii_case("connection")
            || k.eq_ignore_ascii_case("accept-encoding") || k.eq_ignore_ascii_case("content-length")
        { continue; }
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str(&format!("Content-Length: {}\r\n\r\n", request.body.len()));

    // vectored write：头与 body 一次系统调用，不合并拷贝
    upstream.write_vectored(&[IoSlice::new(head.as_bytes()), IoSlice::new(&request.body)])
        ?;

    let mut r = BufReader::new(upstream);
    let (_status, raw_head, prefix) = read_response_head(&mut r)?;

    // 响应头：逐字节过滤 Connection / 结束空行，补 CORS。不转 String、不 split。
    let mut out_head = Vec::with_capacity(raw_head.len() + 64);
    let mut lines = raw_head.split(|&c| c == b'\n').peekable();
    if let Some(first) = lines.next() {
        out_head.extend_from_slice(first);
        out_head.push(b'\n');
    }
    for line in lines {
        if line.is_empty() || line == b"\r" { continue; }
        if line.len() >= 12 && line[..11].eq_ignore_ascii_case(b"connection:") { continue; }
        out_head.extend_from_slice(line);
        out_head.push(b'\n');
    }
    out_head.extend_from_slice(b"Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");

    client.write_vectored(&[IoSlice::new(&out_head), IoSlice::new(&prefix)])
        ?;
    client.flush()?;
    // 流式：逐块 copy，不缓存整轮输出
    io::copy(&mut r, client)?;
    client.flush()?;
    Ok(())
}

fn reason_of(status: u16) -> &'static str {
    match status {
        200 => "OK", 201 => "Created", 400 => "Bad Request", 401 => "Unauthorized",
        403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed",
        422 => "Unprocessable Entity", 429 => "Too Many Requests",
        500 => "Internal Server Error", 502 => "Bad Gateway", 503 => "Service Unavailable",
        _ => "OK",
    }
}

const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\n";

pub fn write_json(client: &mut TcpStream, status: u16, value: &crate::json::Json) -> Result<(), BridgeError> {
    let body = value.to_json();
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\n{CORS}Content-Length: {}\r\nConnection: close\r\n\r\n",
        reason_of(status), body.len()
    );
    client.write_vectored(&[IoSlice::new(head.as_bytes()), IoSlice::new(body.as_bytes())])
        ?;
    client.flush()?; Ok(())
}

pub fn write_text(client: &mut TcpStream, status: u16, content_type: &str, text: &str) -> Result<(), BridgeError> {
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\n{CORS}Content-Length: {}\r\nConnection: close\r\n\r\n",
        reason_of(status), text.len()
    );
    client.write_vectored(&[IoSlice::new(head.as_bytes()), IoSlice::new(text.as_bytes())])
        ?;
    client.flush()?; Ok(())
}
