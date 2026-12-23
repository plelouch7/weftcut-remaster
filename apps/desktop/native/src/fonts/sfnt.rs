//! Readers for the sfnt tables the font catalog needs: the table directory of
//! a font or of each face of a collection, the face's names, weight and
//! italic, a variable font's weight range, its cmap coverage, and the
//! extraction of one collection face into a standalone font. The bytes are
//! untrusted: every reader answers `None` (or skips the bad part). Table
//! layouts: the OpenType spec, chapter by table tag.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

/// TrueType outlines (0x00010000 and Apple's 'true') and CFF ('OTTO'). Type 1
/// in an sfnt wrapper ('typ1') is left out: browsers do not load it.
const SFNT_VERSIONS: [u32; 3] = [0x0001_0000, 0x7472_7565, 0x4f54_544f];

// Hostile files alias one region from many records, so their counts bound
// neither work nor memory. Each limit below is far above what a font carries;
// what exceeds it reads as damaged.

/// Faces of one collection.
const MAX_FACES: u32 = 4096;
/// Bytes of family and style names of one face, over every language.
const MAX_NAME_BYTES: usize = 128 * 1024;
/// Code points (format 4) and groups (format 12) looked at for one face's
/// coverage: 64 full BMP subtables.
const MAX_CMAP_STEPS: usize = 1 << 22;
/// An extracted face over its collection's size: overlapping tables are
/// written out separately.
const MAX_EXTRACT_GROWTH: usize = 4;

#[derive(Clone, Copy)]
struct Table {
    offset: usize,
    length: usize,
}

/// One face's table directory over the bytes it was read from.
pub struct Face<'a> {
    buf: &'a [u8],
    version: u32,
    /// Face index in a collection; `None` for a single-face file.
    pub ttc_index: Option<u32>,
    /// Tables whose bytes lie inside `buf`; the first record of a repeated tag
    /// wins.
    tables: BTreeMap<[u8; 4], Table>,
}

fn array<const N: usize>(buf: &[u8], at: usize) -> Option<[u8; N]> {
    buf.get(at..at.checked_add(N)?)?.try_into().ok()
}

fn u16_at(buf: &[u8], at: usize) -> Option<u16> {
    array(buf, at).map(u16::from_be_bytes)
}

fn u32_at(buf: &[u8], at: usize) -> Option<u32> {
    array(buf, at).map(u32::from_be_bytes)
}

/// Every face in `buf`: one for a single font, one per readable face of a
/// `ttcf` collection, none when the bytes are not a font.
pub fn read_faces(buf: &[u8]) -> impl Iterator<Item = Face<'_>> {
    let count = collection_size(buf);
    let single = count.is_none().then_some(None);
    let members = (0..count.unwrap_or(0)).map(Some);
    single
        .into_iter()
        .chain(members)
        .filter_map(move |index| read_face(buf, index))
}

/// Number of faces in a collection, or `None` when `buf` is not a collection.
fn collection_size(buf: &[u8]) -> Option<u32> {
    if buf.len() < 12 || !buf.starts_with(b"ttcf") {
        return None;
    }
    let count = u32_at(buf, 8)?;
    let fits = count <= MAX_FACES && 12 + count as usize * 4 <= buf.len();
    Some(if fits { count } else { 0 })
}

/// The face at `ttc_index` of a collection, or the single face when it is
/// `None`.
pub fn read_face(buf: &[u8], ttc_index: Option<u32>) -> Option<Face<'_>> {
    let at = match (ttc_index, collection_size(buf)) {
        (Some(index), Some(count)) if index < count => u32_at(buf, 12 + index as usize * 4)?,
        (None, None) => 0,
        _ => return None,
    } as usize;
    let version = u32_at(buf, at)?;
    if !SFNT_VERSIONS.contains(&version) {
        return None;
    }
    let mut tables = BTreeMap::new();
    for i in 0..u16_at(buf, at + 4)? as usize {
        let rec = at + 12 + i * 16;
        let tag: [u8; 4] = array(buf, rec)?;
        let table = Table {
            offset: u32_at(buf, rec + 8)? as usize,
            length: u32_at(buf, rec + 12)? as usize,
        };
        if table
            .offset
            .checked_add(table.length)
            .is_some_and(|end| end <= buf.len())
        {
            tables.entry(tag).or_insert(table);
        }
    }
    Some(Face {
        buf,
        version,
        ttc_index,
        tables,
    })
}

