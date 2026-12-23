//! The loopback server a page reads media files from (`weftcut-media:` in
//! `src/renderer/bridge/schemes.ts`). It serves any file the user can read, so
//! its address holds a secret: docs/security.md.

use std::{
    fmt::Write as _,
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
};

/// The longest request head read. A path is at most 32,767 UTF-16 units, each
/// up to 9 characters once encoded; the rest is for the headers.
const MAX_HEAD: u64 = 512 * 1024;
const CHUNK: usize = 256 * 1024;

/// Starts the server and returns its address, `http://127.0.0.1:<port>/<secret>`.
pub fn serve() -> io::Result<String> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(io::Error::other)?;
    let secret = random.iter().fold(String::new(), |mut hex, byte| {
        _ = write!(hex, "{byte:02x}");
        hex
    });
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let address = format!("http://{}/{secret}", listener.local_addr()?);
    let secret: Arc<str> = secret.into();
    thread::Builder::new().name("media".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let secret = secret.clone();
            // A page keeps at most six connections open to one address. One
            // that breaks is a page that stopped reading.
            _ = thread::Builder::new()
                .name("media-read".into())
                .spawn(move || connection(&stream, &secret));
        }
    })?;
    Ok(address)
}

fn connection(stream: &TcpStream, secret: &str) -> io::Result<()> {
    stream.set_nodelay(true)?;
    let mut reader = BufReader::new(stream);
    while let Some(request) = Request::read(&mut reader)? {
        answer(stream, &request, secret)?;
        if request.close {
            break;
        }
    }
    Ok(())
}

struct Request {
    method: String,
    target: String,
    range: Option<String>,
    close: bool,
}

impl Request {
    /// The next request, or none once the page has closed the connection.
    fn read(reader: &mut impl BufRead) -> io::Result<Option<Self>> {
        let mut head = reader.take(MAX_HEAD);
        let mut line = String::new();
        if head.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let mut words = line.split_whitespace();
        let mut word = || words.next().unwrap_or_default().to_owned();
        let mut request = Self {
            method: word(),
            target: word(),
            range: None,
            close: false,
        };
        loop {
            line.clear();
            if head.read_line(&mut line)? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let Some((name, value)) = line.trim_end().split_once(':') else {
                if line.trim_end().is_empty() {
                    break;
                }
                return Err(io::ErrorKind::InvalidData.into());
            };
            match name.to_ascii_lowercase().as_str() {
                "range" => request.range = Some(value.trim().to_owned()),
                "connection" => request.close = value.trim().eq_ignore_ascii_case("close"),
                // No request served here has a body, and one left unread would
                // be taken for the next request.
                "content-length" | "transfer-encoding" => request.close = true,
                _ => {}
            }
        }
        Ok(Some(request))
    }
}

fn answer(stream: &TcpStream, request: &Request, secret: &str) -> io::Result<()> {
    let head_only = request.method == "HEAD";
    let Some(path) = (head_only || request.method == "GET")
        .then(|| requested_path(&request.target, secret))
        .flatten()
    else {
        return refuse(stream, "403 Forbidden", "");
    };
    let opened = File::open(&path).and_then(|file| Ok((file.metadata()?, file)));
    let (total, mut file) = match opened {
        Ok((metadata, file)) if metadata.is_file() => (metadata.len(), file),
        _ => return refuse(stream, "404 Not Found", ""),
    };
    let (status, start, length, content_range) = match &request.range {
        None => ("200 OK", 0, total, String::new()),
        Some(range) => match parse_range(range, total) {
            Some((start, end)) => (
                "206 Partial Content",
                start,
                end - start + 1,
                format!("Content-Range: bytes {start}-{end}/{total}\r\n"),
            ),
            None => {
                let size = format!("Content-Range: bytes */{total}\r\n");
                return refuse(stream, "416 Range Not Satisfiable", &size);
            }
        },
    };
    let head = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {}\r\n\
         Content-Length: {length}\r\n\
         {content_range}\
         Accept-Ranges: bytes\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Expose-Headers: Content-Range, Content-Length\r\n\r\n",
        mime(&path)
    );
    if head_only {
        return (&*stream).write_all(head.as_bytes());
    }
    file.seek(SeekFrom::Start(start))?;
    send(stream, head.into_bytes(), &mut file, length)
}

