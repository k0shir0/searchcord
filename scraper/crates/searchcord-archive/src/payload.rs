//! Lossless storage for the optional writable collection format. The search
//! index and the message rows are independent of the compressed bodies.
use rusqlite::{Connection, functions::FunctionFlags};
use std::{
    io::{self, ErrorKind},
    ops::Range,
};

pub const VERSION: i64 = 12;
const ROWS: usize = 100;
const TARGET_BYTES: usize = 256 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const HEADER: usize = 12;

fn invalid() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "Invalid or damaged archive payload block",
    )
}

/// Each frame holds up to one page of canonical JSON. Lengths are in bytes.
/// Keep the snowflake next to the body to catch references to the wrong slot.
pub struct Block {
    compressor: zstd::bulk::Compressor<'static>,
    bytes: Vec<u8>,
    count: usize,
}

impl Block {
    pub fn new() -> io::Result<Self> {
        let mut compressor = zstd::bulk::Compressor::new(3)?;
        compressor.include_checksum(true)?;
        Ok(Self {
            compressor,
            bytes: Vec::new(),
            count: 0,
        })
    }

    pub fn needs_flush(&self, text: &str) -> bool {
        self.count == ROWS
            || (self.count != 0 && self.bytes.len() + HEADER + text.len() > TARGET_BYTES)
    }

    pub fn push(&mut self, id: i64, text: &str) -> io::Result<usize> {
        if self.needs_flush(text) || text.len() > MAX_BYTES - HEADER {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Archive payload exceeds the block limit",
            ));
        }
        let slot = self.count;
        self.bytes.extend_from_slice(&id.to_le_bytes());
        self.bytes
            .extend_from_slice(&(text.len() as u32).to_le_bytes());
        self.bytes.extend_from_slice(text.as_bytes());
        self.count += 1;
        Ok(slot)
    }

    pub fn take(&mut self) -> io::Result<Option<Vec<u8>>> {
        if self.count == 0 {
            return Ok(None);
        }
        let result = self.compressor.compress(&self.bytes)?;
        self.bytes.clear();
        self.count = 0;
        Ok(Some(result))
    }
}

#[derive(Default)]
struct Reader {
    decoder: zstd::bulk::Decompressor<'static>,
    compressed: Vec<u8>,
    bytes: Vec<u8>,
    slots: Vec<(i64, Range<usize>)>,
}

impl Reader {
    fn load(&mut self, data: &[u8]) -> io::Result<()> {
        let size = zstd::zstd_safe::get_frame_content_size(data)
            .map_err(|_| invalid())?
            .filter(|n| (HEADER as u64..=MAX_BYTES as u64).contains(n))
            .ok_or_else(invalid)?;
        if data.len() > zstd::zstd_safe::compress_bound(MAX_BYTES)
            || zstd::zstd_safe::find_frame_compressed_size(data).ok() != Some(data.len())
        {
            return Err(invalid());
        }
        // Invalidate the cache before reusing its buffers, including on errors.
        self.compressed.clear();
        self.slots.clear();
        self.bytes.resize(size as usize, 0);
        self.decoder.window_log_max(26)?;
        if self
            .decoder
            .decompress_to_buffer(data, self.bytes.as_mut_slice())?
            != size as usize
        {
            return Err(invalid());
        }
        let bytes = &self.bytes;
        let mut i = 0;
        while i < bytes.len() {
            if bytes.len() - i < HEADER || self.slots.len() >= ROWS {
                return Err(invalid());
            }
            let id = i64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
            let n = u32::from_le_bytes(bytes[i + 8..i + HEADER].try_into().unwrap()) as usize;
            i += HEADER;
            if n > bytes.len() - i {
                return Err(invalid());
            }
            self.slots.push((id, i..i + n));
            i += n;
        }
        self.compressed.extend_from_slice(data);
        Ok(())
    }

    fn read(&mut self, data: &[u8], slot: usize, id: i64) -> io::Result<String> {
        // Compare the encoded bytes, since a rolled-back transaction can reuse a block ID.
        if data.is_empty() {
            return Err(invalid());
        }
        if self.compressed != data {
            self.load(data)?;
        }
        let (_, range) = self
            .slots
            .get(slot)
            .filter(|(stored, _)| *stored == id)
            .ok_or_else(invalid)?;
        let body = std::str::from_utf8(&self.bytes[range.clone()])
            .map_err(|_| invalid())?
            .to_owned();
        if self.bytes.len() > TARGET_BYTES {
            *self = Self::default();
        }
        Ok(body)
    }
}

pub fn install_reader(db: &Connection) -> rusqlite::Result<()> {
    let last = std::cell::RefCell::new(Reader::default());
    db.create_scalar_function(
        "searchcord_payload",
        3,
        FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_DETERMINISTIC
            | FunctionFlags::SQLITE_INNOCUOUS,
        move |ctx| {
            let data = ctx.get_raw(0).as_blob()?;
            last.borrow_mut()
                .read(data, ctx.get(1)?, ctx.get(2)?)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
        },
    )
}