impl<'a> Face<'a> {
    /// Bytes of one table, unless the face lacks it or it is shorter than
    /// `min_length`.
    fn table(&self, tag: &[u8; 4], min_length: usize) -> Option<&'a [u8]> {
        let t = self.tables.get(tag).filter(|t| t.length >= min_length)?;
        self.buf.get(t.offset..t.offset + t.length)
    }
}

#[derive(Default)]
struct FaceNames {
    /// nameID 1.
    family: Vec<String>,
    /// nameID 2.
    subfamily: Vec<String>,
    /// nameID 16.
    typographic_family: Vec<String>,
    /// nameID 17.
    typographic_subfamily: Vec<String>,
}

const EN_US: u16 = 0x409;

/// The face's family and style names, every language it carries, en-US first.
/// Unicode and Windows records are UTF-16BE; Mac Roman records count only for
/// a name ID no Unicode or Windows record carries.
fn read_names(face: &Face) -> Option<FaceNames> {
    let name = face.table(b"name", 6)?;
    let count = u16_at(name, 2)? as usize;
    let storage = u16_at(name, 4)? as usize;
    let mut budget = MAX_NAME_BYTES;
    let mut found: Vec<(u16, u8, String)> = Vec::new();
    for rec in name[6..].chunks_exact(12).take(count) {
        let field = |i: usize| u16::from_be_bytes([rec[i * 2], rec[i * 2 + 1]]);
        let (platform, encoding, language, id) = (field(0), field(1), field(2), field(3));
        if !matches!(id, 1 | 2 | 16 | 17) {
            continue;
        }
        let start = (storage + field(5) as usize).min(name.len());
        let end = (start + field(4) as usize).min(name.len());
        let bytes = &name[start..end];
        let (rank, text) = match (platform, encoding) {
            (0, _) | (3, 0 | 1 | 10) => {
                let first = platform == 3 && language == EN_US;
                (if first { 0 } else { 1 }, utf16be(bytes))
            }
            (1, 0) => (2, mac_roman(bytes)),
            _ => continue,
        };
        budget = budget.checked_sub(bytes.len())?;
        let text = text.trim_matches(is_js_space);
        if !text.is_empty() {
            found.push((id, rank, text.to_owned()));
        }
    }
    // Stable, so names of one rank keep the table's order.
    found.sort_by_key(|(_, rank, _)| *rank);
    let of_id = |id: u16| {
        let unicode = found.iter().any(|(i, rank, _)| *i == id && *rank < 2);
        dedupe(
            found
                .iter()
                .filter(|(i, rank, _)| *i == id && (!unicode || *rank < 2))
                .map(|(_, _, text)| text.clone()),
        )
    };
    Some(FaceNames {
        family: of_id(1),
        subfamily: of_id(2),
        typographic_family: of_id(16),
        typographic_subfamily: of_id(17),
    })
}

