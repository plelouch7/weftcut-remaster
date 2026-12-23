//! Builders for minimal sfnt fonts: just the tables the catalog reads, laid
//! out per the OpenType spec. No glyph data: these fonts parse, they do not
//! draw.

pub type Tables = Vec<([u8; 4], Vec<u8>)>;

#[derive(Clone)]
pub struct FontSpec {
    pub family: &'static str,
    /// nameID 17, written with `typographic_family`.
    pub subfamily: &'static str,
    /// nameID 16.
    pub typographic_family: Option<&'static str>,
    pub weight: u16,
    pub italic: bool,
    /// Leaves out OS/2, and with it `weight` and `italic`.
    pub no_os2: bool,
    /// `head.macStyle`: 1 bold, 2 italic.
    pub mac_style: u16,
    pub weight_axis: Option<(f64, f64)>,
    /// A–Z by default.
    pub cmap: Option<Vec<u8>>,
}

impl Default for FontSpec {
    fn default() -> Self {
        Self {
            family: "Example",
            subfamily: "Regular",
            typographic_family: None,
            weight: 400,
            italic: false,
            no_os2: false,
            mac_style: 0,
            weight_axis: None,
            cmap: None,
        }
    }
}

fn u16s(values: &[u16]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_be_bytes()).collect()
}

fn u32s(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_be_bytes()).collect()
}

pub fn utf16(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(u16::to_be_bytes).collect()
}

/// `(platform, language, name ID, bytes)` records; the encoding is Windows
/// Unicode, or Mac Roman for platform 1.
pub fn name_table(names: &[(u16, u16, u16, Vec<u8>)]) -> Vec<u8> {
    let mut header = u16s(&[0, names.len() as u16, 6 + names.len() as u16 * 12]);
    let mut strings: Vec<u8> = Vec::new();
    for (platform, language, id, bytes) in names {
        let encoding = u16::from(*platform == 3);
        let (length, offset) = (bytes.len() as u16, strings.len() as u16);
        header.extend(u16s(&[*platform, encoding, *language, *id, length, offset]));
        strings.extend(bytes);
    }
    header.extend(strings);
    header
}

/// A format 4 segment.
pub struct Segment {
    start: u16,
    end: u16,
    glyphs: Vec<u16>,
    delta: u16,
}

impl Segment {
    /// Glyph ids 1… from `idDelta`.
    pub fn delta(start: u16, end: u16) -> Self {
        let delta = 1u16.wrapping_sub(start);
        Self {
            start,
            end,
            glyphs: vec![],
            delta,
        }
    }

    /// Each code point's glyph id in the glyph array, to which a nonzero one
    /// adds `delta`.
    pub fn glyphs(start: u16, glyphs: &[u16], delta: i16) -> Self {
        Self {
            start,
            end: start + glyphs.len() as u16 - 1,
            glyphs: glyphs.to_vec(),
            delta: delta as u16,
        }
    }
}

pub fn cmap_format4(segments: &[Segment]) -> Vec<u8> {
    let last = Segment {
        start: 0xffff,
        end: 0xffff,
        glyphs: vec![],
        delta: 1,
    };
    let segments: Vec<&Segment> = segments.iter().chain([&last]).collect();
    let n = segments.len();
    let mut glyphs: Vec<u16> = Vec::new();
    let mut offsets = Vec::new();
    for (i, s) in segments.iter().enumerate() {
        let to_array = (n - i + glyphs.len()) * 2;
        offsets.push(if s.glyphs.is_empty() {
            0
        } else {
            to_array as u16
        });
        glyphs.extend(&s.glyphs);
    }
    let column = |of: fn(&Segment) -> u16| segments.iter().map(|s| of(s)).collect::<Vec<_>>();
    let length = 16 + 8 * n + glyphs.len() * 2;
    let mut table = u16s(&[4, length as u16, 0, n as u16 * 2, 0, 0, 0]);
    table.extend(u16s(&column(|s| s.end)));
    table.extend([0, 0]);
    for column in [column(|s| s.start), column(|s| s.delta), offsets, glyphs] {
        table.extend(u16s(&column));
    }
    table
}

/// `(start, end, first glyph)` groups.
pub fn cmap_format12(groups: &[(u32, u32, u32)]) -> Vec<u8> {
    let n = groups.len() as u32;
    let mut table = u16s(&[12, 0]);
    table.extend(u32s(&[16 + n * 12, 0, n]));
    for (start, end, glyph) in groups {
        table.extend(u32s(&[*start, *end, *glyph]));
    }
    table
}