/// Writes `head` and then `length` bytes of `file`, the first of them together.
fn send(mut stream: &TcpStream, head: Vec<u8>, file: &mut File, mut length: u64) -> io::Result<()> {
    let mut buffer = head;
    loop {
        let from = buffer.len();
        let wanted = length.min(CHUNK as u64);
        Read::by_ref(file).take(wanted).read_to_end(&mut buffer)?;
        let read = (buffer.len() - from) as u64;
        stream.write_all(&buffer)?;
        length -= read;
        if length == 0 {
            return Ok(());
        }
        // The file got shorter: only a broken connection says so now.
        if read < wanted {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buffer.clear();
    }
}

fn refuse(mut stream: &TcpStream, status: &str, header: &str) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\n{header}Content-Length: 0\r\nAccess-Control-Allow-Origin: *\r\n\r\n"
    );
    stream.write_all(head.as_bytes())
}

/// The file `/<secret>/localhost/<encoded path>` names, when the secret is right.
fn requested_path(target: &str, secret: &str) -> Option<PathBuf> {
    let (key, rest) = target.strip_prefix('/')?.split_once('/')?;
    if !same(key.as_bytes(), secret.as_bytes()) {
        return None;
    }
    let encoded = rest.strip_prefix("localhost/")?;
    let encoded = encoded.split('?').next()?;
    let path = PathBuf::from(decode(encoded)?);
    path.is_absolute().then_some(path)
}

/// Compares in a time that does not tell how much of a guess is right.
fn same(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0, |all, (a, b)| all | (a ^ b)) == 0
}

fn decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        bytes.push(if byte == b'%' {
            let mut digit = || char::from(rest.next()?).to_digit(16);
            u8::try_from(digit()? * 16 + digit()?).ok()?
        } else {
            byte
        });
    }
    String::from_utf8(bytes).ok()
}

/// The first and last byte of a `bytes=<first>-<last>` range, either of which
/// may be left out.
fn parse_range(range: &str, total: u64) -> Option<(u64, u64)> {
    let (first, last) = range.strip_prefix("bytes=")?.split_once('-')?;
    let final_byte = total.checked_sub(1)?;
    let (start, end) = match (first, last) {
        // `-<n>` asks for the last n bytes.
        ("", count) => (
            total.saturating_sub(count.parse().ok().filter(|count| *count > 0)?),
            final_byte,
        ),
        (first, "") => (first.parse().ok()?, final_byte),
        (first, last) => (
            first.parse().ok()?,
            last.parse::<u64>().ok()?.min(final_byte),
        ),
    };
    (start <= end).then_some((start, end))
}