/// NULs are dropped; an unpaired surrogate reads as U+FFFD.
fn utf16be(bytes: &[u8]) -> String {
    let units = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
        .filter(|unit| *unit != 0);
    char::decode_utf16(units)
        .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

/// Bytes 0x80–0xFF of Mac OS Roman.
#[rustfmt::skip]
const MAC_ROMAN_HIGH: [char; 128] = [
    'Ä', 'Å', 'Ç', 'É', 'Ñ', 'Ö', 'Ü', 'á', 'à', 'â', 'ä', 'ã', 'å', 'ç', 'é', 'è',
    'ê', 'ë', 'í', 'ì', 'î', 'ï', 'ñ', 'ó', 'ò', 'ô', 'ö', 'õ', 'ú', 'ù', 'û', 'ü',
    '†', '°', '¢', '£', '§', '•', '¶', 'ß', '®', '©', '™', '´', '¨', '≠', 'Æ', 'Ø',
    '∞', '±', '≤', '≥', '¥', 'µ', '∂', '∑', '∏', 'π', '∫', 'ª', 'º', 'Ω', 'æ', 'ø',
    '¿', '¡', '¬', '√', 'ƒ', '≈', '∆', '«', '»', '…', '\u{a0}', 'À', 'Ã', 'Õ', 'Œ', 'œ',
    '–', '—', '“', '”', '‘', '’', '÷', '◊', 'ÿ', 'Ÿ', '⁄', '€', '‹', '›', 'ﬁ', 'ﬂ',
    '‡', '·', '‚', '„', '‰', 'Â', 'Ê', 'Á', 'Ë', 'È', 'Í', 'Î', 'Ï', 'Ì', 'Ó', 'Ô',
    '\u{f8ff}', 'Ò', 'Ú', 'Û', 'Ù', 'ı', 'ˆ', '˜', '¯', '˘', '˙', '˚', '¸', '˝', '˛', 'ˇ',
];

fn mac_roman(bytes: &[u8]) -> String {
    bytes
        .iter()
        .filter(|b| **b != 0)
        .map(|b| match b.checked_sub(0x80) {
            Some(high) => MAC_ROMAN_HIGH[high as usize],
            None => *b as char,
        })
        .collect()
}

/// What JavaScript's `trim` removes: recorded and project font names were
/// trimmed by it. `char::is_whitespace` differs on these two alone.
fn is_js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// Case-insensitive dedupe, keeping the first spelling.
fn dedupe(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    names
        .into_iter()
        .filter(|name| seen.insert(name.to_lowercase()))
        .collect()
}

/// Weight from `OS/2` usWeightClass, else `head.macStyle` (bold → 700), else
/// 400. Italic when any record says so: fsSelection ITALIC or OBLIQUE,
/// macStyle italic, or a subfamily name with Italic or Oblique. Vendors set
/// only some of them: macOS's Avenir Next Bold Italic leaves fsSelection
/// empty, and its Ultra Light Italic says so in its names alone.
fn read_style(face: &Face, names: &FaceNames) -> (f64, bool) {
    static ITALIC: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i-u:\b(?:italic|oblique)\b)").expect("valid"));
    let os2 = face.table(b"OS/2", 64);
    let mac_style = face.table(b"head", 46).and_then(|head| u16_at(head, 44));
    let weight = match (os2.and_then(|t| u16_at(t, 4)), mac_style) {
        (Some(class), _) => css_weight(class),
        (None, Some(style)) if style & 1 != 0 => 700,
        _ => 400,
    };
    let selection = os2.and_then(|t| u16_at(t, 62)).unwrap_or(0);
    let italic = selection & 0x0201 != 0
        || mac_style.unwrap_or(0) & 2 != 0
        || names
            .typographic_subfamily
            .iter()
            .chain(&names.subfamily)
            .any(|name| ITALIC.is_match(name));
    (weight.into(), italic)
}

/// usWeightClass on the CSS scale. Some CFF fonts store 1–9 for 100–900, as
/// Skia also reads them; 0 means unset.
fn css_weight(class: u16) -> u16 {
    match class {
        0 => 400,
        1..=9 => class * 100,
        _ => class.min(1000),
    }
}

/// A variable font's `wght` axis as `[min, max]`, or `None` when the face has
/// no such axis or it spans a single value.
fn read_weight_axis(face: &Face) -> Option<[f64; 2]> {
    let fvar = face.table(b"fvar", 16)?;
    let axes = u16_at(fvar, 4)? as usize;
    let count = u16_at(fvar, 8)? as usize;
    let size = u16_at(fvar, 10)? as usize;
    if size < 20 {
        return None;
    }
    for i in 0..count {
        let axis = fvar.get(axes + i * size..)?.get(..20)?;
        if !axis.starts_with(b"wght") {
            continue;
        }
        let fixed = |at| Some(f64::from(i32::from_be_bytes(array(axis, at)?)) / 65536.0);
        let (min, max) = (fixed(4)?.max(1.0), fixed(12)?.min(1000.0));
        return (min < max).then_some([min, max]);
    }
    None
}

/// One value, or the range of a variable font, on the CSS scale (1–1000).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Weight {
    One(f64),
    Range([f64; 2]),
}

/// What the catalog keys a face by.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Identity {
    /// Every family name, typographic first. Never empty.
    pub families: Vec<String>,
    pub weight: Weight,
    pub italic: bool,
}

/// `None` for a face with no family name.
pub fn read_identity(face: &Face) -> Option<Identity> {
    let names = read_names(face)?;
    let (weight, italic) = read_style(face, &names);
    let families = dedupe(names.typographic_family.into_iter().chain(names.family));
    (!families.is_empty()).then(|| Identity {
        families,
        weight: read_weight_axis(face).map_or(Weight::One(weight), Weight::Range),
        italic,
    })
}

/// The private-use block a Windows symbol cmap (platform 3, encoding 0) maps
/// its glyphs into.
const SYMBOL_BASE: u32 = 0xf000;