/// `(platform, encoding, bytes)` subtables.
pub fn cmap_table(subtables: &[(u16, u16, Vec<u8>)]) -> Vec<u8> {
    let mut header = u16s(&[0, subtables.len() as u16]);
    let mut data: Vec<u8> = Vec::new();
    for (platform, encoding, bytes) in subtables {
        header.extend(u16s(&[*platform, *encoding]));
        header.extend(u32s(&[(4 + subtables.len() * 8 + data.len()) as u32]));
        data.extend(bytes);
    }
    header.extend(data);
    header
}

/// Appends the face's directory at `dir`, placing table bytes at the end of
/// `out`. Equal bytes are placed once, as a collection shares a table.
fn write_face(out: &mut Vec<u8>, dir: usize, tables: &Tables, placed: &mut Vec<(Vec<u8>, u32)>) {
    let mut tables = tables.clone();
    tables.sort();
    let mut head = u32s(&[0x0001_0000]);
    head.extend(u16s(&[tables.len() as u16, 0, 0, 0]));
    for (tag, bytes) in tables {
        let at = match placed.iter().find(|(b, _)| *b == bytes) {
            Some((_, at)) => *at,
            None => {
                let at = out.len() as u32;
                out.extend(&bytes);
                out.resize(out.len().next_multiple_of(4), 0);
                placed.push((bytes.clone(), at));
                at
            }
        };
        head.extend(tag);
        head.extend(u32s(&[0, at, bytes.len() as u32]));
    }
    out[dir..dir + head.len()].copy_from_slice(&head);
}

pub fn sfnt(tables: &[([u8; 4], Vec<u8>)]) -> Vec<u8> {
    let mut out = vec![0; 12 + tables.len() * 16];
    write_face(&mut out, 0, &tables.to_vec(), &mut Vec::new());
    out
}

pub fn ttc(faces: &[Tables]) -> Vec<u8> {
    let mut out = b"ttcf".to_vec();
    out.extend(u32s(&[0x0001_0000, faces.len() as u32]));
    let mut dir = 12 + faces.len() * 4;
    let mut dirs = Vec::new();
    for face in faces {
        dirs.push(dir);
        out.extend(u32s(&[dir as u32]));
        dir += 12 + face.len() * 16;
    }
    out.resize(dir, 0);
    let mut placed = Vec::new();
    for (face, dir) in faces.iter().zip(dirs) {
        write_face(&mut out, dir, face, &mut placed);
    }
    out
}

/// The tables of one face.
pub fn face_tables(spec: &FontSpec) -> Tables {
    let style = if spec.italic { "Italic" } else { "Regular" };
    let mut names = vec![(1, spec.family), (2, style)];
    if let Some(family) = spec.typographic_family {
        names.extend([(16, family), (17, spec.subfamily)]);
    }
    let names: Vec<_> = names
        .into_iter()
        .map(|(id, text)| (3, 0x409, id, utf16(text)))
        .collect();
    let mut head = vec![0; 54];
    head[..4].copy_from_slice(&0x0001_0000_u32.to_be_bytes());
    head[44..46].copy_from_slice(&spec.mac_style.to_be_bytes());
    let latin = || cmap_table(&[(3, 1, cmap_format4(&[Segment::delta(0x41, 0x5a)]))]);
    let mut tables = vec![
        (*b"head", head),
        (*b"name", name_table(&names)),
        (*b"cmap", spec.cmap.clone().unwrap_or_else(latin)),
    ];
    if !spec.no_os2 {
        let mut os2 = vec![0; 96];
        os2[4..6].copy_from_slice(&spec.weight.to_be_bytes());
        os2[63] = u8::from(spec.italic);
        tables.push((*b"OS/2", os2));
    }
    if let Some((min, max)) = spec.weight_axis {
        let fixed = |v: f64| ((v * 65536.0) as i32) as u32;
        let mut fvar = u16s(&[1, 0, 16, 2, 1, 20, 0, 0]);
        fvar.extend(b"wght");
        fvar.extend(u32s(&[fixed(min), fixed(min), fixed(max), 0]));
        tables.push((*b"fvar", fvar));
    }
    tables
}

pub fn font(spec: &FontSpec) -> Vec<u8> {
    sfnt(&face_tables(spec))
}
