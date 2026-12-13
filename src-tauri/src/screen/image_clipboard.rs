//! Clipboard-only PNG delivery; never inject input or retain previous items.
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};

pub(crate) const MAX_PNG_ENCODED: usize = 4 * MAX_PNG_BYTES.div_ceil(3);
const MAX_PNG_BYTES: usize = 8 * 1024 * 1024;
const MAX_PIXELS: u64 = 16_000_000;

pub(crate) fn decode_png(encoded: &str) -> Result<Vec<u8>, &'static str> {
    if encoded.len() > MAX_PNG_ENCODED {
        return Err("INVALID_REQUEST");
    }
    let png = STANDARD.decode(encoded).map_err(|_| "INVALID_REQUEST")?;
    if png.len() > MAX_PNG_BYTES {
        return Err("INVALID_REQUEST");
    }
    let mut reader = ImageReader::with_format(std::io::Cursor::new(&png), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_PIXELS * 8);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| "INVALID_REQUEST")?;
    let (w, h) = decoder.dimensions();
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err("INVALID_REQUEST");
    }
    // Check the complete image rather than trusting a signature or dimensions alone.
    let mut pixels = vec![0; decoder.total_bytes() as usize];
    decoder
        .read_image(&mut pixels)
        .map_err(|_| "INVALID_REQUEST")?;
    Ok(png)
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardTypePNG, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSData};

    static LEASE: std::sync::Mutex<()> = std::sync::Mutex::new(());

    pub(super) fn copy(pasteboard: &NSPasteboard, png: &[u8]) -> Result<isize, &'static str> {
        let _lock = LEASE.lock().unwrap_or_else(|e| e.into_inner());
        let item = NSPasteboardItem::new();
        if !item.setData_forType(&NSData::with_bytes(png), unsafe { NSPasteboardTypePNG }) {
            return Err("CLIPBOARD_WRITE_FAILED");
        }
        pasteboard.clearContents();
        if !pasteboard.writeObjects(&NSArray::from_retained_slice(&[ProtocolObject::<
            dyn NSPasteboardWriting,
        >::from_retained(
            item
        )])) {
            return Err("CLIPBOARD_WRITE_FAILED");
        }
        Ok(pasteboard.changeCount())
    }

    pub(super) fn expire(pasteboard: &NSPasteboard, written: isize) -> bool {
        let _lock = LEASE.lock().unwrap_or_else(|e| e.into_inner());
        if pasteboard.changeCount() != written {
            return false;
        }
        pasteboard.clearContents();
        true
    }

    #[cfg(test)]
    #[test]
    fn lease_never_clears_a_newer_pasteboard_item() {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let stale = copy(&board, b"first").unwrap();
        let current = copy(&board, b"newer").unwrap();
        assert!(!expire(&board, stale));
        assert_eq!(board.changeCount(), current);
        assert!(expire(&board, current));
    }
}

pub(crate) fn copy_png(png: &[u8]) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSPasteboard;
        let written = objc2::rc::autoreleasepool(|_| {
            platform::copy(&NSPasteboard::generalPasteboard(), png)
        })?;
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            let cleared = objc2::rc::autoreleasepool(|_| {
                platform::expire(&NSPasteboard::generalPasteboard(), written)
            });
            log::info!("operation=desktop_image_clipboard_cleanup cleared={cleared}");
        });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = png;
        Err("SCREEN_UNSUPPORTED")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_or_oversized_png() {
        assert!(decode_png("!").is_err());
        assert!(decode_png(&STANDARD.encode(b"not a PNG")).is_err());
        assert!(decode_png(&"A".repeat(MAX_PNG_ENCODED + 1)).is_err());
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let bytes = png.into_inner();
        assert_eq!(decode_png(&STANDARD.encode(&bytes)).unwrap(), bytes);
    }
}