/// Code points the face maps to a glyph other than .notdef, as sorted, merged,
/// inclusive `start, end` pairs, from every Unicode or Windows symbol cmap
/// subtable in format 4 (BMP) or 12 (full range); other formats are ignored.
///
/// A symbol subtable covers its own codes, and each code U+F000–F0FF it maps
/// also covers the low byte it stands for (U+F041 covers U+0041): Chromium's
/// shaper (HarfBuzz) looks a code point up to U+00FF at U+F000 + it in a
/// symbol font, so text typed as plain letters draws its symbols.
pub fn read_coverage(face: &Face) -> Option<Vec<u32>> {
    let cmap = face.table(b"cmap", 4)?;
    let count = u16_at(cmap, 2)? as usize;
    let mut budget = MAX_CMAP_STEPS;
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    for rec in cmap[4..].chunks_exact(8).take(count) {
        let symbol = match (u16_at(rec, 0)?, u16_at(rec, 2)?) {
            (0, encoding) if encoding != 5 => false,
            (3, 1 | 10) => false,
            (3, 0) => true,
            _ => continue,
        };
        let at = u32_at(rec, 4)? as usize;
        let first = pairs.len();
        match u16_at(cmap, at) {
            Some(4) => read_format4(cmap, at, &mut budget, &mut pairs)?,
            Some(12) => read_format12(cmap, at, &mut budget, &mut pairs)?,
            _ => continue,
        }
        if symbol {
            for i in first..pairs.len() {
                let (lo, hi) = (
                    pairs[i].0.max(SYMBOL_BASE),
                    pairs[i].1.min(SYMBOL_BASE + 0xff),
                );
                if lo <= hi {
                    pairs.push((lo - SYMBOL_BASE, hi - SYMBOL_BASE));
                }
            }
        }
    }
    Some(merge_ranges(pairs))
}

/// `None` only when `budget` runs out; a damaged subtable adds nothing.
fn read_format4(
    cmap: &[u8],
    at: usize,
    budget: &mut usize,
    out: &mut Vec<(u32, u32)>,
) -> Option<()> {
    let Some(seg_x2) = u16_at(cmap, at + 6) else {
        return Some(());
    };
    let seg_count = seg_x2 as usize >> 1;
    let ends = at + 14;
    let starts = ends + seg_count * 2 + 2;
    let deltas = starts + seg_count * 2;
    let range_offsets = deltas + seg_count * 2;
    if ends > cmap.len() || range_offsets + seg_count * 2 > cmap.len() {
        return Some(());
    }
    for s in 0..seg_count {
        let start = u16_at(cmap, starts + s * 2)?;
        let end = u16_at(cmap, ends + s * 2)?.min(0xfffe);
        let delta = u16_at(cmap, deltas + s * 2)?;
        let range_at = range_offsets + s * 2;
        let range_offset = u16_at(cmap, range_at)? as usize;
        if start > end {
            continue;
        }
        *budget = budget.checked_sub((end - start) as usize + 1)?;
        let mut run: Option<u16> = None;
        for c in start..=end {
            let glyph = if range_offset == 0 {
                c.wrapping_add(delta)
            } else {
                match u16_at(cmap, range_at + range_offset + (c - start) as usize * 2) {
                    None | Some(0) => 0,
                    Some(glyph) => glyph.wrapping_add(delta),
                }
            };
            if glyph != 0 {
                run.get_or_insert(c);
            } else if let Some(from) = run.take() {
                out.push((from.into(), u32::from(c) - 1));
            }
        }
        if let Some(from) = run {
            out.push((from.into(), end.into()));
        }
    }
    Some(())
}

/// `None` only when `budget` runs out; a damaged subtable adds nothing.
fn read_format12(
    cmap: &[u8],
    at: usize,
    budget: &mut usize,
    out: &mut Vec<(u32, u32)>,
) -> Option<()> {
    let groups = u32_at(cmap, at + 12)
        .and_then(|n| (n as usize).checked_mul(12))
        .and_then(|len| cmap.get(at + 16..)?.get(..len));
    let Some(groups) = groups else {
        return Some(());
    };
    *budget = budget.checked_sub(groups.len() / 12)?;
    for group in groups.chunks_exact(12) {
        let start = u32_at(group, 0)?;
        let end = u32_at(group, 4)?.min(0x10_ffff);
        // A group starting at glyph 0 maps its first code point to .notdef.
        let first = start.saturating_add(u32::from(u32_at(group, 8)? == 0));
        if first <= end {
            out.push((first, end));
        }
    }
    Some(())
}