/// LANDMINE: never leave the type out or make it text. Chromium then decodes the
/// whole body as text on the page's main thread (about 77 ms per 8 MiB), which
/// stutters 4K preview. An image needs its exact type: `ImageDecoder` refuses
/// `application/octet-stream`, which freezes an animated image on its first
/// frame. Twin of the images in `EXT_MIME` (`src/shared/tuning.ts`).
fn mime(path: &Path) -> &'static str {
    let extension = path.extension().unwrap_or_default().to_ascii_lowercase();
    match extension.to_str().unwrap_or_default() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "png" => "image/png",
        "apng" => "image/apng",
        "avif" => "image/avif",
        "jpg" | "jpeg" => "image/jpeg",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sends `request` lines on one connection and returns all that comes back.
    fn exchange(address: &str, requests: &[(&str, &str, &str)]) -> String {
        let (host, secret) = address["http://".len()..].split_once('/').unwrap();
        let mut stream = TcpStream::connect(host).unwrap();
        for (index, (method, target, header)) in requests.iter().enumerate() {
            let target = target.replace("SECRET", secret);
            let last = if index + 1 == requests.len() {
                "Connection: close\r\n"
            } else {
                ""
            };
            write!(stream, "{method} {target} HTTP/1.1\r\n{header}{last}\r\n").unwrap();
        }
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        reply
    }

    /// A file whose name needs encoding, and its target on the server.
    fn fixture(name: &str) -> (PathBuf, String) {
        let path = std::env::temp_dir().join(format!("weftcut é {}-{name}", std::process::id()));
        std::fs::write(&path, "0123456789").unwrap();
        let encoded = path
            .to_str()
            .unwrap()
            .bytes()
            .fold(String::new(), |mut text, byte| {
                _ = write!(text, "%{byte:02X}");
                text
            });
        (path, format!("/SECRET/localhost/{encoded}"))
    }

    #[test]
    fn serves_ranges_and_whole_files_on_one_connection() {
        let address = serve().unwrap();
        let (path, target) = fixture("ranges.MP4");
        let reply = exchange(
            &address,
            &[
                ("GET", &target, "Range: bytes=2-4\r\n"),
                ("HEAD", &target, ""),
                ("GET", &target, ""),
            ],
        );
        std::fs::remove_file(path).unwrap();
        let replies: Vec<_> = reply.split("HTTP/1.1 ").skip(1).collect();
        assert_eq!(replies.len(), 3, "{reply}");
        assert!(replies[0].starts_with("206 ") && replies[0].ends_with("\r\n\r\n234"));
        assert!(replies[0].contains("Content-Range: bytes 2-4/10\r\n"));
        assert!(replies[0].contains("Content-Type: video/mp4\r\n"));
        assert!(replies[1].contains("Content-Length: 10\r\n") && replies[1].ends_with("\r\n\r\n"));
        assert!(replies[2].starts_with("200 ") && replies[2].ends_with("\r\n\r\n0123456789"));
    }

    #[test]
    fn a_wrong_secret_a_write_and_a_relative_path_serve_nothing() {
        let address = serve().unwrap();
        let (path, target) = fixture("refused.mp4");
        let guess = target.replace("SECRET", &"0".repeat(64));
        for (method, target) in [
            ("GET", guess.as_str()),
            ("POST", target.as_str()),
            ("GET", "/SECRET/localhost/clip.mp4"),
            ("GET", "/SECRET/localhost/%ZZ"),
        ] {
            let reply = exchange(&address, &[(method, target, "")]);
            assert!(
                reply.starts_with("HTTP/1.1 403 "),
                "{method} {target}: {reply}"
            );
        }
        std::fs::remove_file(path).unwrap();
        let gone = exchange(&address, &[("GET", &target, "")]);
        assert!(gone.starts_with("HTTP/1.1 404 "), "{gone}");
    }

    #[test]
    fn a_range_stays_inside_the_file() {
        assert_eq!(parse_range("bytes=0-", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=4-99", 10), Some((4, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=-99", 10), Some((0, 9)));
        for refused in [
            "bytes=10-",
            "bytes=5-4",
            "bytes=-0",
            "bytes=-",
            "bytes=a-b",
            "items=0-1",
        ] {
            assert_eq!(parse_range(refused, 10), None, "{refused}");
        }
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[test]
    fn every_image_the_page_decodes_has_its_own_type() {
        let tuning = include_str!("../../src/shared/tuning.ts");
        let table = tuning.split_once("const EXT_MIME").unwrap().1;
        let table = table.split_once("= {").unwrap().1;
        let table = table.split_once("\n}").unwrap().0;
        let entries: Vec<_> = table
            .lines()
            .filter_map(|line| line.trim().split_once(": \""))
            .collect();
        assert!(!entries.is_empty());
        for (extension, rest) in entries {
            let expected = rest.split('"').next().unwrap();
            let path = PathBuf::from(format!("a.{}", extension.to_uppercase()));
            assert_eq!(mime(&path), expected);
        }
    }
}
