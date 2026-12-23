//! The few operations on pictures the main process does itself: premultiplied
//! BGRA, which is what the capture windows paint, to and from PNG.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use image::{
    codecs::png::{CompressionType, FilterType, PngEncoder},
    ExtendedColorType, ImageEncoder, ImageFormat, ImageResult,
};
use napi::bindgen_prelude::{Buffer, Result};
use napi_derive::napi;

#[napi(object)]
pub struct BgraPicture {
    pub bgra: Buffer,
    pub width: u32,
    pub height: u32,
}

fn checked(bgra: &[u8], width: u32, height: u32) -> Result<()> {
    if width == 0 || height == 0 || bgra.len() as u64 != u64::from(width) * u64::from(height) * 4 {
        return Err(napi::Error::from_reason(
            "The picture does not have that size",
        ));
    }
    Ok(())
}

#[napi]
pub fn png_from_bgra(bgra: Buffer, width: u32, height: u32) -> Result<Buffer> {
    checked(&bgra, width, height)?;
    encode(&bgra, width, height)
        .map(Into::into)
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Null for bytes that are no PNG.
#[napi]
pub fn bgra_from_png(png: Buffer) -> Option<BgraPicture> {
    let (bgra, width, height) = decode(&png).ok()?;
    Some(BgraPicture {
        bgra: bgra.into(),
        width,
        height,
    })
}

/// Each pixel is the mean of the source area it covers. Right for making a
/// picture smaller, which is all the app does; larger repeats pixels.
#[napi]
pub fn resize_bgra(
    bgra: Buffer,
    width: u32,
    height: u32,
    to_width: u32,
    to_height: u32,
) -> Result<Buffer> {
    checked(&bgra, width, height)?;
    let [width, height, to_width, to_height] =
        [width, height, to_width, to_height].map(|side| side as usize);
    Ok(resize(&bgra, (width, height), (to_width, to_height)).into())
}

fn encode(bgra: &[u8], width: u32, height: u32) -> ImageResult<Vec<u8>> {
    let mut rgba = bgra.to_vec();
    for pixel in rgba.chunks_exact_mut(4) {
        let [b, g, r, a] = [pixel[0], pixel[1], pixel[2], pixel[3]];
        let alone = |channel: u8| match u32::from(a) {
            0 => 0,
            255 => channel,
            a => ((u32::from(channel) * 510 + a) / (2 * a)).min(255) as u8,
        };
        pixel.copy_from_slice(&[alone(r), alone(g), alone(b), a]);
    }
    let mut png = Vec::new();
    PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::Adaptive)
        .write_image(&rgba, width, height, ExtendedColorType::Rgba8)?;
    Ok(png)
}

fn decode(png: &[u8]) -> ImageResult<(Vec<u8>, u32, u32)> {
    let picture = image::load_from_memory_with_format(png, ImageFormat::Png)?.into_rgba8();
    let (width, height) = picture.dimensions();
    let mut pixels = picture.into_raw();
    for pixel in pixels.chunks_exact_mut(4) {
        let [r, g, b, a] = [pixel[0], pixel[1], pixel[2], pixel[3]];
        let over = |channel: u8| ((u16::from(channel) * u16::from(a) + 127) / 255) as u8;
        pixel.copy_from_slice(&[over(b), over(g), over(r), a]);
    }
    Ok((pixels, width, height))
}

fn resize(bgra: &[u8], (width, height): (usize, usize), to: (usize, usize)) -> Vec<u8> {
    // The source pixels one pixel of the result covers, along one side.
    let covered = |at: usize, side: usize, to: usize| {
        let first = at * side / to;
        first..((at + 1) * side / to).max(first + 1)
    };
    let mut out = Vec::with_capacity(to.0 * to.1 * 4);
    for y in 0..to.1 {
        let rows = covered(y, height, to.1);
        for x in 0..to.0 {
            let columns = covered(x, width, to.0);
            let mut sum = [0u64; 4];
            for row in rows.clone() {
                let line = &bgra[(row * width + columns.start) * 4..][..columns.len() * 4];
                for pixel in line.chunks_exact(4) {
                    for (sum, channel) in sum.iter_mut().zip(pixel) {
                        *sum += u64::from(*channel);
                    }
                }
            }
            let count = (rows.len() * columns.len()) as u64;
            out.extend(sum.map(|sum| ((2 * sum + count) / (2 * count)) as u8));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_png_gives_back_the_picture_it_was_made_from() {
        // Opaque, half, clear, and a colour that fills its alpha.
        let bgra = [10, 20, 30, 255, 0, 64, 128, 128, 0, 0, 0, 0, 7, 7, 7, 7];
        assert_eq!(
            decode(&encode(&bgra, 2, 2).unwrap()).unwrap(),
            (bgra.to_vec(), 2, 2)
        );
    }

    #[test]
    fn a_png_holds_the_colours_without_their_alpha() {
        let png = encode(&[0, 64, 128, 128], 1, 1).unwrap();
        let rgba = image::load_from_memory(&png).unwrap().into_rgba8();
        assert_eq!(rgba.into_raw(), [255, 128, 0, 128]);
    }

    #[test]
    fn bytes_that_are_no_png_are_refused() {
        assert!(decode(b"no picture").is_err());
        let png = encode(&[1; 64 * 64 * 4], 64, 64).unwrap();
        assert!(decode(&png[..png.len() / 2]).is_err());
    }

    #[test]
    fn a_smaller_picture_is_the_mean_of_what_it_covers() {
        // 3 by 2 to 1 by 1, then one row kept as it is.
        let rows = [[0u8, 30, 60], [90, 120, 151]];
        let bgra: Vec<u8> = rows
            .iter()
            .flatten()
            .flat_map(|v| [*v, 0, 0, 255])
            .collect();
        assert_eq!(resize(&bgra, (3, 2), (1, 1)), [75, 0, 0, 255]);
        assert_eq!(resize(&bgra, (3, 2), (3, 2)), bgra);
    }
}