fn merge_ranges(mut pairs: Vec<(u32, u32)>) -> Vec<u32> {
    pairs.sort_unstable();
    let mut merged: Vec<u32> = Vec::new();
    for (start, end) in pairs {
        match merged.last_mut() {
            Some(last) if start <= *last + 1 => *last = end.max(*last),
            _ => merged.extend([start, end]),
        }
    }
    merged
}

/// One face of a collection as a standalone single-face font.
///
/// The table directory is rebuilt in tag order with 4-byte aligned, zero-padded
/// tables; a table two records share is copied once. `DSIG` is dropped: it
/// signs the collection's bytes, not these. Table checksums are recomputed,
/// and so is `head.checkSumAdjustment`, over the new file.
pub fn extract_face(buf: &[u8], ttc_index: u32) -> Option<Vec<u8>> {
    let mut face = read_face(buf, Some(ttc_index))?;
    face.tables.remove(b"DSIG");
    let n = face.tables.len();
    let directory = u16::try_from(n * 16).ok()?;
    let mut placed: HashMap<(usize, usize), usize> = HashMap::new();
    let mut size = 12 + n * 16;
    for t in face.tables.values() {
        placed.entry((t.offset, t.length)).or_insert_with(|| {
            let at = size;
            size += t.length.next_multiple_of(4);
            at
        });
    }
    if size > buf.len().saturating_mul(MAX_EXTRACT_GROWTH) {
        return None;
    }
    let mut out = vec![0; size];
    for (&(offset, length), &at) in &placed {
        out[at..at + length].copy_from_slice(&buf[offset..offset + length]);
    }
    let log2 = n.checked_ilog2().unwrap_or(0) as u16;
    let search_range: u16 = if n > 0 { 16 << log2 } else { 0 };
    put(&mut out, 0, &face.version.to_be_bytes());
    put(&mut out, 4, &(n as u16).to_be_bytes());
    put(&mut out, 6, &search_range.to_be_bytes());
    put(&mut out, 8, &log2.to_be_bytes());
    put(&mut out, 10, &(directory - search_range).to_be_bytes());
    let adjustment = face
        .tables
        .get(b"head")
        .filter(|t| t.length >= 12)
        .map(|t| placed[&(t.offset, t.length)] + 8);
    if let Some(at) = adjustment {
        put(&mut out, at, &[0; 4]);
    }
    for (i, (tag, t)) in face.tables.iter().enumerate() {
        let at = placed[&(t.offset, t.length)];
        let sum = checksum(&out[at..at + t.length]);
        let rec = 12 + i * 16;
        put(&mut out, rec, tag);
        put(&mut out, rec + 4, &sum.to_be_bytes());
        put(&mut out, rec + 8, &u32::try_from(at).ok()?.to_be_bytes());
        put(&mut out, rec + 12, &(t.length as u32).to_be_bytes());
    }
    if let Some(at) = adjustment {
        let sum = 0xb1b0_afba_u32.wrapping_sub(checksum(&out));
        put(&mut out, at, &sum.to_be_bytes());
    }
    Some(out)
}

fn put(out: &mut [u8], at: usize, bytes: &[u8]) {
    out[at..at + bytes.len()].copy_from_slice(bytes);
}

/// The OpenType table checksum: the sum of big-endian uint32 words, the last
/// one zero-padded.
fn checksum(bytes: &[u8]) -> u32 {
    bytes.chunks(4).fold(0, |sum: u32, chunk| {
        let mut word = [0; 4];
        word[..chunk.len()].copy_from_slice(chunk);
        sum.wrapping_add(u32::from_be_bytes(word))
    })
}

#[cfg(test)]
mod tests {
    use super::super::synthetic::*;
    use super::*;

