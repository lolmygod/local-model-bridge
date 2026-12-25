//! 零依赖 JSON：只覆盖本桥配置与引擎 /health /metrics 的形状。
//! 设计目标：解析不 panic、序列化单次分配（无中间 Vec/join）、能安全转义。

use std::fmt;

/// JSON 值。对象用 Vec 保序（引擎字段顺序在日志里可读），查找是小对象线性扫描。
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(items) => items.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// 按路径取，如 `get_path(&["model", "serve", "port"])`。
    pub fn get_path(&self, path: &[&str]) -> Option<&Json> {
        path.iter().try_fold(self, |cur, key| cur.get(key))
    }

    pub fn num(&self, key: &str) -> Option<f64> {
        match self.get(key) { Some(Json::Num(n)) => Some(*n), _ => None }
    }
    pub fn str(&self, key: &str) -> Option<&str> {
        match self.get(key) { Some(Json::Str(s)) => Some(s.as_str()), _ => None }
    }
    pub fn bool(&self, key: &str) -> Option<bool> {
        match self.get(key) { Some(Json::Bool(b)) => Some(*b), _ => None }
    }
    pub fn arr(&self, key: &str) -> Option<&[Json]> {
        match self.get(key) { Some(Json::Arr(v)) => Some(v.as_slice()), _ => None }
    }
    #[allow(dead_code)]
    pub fn obj(&self, key: &str) -> Option<&Json> {
        match self.get(key) { Some(v @ Json::Obj(_)) => Some(v), _ => None }
    }
    pub fn as_array(&self) -> Option<&[Json]> {
        match self { Json::Arr(v) => Some(v.as_slice()), _ => None }
    }
    pub fn as_f64(&self) -> Option<f64> { match self { Json::Num(n) => Some(*n), _ => None } }
    pub fn as_str(&self) -> Option<&str> { match self { Json::Str(s) => Some(s.as_str()), _ => None } }
    pub fn arr_len(&self) -> usize { match self { Json::Arr(v) => v.len(), _ => 0 } }

    /// 紧凑序列化：直接写入一个 String，无中间 Vec / join。
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        self.write_json(&mut out);
        out
    }

    fn write_json(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) if n.fract() == 0.0 && n.is_finite() => {
                use fmt::Write;
                let _ = write!(out, "{}", *n as i64);
            }
            Json::Num(n) => {
                use fmt::Write;
                let _ = write!(out, "{n}");
            }
            Json::Str(s) => write_quoted(out, s),
            Json::Arr(v) => {
                out.push('[');
                for (i, item) in v.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    item.write_json(out);
                }
                out.push(']');
            }
            Json::Obj(v) => {
                out.push('{');
                for (i, (k, item)) in v.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    write_quoted(out, k);
                    out.push(':');
                    item.write_json(out);
                }
                out.push('}');
            }
        }
    }
}

impl fmt::Display for Json {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.to_json()) }
}

/// 按 JSON 规范转义；控制字符用 \u00xx，避免一次性 format 分配。
fn write_quoted(out: &mut String, s: &str) {
    use fmt::Write;
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => { let _ = write!(out, "\\u{:04x}", c as u32); }
            c => out.push(c),
        }
    }
    out.push('"');
}

// ---- 构造糖 ----

pub fn obj(fields: Vec<(&str, Json)>) -> Json {
    Json::Obj(fields.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}
pub fn json_array(items: Vec<String>) -> Json {
    Json::Arr(items.into_iter().map(Json::Str).collect())
}
pub fn s(v: impl Into<String>) -> Json { Json::Str(v.into()) }
#[allow(dead_code)]
pub fn n(v: f64) -> Json { Json::Num(v) }
pub fn b(v: bool) -> Json { Json::Bool(v) }

/// 把 Option<f64> 映射成 JSON number 或 null（界面把 null 显示「—」，不能显示 0）。
pub fn num_opt(v: Option<f64>) -> Json { v.map(Json::Num).unwrap_or(Json::Null) }

// ---- 解析 ----

pub fn parse(text: &str) -> Result<Json, String> {
    let mut p = Parser { b: text.as_bytes(), i: 0, depth: 0 };
    p.ws();
    let value = p.value()?;
    p.ws();
    if p.i != p.b.len() { return Err(format!("trailing bytes at {}", p.i)); }
    Ok(value)
}

const MAX_DEPTH: u8 = 64;

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
    depth: u8,
}

impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\n' | b'\r' | b'\t') {
            self.i += 1;
        }
    }

    fn peek(&self) -> Option<u8> { self.b.get(self.i).copied() }

    fn value(&mut self) -> Result<Json, String> {
        self.ws();
        match self.peek().ok_or("unexpected end")? {
            b'{' => self.object(),
            b'[' => self.array(),
            b'"' => Ok(Json::Str(self.string()?)),
            b't' => { self.lit(b"true")?; Ok(Json::Bool(true)) }
            b'f' => { self.lit(b"false")?; Ok(Json::Bool(false)) }
            b'n' => { self.lit(b"null")?; Ok(Json::Null) }
            b'-' | b'0'..=b'9' => self.number(),
            c => Err(format!("unexpected byte {c} at {}", self.i)),
        }
    }

    fn enter(&mut self) -> Result<(), String> {
        self.depth = self.depth.checked_add(1).filter(|d| *d <= MAX_DEPTH)
            .ok_or("JSON 嵌套过深")?;
        Ok(())
    }
    fn leave(&mut self) { self.depth -= 1; }

    fn lit(&mut self, word: &[u8]) -> Result<(), String> {
        if self.b.get(self.i..self.i + word.len()) == Some(word) {
            self.i += word.len();
            Ok(())
        } else {
            Err(format!("bad literal at {}", self.i))
        }
    }

    fn object(&mut self) -> Result<Json, String> {
        self.enter()?;
        self.i += 1;
        let mut out = Vec::new();
        loop {
            self.ws();
            if self.peek() == Some(b'}') { self.i += 1; break; }
            let key = self.string()?;
            self.ws();
            if self.peek() != Some(b':') { return Err(format!("expected colon at {}", self.i)); }
            self.i += 1;
            let value = self.value()?;
            out.push((key, value));
            self.ws();
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b'}') => { self.i += 1; break; }
                _ => return Err(format!("expected , or }} at {}", self.i)),
            }
        }
        self.leave();
        Ok(Json::Obj(out))
    }

    fn array(&mut self) -> Result<Json, String> {
        self.enter()?;
        self.i += 1;
        let mut out = Vec::new();
        loop {
            self.ws();
            if self.peek() == Some(b']') { self.i += 1; break; }
            out.push(self.value()?);
            self.ws();
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b']') => { self.i += 1; break; }
                _ => return Err(format!("expected , or ] at {}", self.i)),
            }
        }
        self.leave();
        Ok(Json::Arr(out))
    }

    fn string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') { return Err(format!("expected string at {}", self.i)); }
        self.i += 1;
        let start = self.i;
        // 快路径：无转义的 ASCII/UTF-8 段，零分配直接切片
        let mut plain_start = self.i;
        let mut out: Option<String> = None;
        while let Some(c) = self.peek() {
            self.i += 1;
            match c {
                b'"' => {
                    if let Some(mut buf) = out {
                        buf.push_str(std::str::from_utf8(&self.b[plain_start..self.i - 1])
                            .map_err(|_| "invalid utf8")?);
                        return Ok(buf);
                    }
                    return std::str::from_utf8(&self.b[start..self.i - 1])
                        .map(str::to_string).map_err(|_| "invalid utf8".into());
                }
                b'\\' => {
                    if out.is_none() { out = Some(String::with_capacity(self.i - start + 8)); }
                    // 把上一段普通文本（plain_start..当前反斜杠前）补进缓冲
                    if plain_start < self.i - 1 {
                        out.as_mut().unwrap().push_str(
                            std::str::from_utf8(&self.b[plain_start..self.i - 1])
                                .map_err(|_| "invalid utf8")?);
                    }
                    let e = self.peek().ok_or("bad escape")?;
                    self.i += 1;
                    match e {
                        b'"' => out.as_mut().unwrap().push('"'),
                        b'\\' => out.as_mut().unwrap().push('\\'),
                        b'/' => out.as_mut().unwrap().push('/'),
                        b'b' => out.as_mut().unwrap().push('\u{8}'),
                        b'f' => out.as_mut().unwrap().push('\u{c}'),
                        b'n' => out.as_mut().unwrap().push('\n'),
                        b'r' => out.as_mut().unwrap().push('\r'),
                        b't' => out.as_mut().unwrap().push('\t'),
                        b'u' => {
                            let hex = std::str::from_utf8(self.b.get(self.i..self.i + 4)
                                .ok_or("bad unicode")?).map_err(|_| "bad unicode")?;
                            let code = u32::from_str_radix(hex, 16).map_err(|_| "bad unicode")?;
                            self.i += 4;
                            // UTF-16 代理对合并（如 emoji \uD83D\uDE00）：漏掉这一步会在重序列化时丢 emoji。
                            let scalar = if (0xD800..=0xDBFF).contains(&code)
                                && self.b.get(self.i..self.i + 2) == Some(b"\\u")
                            {
                                if let Some(h2) = self.b.get(self.i + 2..self.i + 6)
                                    .and_then(|s| std::str::from_utf8(s).ok())
                                    .and_then(|s| u32::from_str_radix(s, 16).ok())
                                    .filter(|lo| (0xDC00..=0xDFFF).contains(lo))
                                {
                                    self.i += 6;
                                    0x10000 + ((code - 0xD800) << 10) + (h2 - 0xDC00)
                                } else { 0xFFFD }
                            } else if (0xD800..=0xDFFF).contains(&code) { 0xFFFD } else { code };
                            if let Some(ch) = char::from_u32(scalar) { out.as_mut().unwrap().push(ch); }
                        }
                        _ => return Err("bad escape".into()),
                    }
                    plain_start = self.i;
                }
                _ => {}
            }
        }
        Err("unterminated string".into())
    }

    fn number(&mut self) -> Result<Json, String> {
        let start = self.i;
        while self.i < self.b.len()
            && matches!(self.b[self.i], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
        { self.i += 1; }
        let text = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| "bad number")?;
        let v = text.parse::<f64>().map_err(|_| "bad number")?;
        Ok(Json::Num(v))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_get() {
        let j = parse(r#"{"a":1,"b":[true,"中"],"o":{"x":-2.5}}"#).unwrap();
        assert_eq!(j.num("a"), Some(1.0));
        assert_eq!(j.get("b").unwrap().arr_len(), 2);
        assert_eq!(j.get_path(&["o", "x"]).unwrap().as_f64(), Some(-2.5));
        assert!(j.get_path(&["o", "missing"]).is_none());
    }

    #[test]
    fn escape_roundtrip() {
        let src = r#"{"s":"a\"b\\c\n\t中"}"#;
        let j = parse(src).unwrap();
        assert_eq!(j.str("s"), Some("a\"b\\c\n\t中"));
        let again = parse(&j.to_json()).unwrap();
        assert_eq!(again.str("s"), j.str("s"));
    }

    #[test]
    fn control_chars_escaped() {
        let j = Json::Str("\u{1}\u{1f}".into());
        assert_eq!(j.to_json(), r#""\u0001\u001f""#);
    }

    #[test]
    fn depth_guard() {
        let deep = format!("{}1{}", "[".repeat(70), "]".repeat(70));
        assert!(parse(&deep).is_err());
    }

    #[test]
    fn num_opt_null() {
        assert_eq!(num_opt(None), Json::Null);
        assert_eq!(num_opt(Some(3.0)), Json::Num(3.0));
    }

    #[test]
    fn surrogate_pair_emoji_roundtrip() {
        let j = parse(r#"{"s":"hi \uD83D\uDE00 ok"}"#).unwrap();
        assert_eq!(j.str("s"), Some("hi 😀 ok"));
        let again = parse(&j.to_json()).unwrap();
        assert_eq!(again.str("s"), Some("hi 😀 ok"));
    }
}