    fn only(buf: &[u8]) -> Face<'_> {
        let mut faces: Vec<_> = read_faces(buf).collect();
        assert_eq!(faces.len(), 1);
        faces.remove(0)
    }

    fn identity(buf: &[u8]) -> Identity {
        read_identity(&only(buf)).unwrap()
    }

    fn covers(ranges: &[u32], code: u32) -> bool {
        ranges.chunks(2).any(|r| (r[0]..=r[1]).contains(&code))
    }

    fn coverage(cmap: Vec<u8>) -> Vec<u32> {
        let buf = font(&FontSpec {
            cmap: Some(cmap),
            ..FontSpec::default()
        });
        read_coverage(&only(&buf)).unwrap()
    }

    fn style(spec: &FontSpec) -> (Weight, bool) {
        let identity = identity(&font(spec));
        (identity.weight, identity.italic)
    }

    #[test]
    fn a_static_semibold_answers_to_its_typographic_family_first() {
        let buf = font(&FontSpec {
            family: "Example Sans SemiBold",
            typographic_family: Some("Example Sans"),
            subfamily: "SemiBold",
            weight: 600,
            ..FontSpec::default()
        });
        assert_eq!(
            identity(&buf),
            Identity {
                families: vec!["Example Sans".into(), "Example Sans SemiBold".into()],
                weight: Weight::One(600.0),
                italic: false,
            }
        );
    }

    #[test]
    fn a_family_repeated_across_ids_and_languages_is_listed_once_en_us_first() {
        let name = name_table(&[
            (3, 0x407, 1, utf16("Beispiel")),
            (3, 0x409, 1, utf16("Example")),
            (3, 0x409, 16, utf16("EXAMPLE")),
            (1, 0, 1, b"Mac Only".to_vec()),
        ]);
        let buf = sfnt(&[(*b"name", name)]);
        assert_eq!(identity(&buf).families, ["EXAMPLE", "Beispiel"]);
    }

    #[test]
    fn mac_roman_names_count_only_for_an_id_no_windows_record_carries() {
        let name = name_table(&[
            (1, 0, 1, b"Caf\x8e Mac\xca\xf0".to_vec()),
            (3, 0x409, 2, utf16("Regular")),
        ]);
        let buf = sfnt(&[(*b"name", name)]);
        assert_eq!(identity(&buf).families, ["Café Mac\u{a0}\u{f8ff}"]);
    }

    #[test]
    fn a_name_is_trimmed_as_javascript_trims_and_loses_its_nuls() {
        let name = name_table(&[
            (3, 0x409, 16, utf16("\u{feff} \0Ex\0ample\u{3000}\n")),
            (3, 0x409, 1, utf16("\u{85}Next Line")),
            (3, 0x407, 1, utf16(" \0 ")),
        ]);
        let buf = sfnt(&[(*b"name", name)]);
        assert_eq!(identity(&buf).families, ["Example", "\u{85}Next Line"]);
    }

    #[test]
    fn an_unpaired_surrogate_in_a_name_reads_as_the_replacement_character() {
        let name = name_table(&[(3, 0x409, 1, vec![0xd8, 0x3d, 0, b'A'])]);
        let buf = sfnt(&[(*b"name", name)]);
        assert_eq!(identity(&buf).families, ["\u{fffd}A"]);
    }

    #[test]
    fn style_comes_from_os2_and_from_head_when_os2_is_missing() {
        let plain = FontSpec::default();
        let light_italic = FontSpec {
            italic: true,
            weight: 300,
            ..FontSpec::default()
        };
        assert_eq!(style(&light_italic), (Weight::One(300.0), true));
        let head_only = FontSpec {
            no_os2: true,
            mac_style: 3,
            ..FontSpec::default()
        };
        assert_eq!(style(&head_only), (Weight::One(700.0), true));
        assert_eq!(
            style(&FontSpec {
                no_os2: true,
                ..plain
            }),
            (Weight::One(400.0), false)
        );
    }

    #[test]
    fn a_face_is_italic_when_mac_style_or_its_subfamily_name_says_so() {
        // As macOS's Avenir Next Bold Italic: OS/2 present, its ITALIC bit clear.
        let bold_italic = FontSpec {
            weight: 700,
            mac_style: 3,
            ..FontSpec::default()
        };
        assert_eq!(style(&bold_italic), (Weight::One(700.0), true));
        // As its Ultra Light Italic: only the names say italic.
        let named = |subfamily| {
            style(&FontSpec {
                typographic_family: Some("Avenir Next"),
                subfamily,
                weight: 275,
                ..FontSpec::default()
            })
        };
        assert_eq!(named("Ultra Light Italic"), (Weight::One(275.0), true));
        assert_eq!(named("ULTRA OBLIQUE"), (Weight::One(275.0), true));
        assert_eq!(named("Ultra Light"), (Weight::One(275.0), false));
        assert_eq!(named("Italics"), (Weight::One(275.0), false));
    }

    #[test]
    fn a_weight_class_is_put_on_the_css_scale() {
        assert_eq!(
            [0, 1, 9, 10, 450, 1200].map(css_weight),
            [400, 100, 900, 10, 450, 1000]
        );
    }

    #[test]
    fn a_variable_font_carries_its_wght_range_not_the_default_instance() {
        let axis = |min, max| {
            style(&FontSpec {
                weight_axis: Some((min, max)),
                ..FontSpec::default()
            })
            .0
        };
        assert_eq!(axis(100.0, 900.0), Weight::Range([100.0, 900.0]));
        assert_eq!(axis(0.0, 2000.0), Weight::Range([1.0, 1000.0]));
        assert_eq!(axis(500.0, 500.0), Weight::One(400.0));
    }

    #[test]
    fn reads_the_bundled_variable_cjk_font() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../assets/fonts/NotoSansSC-VF.ttf"
        );
        let buf = std::fs::read(path).unwrap();
        let identity = identity(&buf);
        assert!(identity
            .families
            .iter()
            .any(|f| f.to_lowercase() == "noto sans sc"));
        assert!(matches!(identity.weight, Weight::Range(_)));
        assert!(covers(&read_coverage(&only(&buf)).unwrap(), '中' as u32));
    }

    #[test]
    fn format_4_covers_its_segments_minus_code_points_mapped_to_glyph_0() {
        let segments = [
            Segment::delta(0x41, 0x43),
            Segment::glyphs(0x61, &[5, 0, 6, 7], 0),
        ];
        let cmap = cmap_table(&[(3, 1, cmap_format4(&segments))]);
        assert_eq!(coverage(cmap), [0x41, 0x43, 0x61, 0x61, 0x63, 0x64]);
    }

    #[test]
    fn format_12_reaches_beyond_the_bmp_and_joins_format_4() {
        let cmap = cmap_table(&[
            (3, 1, cmap_format4(&[Segment::delta(0x41, 0x41)])),
            (
                3,
                10,
                cmap_format12(&[(0x1f600, 0x1f602, 3), (0x20000, 0x20001, 0)]),
            ),
            (0, 3, cmap_format12(&[(0x42, 0x44, 9)])),
        ]);
        assert_eq!(
            coverage(cmap),
            [0x41, 0x44, 0x1f600, 0x1f602, 0x20001, 0x20001]
        );
    }

    #[test]
    fn format_4_adds_its_delta_to_a_glyph_array_entry() {
        let cmap = cmap_table(&[(3, 1, cmap_format4(&[Segment::glyphs(0x61, &[5, 6], -5)]))]);
        assert_eq!(coverage(cmap), [0x62, 0x62]);
    }

    #[test]
    fn a_mac_or_variation_sequence_subtable_is_ignored() {
        let latin = || cmap_format4(&[Segment::delta(0x41, 0x41)]);
        let cmap = cmap_table(&[(1, 0, latin()), (0, 5, latin())]);
        assert!(coverage(cmap).is_empty());
    }

    #[test]
    fn a_symbol_font_covers_its_codes_and_the_low_bytes_they_stand_for() {
        let cmap = cmap_table(&[(3, 0, cmap_format4(&[Segment::delta(0xf041, 0xf042)]))]);
        assert_eq!(coverage(cmap), [0x41, 0x42, 0xf041, 0xf042]);
    }

    fn collection() -> Vec<u8> {
        let shared = cmap_table(&[(3, 1, cmap_format4(&[Segment::delta(0x30, 0x39)]))]);
        let face = |weight| {
            face_tables(&FontSpec {
                family: "Pair",
                weight,
                cmap: Some(shared.clone()),
                ..FontSpec::default()
            })
        };
        ttc(&[face(400), face(700)])
    }

    #[test]
    fn an_extracted_face_is_a_standalone_font_with_the_source_faces_tables() {
        let collection = collection();
        for index in [0, 1] {
            let source = read_face(&collection, Some(index)).unwrap();
            let out = extract_face(&collection, index).unwrap();
            let face = only(&out);
            assert_eq!(face.ttc_index, None);
            assert_eq!(read_identity(&face), read_identity(&source));
            assert!(face.tables.keys().eq(source.tables.keys()));
            for (tag, t) in &face.tables {
                assert_eq!(t.offset % 4, 0, "{tag:?} is 4-byte aligned");
                if tag != b"head" {
                    assert_eq!(face.table(tag, 0), source.table(tag, 0), "{tag:?}");
                }
            }
        }
        assert_eq!(extract_face(&collection, 2), None);
    }

    #[test]
    fn an_extracted_faces_checksums_hold() {
        let out = extract_face(&collection(), 0).unwrap();
        let face = only(&out);
        let head = face.tables[b"head"];
        let adjustment = u32_at(&out, head.offset + 8).unwrap();
        for (i, (tag, t)) in face.tables.iter().enumerate() {
            let sum = checksum(&out[t.offset..t.offset + t.length]);
            let expected = sum.wrapping_sub(if tag == b"head" { adjustment } else { 0 });
            assert_eq!(u32_at(&out, 12 + i * 16 + 4), Some(expected), "{tag:?}");
        }
        assert_eq!(checksum(&out), 0xb1b0_afba);
    }

    #[test]
    fn extraction_drops_the_collections_signature_and_writes_a_shared_table_once() {
        let mut tables = face_tables(&FontSpec::default());
        tables.push((*b"DSIG", vec![7; 8]));
        tables.push((*b"aaaa", vec![9; 401]));
        tables.push((*b"bbbb", vec![9; 401]));
        let out = extract_face(&ttc(&[tables]), 0).unwrap();
        let face = only(&out);
        assert!(!face.tables.contains_key(b"DSIG"));
        assert_eq!(face.tables[b"aaaa"].offset, face.tables[b"bbbb"].offset);
    }

    #[test]
    fn no_truncation_or_corruption_of_a_font_panics() {
        let single = font(&FontSpec {
            typographic_family: Some("Broken Family"),
            weight_axis: Some((200.0, 800.0)),
            ..FontSpec::default()
        });
        let read_all = |buf: &[u8]| {
            for face in read_faces(buf) {
                read_identity(&face);
                read_coverage(&face);
            }
            extract_face(buf, 0);
            extract_face(buf, 1);
        };
        for good in [single, collection()] {
            for at in 0..good.len() {
                read_all(&good[..at]);
                for value in [0, 0x7f, 0xff] {
                    let mut bad = good.clone();
                    bad[at] = value;
                    read_all(&bad);
                    // A whole field at its extreme.
                    let end = (at + 4).min(bad.len());
                    bad[at..end].fill(value);
                    read_all(&bad);
                }
            }
        }
    }

    #[test]
    fn bytes_that_are_not_a_font_read_as_no_face() {
        for buf in [&b"not a font at all"[..], b"", b"ttcf"] {
            assert_eq!(read_faces(buf).count(), 0);
            assert_eq!(extract_face(buf, 0), None);
        }
        let mut lying = collection();
        lying[8..12].fill(0xff);
        assert_eq!(read_faces(&lying).count(), 0, "more faces than it can hold");
    }

    #[test]
    fn a_table_past_the_end_is_skipped_and_the_rest_still_read() {
        let mut buf = font(&FontSpec::default());
        let cmap = only(&buf)
            .tables
            .keys()
            .position(|tag| tag == b"cmap")
            .unwrap();
        let len = buf.len() as u32;
        put(&mut buf, 12 + cmap * 16 + 8, &len.to_be_bytes());
        let face = only(&buf);
        assert_eq!(read_coverage(&face), None);
        assert!(read_identity(&face).is_some());
    }

    #[test]
    fn records_aliasing_one_region_do_not_multiply_the_work() {
        // Every segment spans the BMP.
        let segments: Vec<_> = (0..4000).map(|_| Segment::delta(0, 0xfffe)).collect();
        let buf = font(&FontSpec {
            cmap: Some(cmap_table(&[(3, 1, cmap_format4(&segments))])),
            ..FontSpec::default()
        });
        assert_eq!(read_coverage(&only(&buf)), None);
        // Every table is the whole file.
        let mut buf = ttc(&[(0..64u8)
            .map(|i| ([b'a', b'a', b'a', i], vec![i; 4]))
            .collect()]);
        let len = buf.len() as u32;
        for i in 0..64 {
            let rec = 16 + 12 + i * 16;
            put(&mut buf, rec + 8, &(i as u32).to_be_bytes());
            put(&mut buf, rec + 12, &(len - i as u32).to_be_bytes());
        }
        assert_eq!(extract_face(&buf, 0), None);
    }
}
