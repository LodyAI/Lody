//! Pure-Rust, zero-unsafe, read-only SQLite 3 + WAL frame overlay reader.
//!
//! Used ONLY when a stable Lody SQLite database has a non-empty `-wal` sidecar
//! so we can read committed WAL frames without:
//! - copying a multi-GB main database to a temp directory,
//! - creating `-shm` or `-wal` sidecars in `data_dir`, or
//! - taking POSIX locks on stable Lody's files.
//!
//! When `-wal` is absent or 0 bytes, callers use `rusqlite` directly with
//! `mode=ro&immutable=1`.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const WAL_MAGIC_LE_CHECKSUM: u32 = 0x377f_0682;
const WAL_MAGIC_BE_CHECKSUM: u32 = 0x377f_0683;
const WAL_FORMAT_VERSION: u32 = 3_007_000;
const WAL_HEADER_SIZE: usize = 32;
const WAL_FRAME_HEADER_SIZE: usize = 24;
const MAX_BTREE_DEPTH: usize = 64;
const MAX_OVERFLOW_PAGES: usize = 256 * 1024;
const ROOST_PAGE_BYTES: usize = 7936;
const ROOST_PAGE_ROWS: usize = 64;
const ROOST_COMPRESS_LIMIT: usize = 16 * 1024 * 1024;
const ROOST_PAGE_CACHE_LIMIT: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SqlValue {
    Null,
    Int(i64),
    Float(u64),
    Text(String),
    Blob(Vec<u8>),
}

impl SqlValue {
    pub(crate) fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub(crate) fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Int(v) => Some(*v),
            _ => None,
        }
    }

    pub(crate) fn into_blob(self) -> Option<Vec<u8>> {
        match self {
            Self::Blob(b) => Some(b),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct TableSchema {
    pub(crate) root_page: u32,
    pub(crate) columns: Vec<String>,
    pub(crate) rowid_alias_col: Option<usize>,
    pub(crate) without_rowid: bool,
}

pub(crate) struct WalOverlayDb {
    db_file: File,
    wal_file: Option<File>,
    page_size: u32,
    usable_size: u32,
    db_size_pages: u32,
    pub(crate) user_version: i32,
    wal_frames: HashMap<u32, u64>,
    page_cache: HashMap<u32, Vec<u8>>,
    tables: HashMap<String, TableSchema>,
    pub(crate) bytes_read: u64,
}

#[derive(Clone, Copy)]
struct DbHeader {
    page_size: u32,
    usable_size: u32,
    db_size_pages: u32,
    user_version: i32,
}

fn check_cancelled(cancel: Option<&AtomicBool>) -> Result<(), String> {
    if cancel.is_some_and(|c| c.load(AtomicOrdering::Relaxed)) {
        Err("cancelled".to_owned())
    } else {
        Ok(())
    }
}

fn read_u16_be(buf: &[u8], off: usize) -> Result<u16, String> {
    let slice = buf
        .get(off..off + 2)
        .ok_or_else(|| "truncated u16".to_owned())?;
    Ok(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(buf: &[u8], off: usize) -> Result<u32, String> {
    let slice = buf
        .get(off..off + 4)
        .ok_or_else(|| "truncated u32".to_owned())?;
    Ok(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_i32_be(buf: &[u8], off: usize) -> Result<i32, String> {
    let slice = buf
        .get(off..off + 4)
        .ok_or_else(|| "truncated i32".to_owned())?;
    Ok(i32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_exact_at(file: &mut File, offset: u64, buf: &mut [u8]) -> io::Result<()> {
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(buf)
}

fn parse_db_header(hdr: &[u8]) -> Result<DbHeader, String> {
    if hdr.len() < 100 || &hdr[0..16] != SQLITE_MAGIC {
        return Err("file is not a SQLite database".to_owned());
    }
    let raw_page_size = read_u16_be(hdr, 16)?;
    let page_size = if raw_page_size == 1 {
        65536u32
    } else {
        u32::from(raw_page_size)
    };
    if !page_size.is_power_of_two() || !(512..=65536).contains(&page_size) {
        return Err(format!("invalid SQLite page size: {page_size}"));
    }
    let reserved = u32::from(hdr[20]);
    if reserved >= page_size || page_size - reserved < 480 {
        return Err("invalid SQLite reserved space".to_owned());
    }
    let usable_size = page_size - reserved;
    let db_size_pages = read_u32_be(hdr, 28)?;
    let user_version = read_i32_be(hdr, 60)?;
    let text_encoding = read_u32_be(hdr, 56)?;
    if text_encoding != 0 && text_encoding != 1 {
        return Err(format!("unsupported SQLite text encoding: {text_encoding}"));
    }
    Ok(DbHeader {
        page_size,
        usable_size,
        db_size_pages,
        user_version,
    })
}

fn wal_checksum(data: &[u8], mut s0: u32, mut s1: u32, big_endian: bool) -> (u32, u32) {
    for chunk in data.chunks_exact(8) {
        let (x0, x1) = if big_endian {
            (
                u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]),
                u32::from_be_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]),
            )
        } else {
            (
                u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]),
                u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]),
            )
        };
        s0 = s0.wrapping_add(x0).wrapping_add(s1);
        s1 = s1.wrapping_add(x1).wrapping_add(s0);
    }
    (s0, s1)
}

fn index_wal_frames(
    wal: &mut File,
    wal_len: u64,
    expected_page_size: u32,
    bytes_read: &mut u64,
    cancel: Option<&AtomicBool>,
) -> Result<(HashMap<u32, u64>, Option<u32>), String> {
    if wal_len < WAL_HEADER_SIZE as u64 {
        return Ok((HashMap::new(), None));
    }
    let mut hdr = [0u8; WAL_HEADER_SIZE];
    read_exact_at(wal, 0, &mut hdr).map_err(|e| format!("failed to read WAL header: {e}"))?;
    *bytes_read += WAL_HEADER_SIZE as u64;

    let magic = read_u32_be(&hdr, 0)?;
    let big_endian = match magic {
        WAL_MAGIC_LE_CHECKSUM => false,
        WAL_MAGIC_BE_CHECKSUM => true,
        _ => return Err("corrupt WAL magic".to_owned()),
    };
    let version = read_u32_be(&hdr, 4)?;
    if version != WAL_FORMAT_VERSION {
        return Err(format!("unsupported WAL format version: {version}"));
    }
    let wal_page_size = read_u32_be(&hdr, 8)?;
    if wal_page_size != expected_page_size {
        return Err("WAL page size does not match database page size".to_owned());
    }
    let salt1 = &hdr[16..20];
    let salt2 = &hdr[20..24];
    let expected_s0 = read_u32_be(&hdr, 24)?;
    let expected_s1 = read_u32_be(&hdr, 28)?;
    let (mut s0, mut s1) = wal_checksum(&hdr[0..24], 0, 0, big_endian);
    if (s0, s1) != (expected_s0, expected_s1) {
        return Err("WAL header checksum mismatch".to_owned());
    }

    let frame_stride = WAL_FRAME_HEADER_SIZE as u64 + u64::from(expected_page_size);
    let mut offset = WAL_HEADER_SIZE as u64;
    let mut fhdr = [0u8; WAL_FRAME_HEADER_SIZE];
    let mut page_buf = vec![0u8; expected_page_size as usize];
    let mut pending: Vec<(u32, u64)> = Vec::new();
    let mut committed: HashMap<u32, u64> = HashMap::new();
    let mut committed_db_size: Option<u32> = None;

    while offset.saturating_add(frame_stride) <= wal_len {
        check_cancelled(cancel)?;
        if read_exact_at(wal, offset, &mut fhdr).is_err() {
            break;
        }
        *bytes_read += WAL_FRAME_HEADER_SIZE as u64;
        if &fhdr[8..12] != salt1 || &fhdr[12..16] != salt2 {
            break;
        }
        let page_no = read_u32_be(&fhdr, 0)?;
        let db_size_after = read_u32_be(&fhdr, 4)?;
        let frame_s0 = read_u32_be(&fhdr, 16)?;
        let frame_s1 = read_u32_be(&fhdr, 20)?;
        if page_no == 0 {
            break;
        }
        let data_offset = offset + WAL_FRAME_HEADER_SIZE as u64;
        if read_exact_at(wal, data_offset, &mut page_buf).is_err() {
            break;
        }
        *bytes_read += u64::from(expected_page_size);

        let (ns0, ns1) = wal_checksum(&fhdr[0..8], s0, s1, big_endian);
        let (ns0, ns1) = wal_checksum(&page_buf, ns0, ns1, big_endian);
        if (ns0, ns1) != (frame_s0, frame_s1) {
            break;
        }
        s0 = ns0;
        s1 = ns1;
        pending.push((page_no, data_offset));
        if db_size_after != 0 {
            for (pno, off) in pending.drain(..) {
                committed.insert(pno, off);
            }
            committed_db_size = Some(db_size_after);
        }
        offset += frame_stride;
    }

    Ok((committed, committed_db_size))
}

impl WalOverlayDb {
    pub(crate) fn open(
        db_path: &Path,
        wal_path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<Self, String> {
        let mut db_file = File::open(db_path).map_err(|e| format!("open db: {e}"))?;
        let db_len = db_file
            .metadata()
            .map_err(|e| format!("stat db: {e}"))?
            .len();
        if db_len < 100 {
            return Err("file is too small to be a SQLite database".to_owned());
        }
        let mut hdr_buf = [0u8; 100];
        read_exact_at(&mut db_file, 0, &mut hdr_buf).map_err(|e| format!("read db header: {e}"))?;
        let mut bytes_read = 100u64;
        let hdr = parse_db_header(&hdr_buf)?;

        let (mut wal_file, wal_frames, committed_db_size) = match File::open(wal_path) {
            Ok(mut wf) => {
                let wal_len = wf.metadata().map_err(|e| format!("stat wal: {e}"))?.len();
                let (frames, db_size) =
                    index_wal_frames(&mut wf, wal_len, hdr.page_size, &mut bytes_read, cancel)?;
                (Some(wf), frames, db_size)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => (None, HashMap::new(), None),
            Err(err) => return Err(format!("open wal: {err}")),
        };
        if wal_frames.is_empty() {
            wal_file = None;
        }
        let file_pages = (db_len / u64::from(hdr.page_size)) as u32;
        let db_size_pages = committed_db_size.unwrap_or_else(|| {
            if hdr.db_size_pages > 0 {
                hdr.db_size_pages
            } else {
                file_pages
            }
        });

        let mut db = Self {
            db_file,
            wal_file,
            page_size: hdr.page_size,
            usable_size: hdr.usable_size,
            db_size_pages,
            user_version: hdr.user_version,
            wal_frames,
            page_cache: HashMap::new(),
            tables: HashMap::new(),
            bytes_read,
        };
        // If page 1 is overridden in WAL, refresh user_version from WAL page 1.
        if db.wal_frames.contains_key(&1) {
            let p1 = db.read_page_uncached(1)?;
            if p1.len() >= 100 {
                let parsed = parse_db_header(&p1[..100])?;
                db.user_version = parsed.user_version;
            }
        }
        db.load_schema(cancel)?;
        Ok(db)
    }

    pub(crate) fn table(&self, name: &str) -> Option<&TableSchema> {
        self.tables.get(name)
    }

    pub(crate) fn table_exists(&self, name: &str) -> bool {
        self.tables.contains_key(name)
    }

    fn read_page_uncached(&mut self, page_no: u32) -> Result<Vec<u8>, String> {
        if page_no == 0 {
            return Err("invalid page number 0".to_owned());
        }
        let mut buf = vec![0u8; self.page_size as usize];
        if let Some(&wal_off) = self.wal_frames.get(&page_no) {
            let wf = self
                .wal_file
                .as_mut()
                .ok_or_else(|| "missing WAL handle".to_owned())?;
            read_exact_at(wf, wal_off, &mut buf)
                .map_err(|e| format!("read WAL page {page_no}: {e}"))?;
        } else {
            let file_off = u64::from(page_no - 1) * u64::from(self.page_size);
            read_exact_at(&mut self.db_file, file_off, &mut buf)
                .map_err(|e| format!("read DB page {page_no}: {e}"))?;
        }
        self.bytes_read += u64::from(self.page_size);
        Ok(buf)
    }

    fn read_page(&mut self, page_no: u32) -> Result<Vec<u8>, String> {
        // Keep a tiny bounded cache (<= 2 MiB) for repeated interior B-tree traversals.
        if let Some(p) = self.page_cache.get(&page_no) {
            return Ok(p.clone());
        }
        let page = self.read_page_uncached(page_no)?;
        let max_pages = (2 * 1024 * 1024 / self.page_size as usize).max(16);
        if self.page_cache.len() >= max_pages
            && let Some(evict) = self.page_cache.keys().next().copied()
        {
            self.page_cache.remove(&evict);
        }
        self.page_cache.insert(page_no, page.clone());
        Ok(page)
    }

    fn read_payload(
        &mut self,
        local: &[u8],
        total_len: usize,
        overflow_page: u32,
        max_bytes: Option<usize>,
    ) -> Result<Vec<u8>, String> {
        let want = max_bytes.map_or(total_len, |m| m.min(total_len));
        let mut out = Vec::with_capacity(want.min(total_len));
        let take_local = local.len().min(want);
        out.extend_from_slice(&local[..take_local]);
        if out.len() >= want || overflow_page == 0 {
            return Ok(out);
        }
        let mut cur = overflow_page;
        let mut visited = HashSet::new();
        let chunk_cap = self.usable_size.saturating_sub(4) as usize;
        while cur != 0 && out.len() < want {
            if !visited.insert(cur) || visited.len() > MAX_OVERFLOW_PAGES {
                return Err("corrupt SQLite overflow chain".to_owned());
            }
            if cur > self.db_size_pages {
                return Err("SQLite overflow page out of bounds".to_owned());
            }
            let page = self.read_page_uncached(cur)?;
            let next = read_u32_be(&page, 0)?;
            let remain = want - out.len();
            let take = remain.min(chunk_cap).min(page.len().saturating_sub(4));
            out.extend_from_slice(&page[4..4 + take]);
            cur = next;
        }
        if max_bytes.is_none() && out.len() != total_len {
            return Err("truncated SQLite overflow payload".to_owned());
        }
        Ok(out)
    }

    fn local_payload_size(&self, payload_len: usize, is_table_leaf: bool) -> usize {
        let u = self.usable_size as usize;
        let max_local = if is_table_leaf {
            u - 35
        } else {
            ((u - 12) * 64 / 255) - 23
        };
        if payload_len <= max_local {
            return payload_len;
        }
        let min_local = ((u - 12) * 32 / 255) - 23;
        let k = min_local + ((payload_len - min_local) % (u - 4));
        if k <= max_local { k } else { min_local }
    }

    pub(crate) fn scan_table(
        &mut self,
        table_name: &str,
        cancel: Option<&AtomicBool>,
        mut on_row: impl FnMut(i64, Vec<SqlValue>) -> Result<bool, String>,
    ) -> Result<(), String> {
        let schema = self
            .tables
            .get(table_name)
            .cloned()
            .ok_or_else(|| format!("missing table {table_name}"))?;
        let mut visited = HashSet::new();
        self.walk_btree(
            schema.root_page,
            0,
            schema.without_rowid,
            schema.rowid_alias_col,
            &mut visited,
            cancel,
            &mut on_row,
        )
        .map(|_| ())
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_btree(
        &mut self,
        page_no: u32,
        depth: usize,
        without_rowid: bool,
        rowid_alias_col: Option<usize>,
        visited: &mut HashSet<u32>,
        cancel: Option<&AtomicBool>,
        on_row: &mut impl FnMut(i64, Vec<SqlValue>) -> Result<bool, String>,
    ) -> Result<bool, String> {
        check_cancelled(cancel)?;
        if depth > MAX_BTREE_DEPTH || !visited.insert(page_no) {
            return Err("corrupt SQLite B-tree depth or cycle".to_owned());
        }
        let page = self.read_page(page_no)?;
        let hdr_off = if page_no == 1 { 100 } else { 0 };
        let page_type = *page
            .get(hdr_off)
            .ok_or_else(|| "truncated B-tree page".to_owned())?;
        let num_cells = read_u16_be(&page, hdr_off + 3)? as usize;
        match page_type {
            0x05 => {
                // Interior table B-tree
                let right_child = read_u32_be(&page, hdr_off + 8)?;
                let ptr_start = hdr_off + 12;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let left_child = read_u32_be(&page, cell_off)?;
                    if !self.walk_btree(
                        left_child,
                        depth + 1,
                        false,
                        rowid_alias_col,
                        visited,
                        cancel,
                        on_row,
                    )? {
                        return Ok(false);
                    }
                }
                self.walk_btree(
                    right_child,
                    depth + 1,
                    false,
                    rowid_alias_col,
                    visited,
                    cancel,
                    on_row,
                )
            }
            0x02 => {
                // Interior index B-tree (WITHOUT ROWID table)
                let right_child = read_u32_be(&page, hdr_off + 8)?;
                let ptr_start = hdr_off + 12;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let left_child = read_u32_be(&page, cell_off)?;
                    if !self.walk_btree(
                        left_child,
                        depth + 1,
                        true,
                        None,
                        visited,
                        cancel,
                        on_row,
                    )? {
                        return Ok(false);
                    }
                    let mut cur = cell_off + 4;
                    let (payload_len, n) = read_varint(&page, cur)?;
                    cur += n;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, false);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated index cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let cols = decode_record(&payload, None)?;
                    if !on_row(0, cols)? {
                        return Ok(false);
                    }
                }
                self.walk_btree(right_child, depth + 1, true, None, visited, cancel, on_row)
            }
            0x0d => {
                // Leaf table B-tree
                let ptr_start = hdr_off + 8;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let mut cur = cell_off;
                    let (payload_len, n1) = read_varint(&page, cur)?;
                    cur += n1;
                    let (rowid, n2) = read_varint(&page, cur)?;
                    cur += n2;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, true);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated table cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let rowid_i64 = rowid as i64;
                    let cols =
                        decode_record(&payload, rowid_alias_col.map(|idx| (idx, rowid_i64)))?;
                    if !on_row(rowid_i64, cols)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            0x0a if without_rowid => {
                // Leaf index B-tree (WITHOUT ROWID table)
                let ptr_start = hdr_off + 8;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let mut cur = cell_off;
                    let (payload_len, n) = read_varint(&page, cur)?;
                    cur += n;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, false);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated index leaf cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let cols = decode_record(&payload, None)?;
                    if !on_row(0, cols)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            other => Err(format!("unexpected B-tree page type: 0x{other:02x}")),
        }
    }

    /// Scans a table returning ONLY selected metadata: `(rowid, first_text_col, col_len_of_blob_col)`
    /// without following overflow pages when all needed header fields fit in the local cell.
    pub(crate) fn scan_table_projected_doc_meta(
        &mut self,
        table_name: &str,
        doc_id_col: usize,
        blob_col: usize,
        updated_at_col: Option<usize>,
        digest_col: Option<usize>,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<(String, Option<i64>, Option<String>, usize)>, String> {
        let schema = self
            .tables
            .get(table_name)
            .cloned()
            .ok_or_else(|| format!("missing table {table_name}"))?;
        if schema.without_rowid {
            return Err(format!("unexpected WITHOUT ROWID table {table_name}"));
        }
        let mut out = Vec::new();
        let mut visited = HashSet::new();
        self.walk_doc_meta_btree(
            schema.root_page,
            0,
            doc_id_col,
            blob_col,
            updated_at_col,
            digest_col,
            &mut visited,
            cancel,
            &mut out,
        )?;
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_doc_meta_btree(
        &mut self,
        page_no: u32,
        depth: usize,
        doc_id_col: usize,
        blob_col: usize,
        updated_at_col: Option<usize>,
        digest_col: Option<usize>,
        visited: &mut HashSet<u32>,
        cancel: Option<&AtomicBool>,
        out: &mut Vec<(String, Option<i64>, Option<String>, usize)>,
    ) -> Result<(), String> {
        check_cancelled(cancel)?;
        if depth > MAX_BTREE_DEPTH || !visited.insert(page_no) {
            return Err("corrupt SQLite B-tree depth or cycle".to_owned());
        }
        let page = self.read_page(page_no)?;
        let hdr_off = if page_no == 1 { 100 } else { 0 };
        let page_type = *page
            .get(hdr_off)
            .ok_or_else(|| "truncated B-tree page".to_owned())?;
        let num_cells = read_u16_be(&page, hdr_off + 3)? as usize;
        match page_type {
            0x05 => {
                let right_child = read_u32_be(&page, hdr_off + 8)?;
                let ptr_start = hdr_off + 12;
                for i in 0..num_cells {
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let left_child = read_u32_be(&page, cell_off)?;
                    self.walk_doc_meta_btree(
                        left_child,
                        depth + 1,
                        doc_id_col,
                        blob_col,
                        updated_at_col,
                        digest_col,
                        visited,
                        cancel,
                        out,
                    )?;
                }
                self.walk_doc_meta_btree(
                    right_child,
                    depth + 1,
                    doc_id_col,
                    blob_col,
                    updated_at_col,
                    digest_col,
                    visited,
                    cancel,
                    out,
                )
            }
            0x0d => {
                let ptr_start = hdr_off + 8;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let mut cur = cell_off;
                    let (payload_len, n1) = read_varint(&page, cur)?;
                    cur += n1;
                    let (_rowid, n2) = read_varint(&page, cur)?;
                    cur += n2;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, true);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated table cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let (doc_id, blob_len, updated_at, digest) = decode_doc_meta_fields(
                        &payload,
                        doc_id_col,
                        blob_col,
                        updated_at_col,
                        digest_col,
                    )?;
                    if let Some(id) = doc_id
                        && id.starts_with("session-")
                    {
                        out.push((id, updated_at, digest, blob_len));
                    }
                }
                Ok(())
            }
            other => Err(format!("unexpected B-tree page type: 0x{other:02x}")),
        }
    }

    /// Exact point lookup on a `WITHOUT ROWID` table whose PK is `(space_id: i64, key: blob)`
    /// (used for `roost_kv`).
    pub(crate) fn roost_space_lookup(
        &mut self,
        name: &str,
        cancel: Option<&AtomicBool>,
    ) -> Result<Option<(i64, bool)>, String> {
        let mut found = None;
        self.scan_table("roost_spaces", cancel, |_rowid, cols| {
            if cols.get(1).and_then(SqlValue::as_text) == Some(name) {
                let id = cols.first().and_then(SqlValue::as_i64).unwrap_or(0);
                let packed = cols.get(2).and_then(SqlValue::as_i64).unwrap_or(0) != 0;
                found = Some((id, packed));
                return Ok(false);
            }
            Ok(true)
        })?;
        Ok(found)
    }

    pub(crate) fn roost_space_names(
        &mut self,
        prefix: &str,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<String>, String> {
        let mut names = Vec::new();
        self.scan_table("roost_spaces", cancel, |_rowid, cols| {
            if let Some(name) = cols.get(1).and_then(SqlValue::as_text)
                && name.starts_with(prefix)
            {
                names.push(name.to_owned());
            }
            Ok(true)
        })?;
        names.sort();
        Ok(names)
    }

    pub(crate) fn roost_all_space_names(
        &mut self,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<String>, String> {
        let mut names = Vec::new();
        self.scan_table("roost_spaces", cancel, |_rowid, cols| {
            if let Some(name) = cols.get(1).and_then(SqlValue::as_text) {
                names.push(name.to_owned());
            }
            Ok(true)
        })?;
        Ok(names)
    }

    pub(crate) fn roost_log_find_block(
        &mut self,
        space_id: i64,
        key: &[u8],
        cancel: Option<&AtomicBool>,
    ) -> Result<Option<(Vec<u8>, Vec<u8>)>, String> {
        let mut best: Option<(Vec<u8>, Vec<u8>)> = None;
        self.scan_table("roost_log_blocks", cancel, |_rowid, cols| {
            let (Some(rs), Some(first), Some(body)) = (
                cols.first().and_then(SqlValue::as_i64),
                cols.get(1).and_then(|v| match v {
                    SqlValue::Blob(b) => Some(b.as_slice()),
                    _ => None,
                }),
                cols.get(2).and_then(|v| match v {
                    SqlValue::Blob(b) => Some(b.as_slice()),
                    _ => None,
                }),
            ) else {
                return Ok(true);
            };
            if rs == space_id
                && first <= key
                && best.as_ref().is_none_or(|(b, _)| first > b.as_slice())
            {
                best = Some((first.to_vec(), body.to_vec()));
            }
            Ok(true)
        })?;
        Ok(best)
    }

    pub(crate) fn roost_log_scan_blocks(
        &mut self,
        space_id: i64,
        floor: &[u8],
        end: Option<&[u8]>,
        reverse: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, String> {
        let mut blocks = Vec::new();
        self.scan_table("roost_log_blocks", cancel, |_rowid, cols| {
            let (Some(rs), Some(first), Some(body)) = (
                cols.first().and_then(SqlValue::as_i64),
                cols.get(1).and_then(|v| match v {
                    SqlValue::Blob(b) => Some(b.as_slice()),
                    _ => None,
                }),
                cols.get(2).and_then(|v| match v {
                    SqlValue::Blob(b) => Some(b.as_slice()),
                    _ => None,
                }),
            ) else {
                return Ok(true);
            };
            if rs != space_id {
                return Ok(true);
            }
            let in_bounds = if reverse {
                end.is_none_or(|e| first < e)
            } else {
                first >= floor && end.is_none_or(|e| first < e)
            };
            if in_bounds {
                blocks.push((first.to_vec(), body.to_vec()));
            }
            Ok(true)
        })?;
        if reverse {
            blocks.sort_by(|a, b| b.0.cmp(&a.0));
        } else {
            blocks.sort_by(|a, b| a.0.cmp(&b.0));
        }
        Ok(blocks)
    }

    pub(crate) fn roost_kv_get(
        &mut self,
        space_id: i64,
        key: &[u8],
        cancel: Option<&AtomicBool>,
    ) -> Result<Option<Vec<u8>>, String> {
        let schema = self
            .tables
            .get("roost_kv")
            .cloned()
            .ok_or_else(|| "missing table roost_kv".to_owned())?;
        let mut visited = HashSet::new();
        let mut found = None;
        self.walk_roost_kv_range(
            schema.root_page,
            0,
            schema.without_rowid,
            space_id,
            key,
            Some(key),
            true,
            &mut visited,
            cancel,
            &mut |k, v| {
                if k == key {
                    found = Some(v);
                    return Ok(false);
                }
                Ok(true)
            },
        )
        .map(|_| found)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn roost_kv_scan(
        &mut self,
        space_id: i64,
        start: &[u8],
        end: Option<&[u8]>,
        limit: usize,
        reverse: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, String> {
        if limit == 0 || end.is_some_and(|e| start >= e) {
            return Ok(Vec::new());
        }
        let schema = self
            .tables
            .get("roost_kv")
            .cloned()
            .ok_or_else(|| "missing table roost_kv".to_owned())?;
        let mut rows = Vec::new();
        let mut visited = HashSet::new();
        self.walk_roost_kv_range(
            schema.root_page,
            0,
            schema.without_rowid,
            space_id,
            start,
            end,
            false,
            &mut visited,
            cancel,
            &mut |k, v| {
                rows.push((k, v));
                if !reverse && rows.len() >= limit {
                    return Ok(false);
                }
                Ok(true)
            },
        )?;
        if reverse {
            rows.reverse();
            rows.truncate(limit);
        }
        Ok(rows)
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_roost_kv_range(
        &mut self,
        page_no: u32,
        depth: usize,
        without_rowid: bool,
        space_id: i64,
        start: &[u8],
        end: Option<&[u8]>,
        exact: bool,
        visited: &mut HashSet<u32>,
        cancel: Option<&AtomicBool>,
        on_match: &mut impl FnMut(Vec<u8>, Vec<u8>) -> Result<bool, String>,
    ) -> Result<bool, String> {
        check_cancelled(cancel)?;
        if depth > MAX_BTREE_DEPTH || !visited.insert(page_no) {
            return Err("corrupt SQLite B-tree depth or cycle".to_owned());
        }
        let page = self.read_page(page_no)?;
        let hdr_off = if page_no == 1 { 100 } else { 0 };
        let page_type = *page
            .get(hdr_off)
            .ok_or_else(|| "truncated B-tree page".to_owned())?;
        let num_cells = read_u16_be(&page, hdr_off + 3)? as usize;

        let cmp_target = |row_space: i64, row_key: &[u8]| -> Ordering {
            row_space.cmp(&space_id).then_with(|| row_key.cmp(start))
        };
        let in_range = |row_space: i64, row_key: &[u8]| -> bool {
            if row_space != space_id {
                return false;
            }
            if exact {
                return row_key == start;
            }
            row_key >= start && end.is_none_or(|e| row_key < e)
        };
        let past_upper = |row_space: i64, row_key: &[u8]| -> bool {
            row_space > space_id
                || (row_space == space_id
                    && if exact {
                        row_key > start
                    } else {
                        end.is_some_and(|e| row_key >= e)
                    })
        };

        match page_type {
            0x02 if without_rowid => {
                let right_child = read_u32_be(&page, hdr_off + 8)?;
                let ptr_start = hdr_off + 12;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let left_child = read_u32_be(&page, cell_off)?;
                    let mut cur = cell_off + 4;
                    let (payload_len, n) = read_varint(&page, cur)?;
                    cur += n;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, false);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated index cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let cols = decode_record(&payload, None)?;
                    let (Some(rs), Some(rk)) = (
                        cols.first().and_then(SqlValue::as_i64),
                        cols.get(1).and_then(|v| match v {
                            SqlValue::Blob(b) => Some(b.as_slice()),
                            _ => None,
                        }),
                    ) else {
                        continue;
                    };
                    let ord = cmp_target(rs, rk);
                    if ord != Ordering::Less {
                        // Left child may contain keys in range.
                        if !self.walk_roost_kv_range(
                            left_child,
                            depth + 1,
                            true,
                            space_id,
                            start,
                            end,
                            exact,
                            visited,
                            cancel,
                            on_match,
                        )? {
                            return Ok(false);
                        }
                    }
                    if in_range(rs, rk) {
                        let val_raw = cols
                            .get(2)
                            .and_then(|v| match v {
                                SqlValue::Blob(b) => Some(b.as_slice()),
                                _ => None,
                            })
                            .ok_or_else(|| "corrupt roost_kv value".to_owned())?;
                        let decoded = roost_decode_value(val_raw)?;
                        if !on_match(rk.to_vec(), decoded)? {
                            return Ok(false);
                        }
                    }
                    if past_upper(rs, rk) {
                        return Ok(true);
                    }
                }
                self.walk_roost_kv_range(
                    right_child,
                    depth + 1,
                    true,
                    space_id,
                    start,
                    end,
                    exact,
                    visited,
                    cancel,
                    on_match,
                )
            }
            0x0a if without_rowid => {
                let ptr_start = hdr_off + 8;
                for i in 0..num_cells {
                    check_cancelled(cancel)?;
                    let cell_off = read_u16_be(&page, ptr_start + i * 2)? as usize;
                    let mut cur = cell_off;
                    let (payload_len, n) = read_varint(&page, cur)?;
                    cur += n;
                    let payload_len = usize::try_from(payload_len)
                        .map_err(|_| "payload length overflow".to_owned())?;
                    let local_len = self.local_payload_size(payload_len, false);
                    let local = page
                        .get(cur..cur + local_len)
                        .ok_or_else(|| "truncated index leaf cell".to_owned())?;
                    let overflow = if local_len < payload_len {
                        read_u32_be(&page, cur + local_len)?
                    } else {
                        0
                    };
                    let payload = self.read_payload(local, payload_len, overflow, None)?;
                    let cols = decode_record(&payload, None)?;
                    let (Some(rs), Some(rk)) = (
                        cols.first().and_then(SqlValue::as_i64),
                        cols.get(1).and_then(|v| match v {
                            SqlValue::Blob(b) => Some(b.as_slice()),
                            _ => None,
                        }),
                    ) else {
                        continue;
                    };
                    if in_range(rs, rk) {
                        let val_raw = cols
                            .get(2)
                            .and_then(|v| match v {
                                SqlValue::Blob(b) => Some(b.as_slice()),
                                _ => None,
                            })
                            .ok_or_else(|| "corrupt roost_kv value".to_owned())?;
                        let decoded = roost_decode_value(val_raw)?;
                        if !on_match(rk.to_vec(), decoded)? {
                            return Ok(false);
                        }
                    }
                    if past_upper(rs, rk) {
                        return Ok(true);
                    }
                }
                Ok(true)
            }
            _ => {
                // Fallback full scan if roost_kv ever used a rowid table schema.
                let mut rows = Vec::new();
                let mut inner_visited = HashSet::new();
                self.walk_btree(
                    page_no,
                    depth,
                    without_rowid,
                    None,
                    &mut inner_visited,
                    cancel,
                    &mut |_, cols| {
                        let (Some(rs), Some(rk)) = (
                            cols.first().and_then(SqlValue::as_i64),
                            cols.get(1).and_then(|v| match v {
                                SqlValue::Blob(b) => Some(b.as_slice()),
                                _ => None,
                            }),
                        ) else {
                            return Ok(true);
                        };
                        if in_range(rs, rk) {
                            let val_raw = cols
                                .get(2)
                                .and_then(|v| match v {
                                    SqlValue::Blob(b) => Some(b.as_slice()),
                                    _ => None,
                                })
                                .ok_or_else(|| "corrupt roost_kv value".to_owned())?;
                            rows.push((rk.to_vec(), roost_decode_value(val_raw)?));
                        }
                        Ok(true)
                    },
                )?;
                rows.sort_by(|a, b| a.0.cmp(&b.0));
                for (k, v) in rows {
                    if !on_match(k, v)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
        }
    }

    fn load_schema(&mut self, cancel: Option<&AtomicBool>) -> Result<(), String> {
        let mut visited = HashSet::new();
        let mut tables = HashMap::new();
        self.walk_btree(
            1,
            0,
            false,
            None,
            &mut visited,
            cancel,
            &mut |_rowid, cols| {
                if cols.len() < 5 {
                    return Ok(true);
                }
                if cols[0].as_text() != Some("table") {
                    return Ok(true);
                }
                let (Some(name), Some(root_page), Some(sql)) = (
                    cols[1].as_text(),
                    cols[3].as_i64().and_then(|p| u32::try_from(p).ok()),
                    cols[4].as_text(),
                ) else {
                    return Ok(true);
                };
                if root_page == 0 {
                    return Ok(true);
                }
                if let Some((columns, rowid_alias_col, without_rowid)) = parse_create_table(sql) {
                    tables.insert(
                        name.to_owned(),
                        TableSchema {
                            root_page,
                            columns,
                            rowid_alias_col,
                            without_rowid,
                        },
                    );
                }
                Ok(true)
            },
        )?;
        self.tables = tables;
        Ok(())
    }
}

fn read_varint(buf: &[u8], start: usize) -> Result<(u64, usize), String> {
    let mut val = 0u64;
    for i in 0..9 {
        let b = *buf
            .get(start + i)
            .ok_or_else(|| "truncated SQLite varint".to_owned())?;
        if i == 8 {
            val = (val << 8) | u64::from(b);
            return Ok((val, 9));
        }
        val = (val << 7) | u64::from(b & 0x7f);
        if (b & 0x80) == 0 {
            return Ok((val, i + 1));
        }
    }
    Err("invalid SQLite varint".to_owned())
}

fn decode_serial_types(payload: &[u8]) -> Result<(Vec<u64>, usize), String> {
    let (header_size, mut off) = read_varint(payload, 0)?;
    let header_end =
        usize::try_from(header_size).map_err(|_| "record header overflow".to_owned())?;
    if header_end > payload.len() {
        return Err("truncated SQLite record header".to_owned());
    }
    let mut types = Vec::new();
    while off < header_end {
        let (st, n) = read_varint(payload, off)?;
        off += n;
        types.push(st);
    }
    if off != header_end {
        return Err("misaligned SQLite record header".to_owned());
    }
    Ok((types, header_end))
}

fn serial_type_len(st: u64) -> Result<usize, String> {
    match st {
        0 | 8 | 9 => Ok(0),
        1 => Ok(1),
        2 => Ok(2),
        3 => Ok(3),
        4 => Ok(4),
        5 => Ok(6),
        6 | 7 => Ok(8),
        n if n >= 12 => usize::try_from((n - if n % 2 == 0 { 12 } else { 13 }) / 2)
            .map_err(|_| "serial type length overflow".to_owned()),
        _ => Err(format!("unsupported SQLite serial type: {st}")),
    }
}

fn decode_signed_be(bytes: &[u8]) -> i64 {
    let mut v = if bytes.first().is_some_and(|b| b & 0x80 != 0) {
        -1i64
    } else {
        0i64
    };
    for &b in bytes {
        v = (v << 8) | i64::from(b);
    }
    v
}

fn decode_record(
    payload: &[u8],
    rowid_alias: Option<(usize, i64)>,
) -> Result<Vec<SqlValue>, String> {
    let (types, mut off) = decode_serial_types(payload)?;
    let mut cols = Vec::with_capacity(types.len());
    for (idx, st) in types.into_iter().enumerate() {
        let len = serial_type_len(st)?;
        let bytes = payload
            .get(off..off + len)
            .ok_or_else(|| "truncated SQLite record value".to_owned())?;
        off += len;
        let val = match st {
            0 => SqlValue::Null,
            1..=6 => SqlValue::Int(decode_signed_be(bytes)),
            7 => {
                let b: [u8; 8] = bytes
                    .try_into()
                    .map_err(|_| "truncated f64 record value".to_owned())?;
                SqlValue::Float(u64::from_be_bytes(b))
            }
            8 => SqlValue::Int(0),
            9 => SqlValue::Int(1),
            n if n >= 12 && n % 2 == 0 => SqlValue::Blob(bytes.to_vec()),
            n if n >= 13 && n % 2 == 1 => {
                SqlValue::Text(String::from_utf8_lossy(bytes).into_owned())
            }
            _ => return Err(format!("unsupported serial type {st}")),
        };
        if let Some((alias_idx, rowid)) = rowid_alias
            && idx == alias_idx
            && matches!(val, SqlValue::Null)
        {
            cols.push(SqlValue::Int(rowid));
        } else {
            cols.push(val);
        }
    }
    Ok(cols)
}

fn decode_doc_meta_fields(
    payload: &[u8],
    doc_id_col: usize,
    blob_col: usize,
    updated_at_col: Option<usize>,
    digest_col: Option<usize>,
) -> Result<(Option<String>, usize, Option<i64>, Option<String>), String> {
    let (types, mut off) = decode_serial_types(payload)?;
    let mut doc_id = None;
    let mut blob_len = 0usize;
    let mut updated_at = None;
    let mut digest = None;
    for (idx, st) in types.into_iter().enumerate() {
        let len = serial_type_len(st)?;
        let end = off
            .checked_add(len)
            .ok_or_else(|| "offset overflow".to_owned())?;
        if end > payload.len() {
            return Err("truncated SQLite record value".to_owned());
        }
        if idx == doc_id_col && st >= 13 && st % 2 == 1 {
            doc_id = Some(String::from_utf8_lossy(&payload[off..end]).into_owned());
        } else if idx == blob_col {
            blob_len = len;
        } else if Some(idx) == updated_at_col {
            updated_at = match st {
                1..=6 => Some(decode_signed_be(&payload[off..end])),
                8 => Some(0),
                9 => Some(1),
                _ => None,
            };
        } else if Some(idx) == digest_col && st >= 13 && st % 2 == 1 {
            digest = Some(String::from_utf8_lossy(&payload[off..end]).into_owned());
        }
        off = end;
    }
    Ok((doc_id, blob_len, updated_at, digest))
}

fn parse_create_table(sql: &str) -> Option<(Vec<String>, Option<usize>, bool)> {
    let open = sql.find('(')?;
    let mut depth = 0usize;
    let mut close = None;
    let mut in_quote: Option<char> = None;
    for (i, ch) in sql[open..].char_indices() {
        if let Some(q) = in_quote {
            if ch == q {
                in_quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' | '`' => in_quote = Some(ch),
            '[' => in_quote = Some(']'),
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    close = Some(open + i);
                    break;
                }
            }
            _ => {}
        }
    }
    let close = close?;
    let body = &sql[open + 1..close];
    let tail = sql[close + 1..].to_ascii_uppercase();
    let without_rowid = tail.contains("WITHOUT ROWID");

    let mut columns = Vec::new();
    let mut rowid_alias_col = None;
    for part in split_top_level_commas(body) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("PRIMARY KEY")
            || upper.starts_with("UNIQUE")
            || upper.starts_with("CHECK")
            || upper.starts_with("FOREIGN KEY")
            || upper.starts_with("CONSTRAINT")
        {
            continue;
        }
        let (col_name, rest) = parse_ident_prefix(trimmed)?;
        let idx = columns.len();
        columns.push(col_name);
        if !without_rowid {
            let rest_upper = rest.to_ascii_uppercase();
            if rest_upper.contains("INTEGER") && rest_upper.contains("PRIMARY KEY") {
                rowid_alias_col = Some(idx);
            }
        }
    }
    Some((columns, rowid_alias_col, without_rowid))
}

fn split_top_level_commas(s: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    let mut in_quote: Option<char> = None;
    for (i, ch) in s.char_indices() {
        if let Some(q) = in_quote {
            if ch == q {
                in_quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' | '`' => in_quote = Some(ch),
            '[' => in_quote = Some(']'),
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&s[start..]);
    parts
}

fn parse_ident_prefix(s: &str) -> Option<(String, &str)> {
    let mut chars = s.char_indices();
    let (_, first) = chars.next()?;
    let (end_quote, start_idx) = match first {
        '"' => ('"', 1),
        '`' => ('`', 1),
        '[' => (']', 1),
        '\'' => ('\'', 1),
        _ => {
            let end = s
                .find(|c: char| c.is_whitespace() || c == ',' || c == '(')
                .unwrap_or(s.len());
            return Some((s[..end].to_owned(), &s[end..]));
        }
    };
    let rest = &s[start_idx..];
    let close = rest.find(end_quote)?;
    Some((rest[..close].to_owned(), &rest[close + 1..]))
}

/// Decodes a `loro-roost` packed SQLite value (`tag 0 = raw`, `tag 1 = u32 BE len + LZ4 block`).
pub(crate) fn roost_decode_value(encoded: &[u8]) -> Result<Vec<u8>, String> {
    match encoded.first() {
        Some(0) => Ok(encoded[1..].to_vec()),
        Some(1) if encoded.len() >= 5 => {
            let raw_len = read_u32_be(encoded, 1)? as usize;
            if !(256..=ROOST_COMPRESS_LIMIT).contains(&raw_len) {
                return Err("invalid packed SQLite record length".to_owned());
            }
            lz4_decompress_block(&encoded[5..], raw_len)
        }
        _ => Err("invalid packed SQLite record".to_owned()),
    }
}

/// Safe pure-Rust LZ4 raw block decompressor (matching `lz4_flex::block::decompress_into`).
fn lz4_decompress_block(src: &[u8], expected_len: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(expected_len);
    let mut i = 0usize;
    while i < src.len() {
        let token = src[i];
        i += 1;
        let mut lit_len = (token >> 4) as usize;
        if lit_len == 15 {
            loop {
                let b = *src
                    .get(i)
                    .ok_or_else(|| "truncated lz4 literal len".to_owned())?;
                i += 1;
                lit_len = lit_len
                    .checked_add(b as usize)
                    .ok_or_else(|| "lz4 literal overflow".to_owned())?;
                if b != 255 {
                    break;
                }
            }
        }
        let lit_end = i
            .checked_add(lit_len)
            .ok_or_else(|| "lz4 literal bounds overflow".to_owned())?;
        let lit = src
            .get(i..lit_end)
            .ok_or_else(|| "truncated lz4 literal data".to_owned())?;
        if out.len().saturating_add(lit.len()) > expected_len {
            return Err("lz4 output exceeds expected length".to_owned());
        }
        out.extend_from_slice(lit);
        i = lit_end;
        if i >= src.len() {
            break;
        }
        let off_lo = *src
            .get(i)
            .ok_or_else(|| "truncated lz4 offset".to_owned())? as usize;
        let off_hi = *src
            .get(i + 1)
            .ok_or_else(|| "truncated lz4 offset".to_owned())? as usize;
        i += 2;
        let offset = off_lo | (off_hi << 8);
        if offset == 0 || offset > out.len() {
            return Err("invalid lz4 match offset".to_owned());
        }
        let mut match_len = ((token & 0x0f) as usize) + 4;
        if (token & 0x0f) == 15 {
            loop {
                let b = *src
                    .get(i)
                    .ok_or_else(|| "truncated lz4 match len".to_owned())?;
                i += 1;
                match_len = match_len
                    .checked_add(b as usize)
                    .ok_or_else(|| "lz4 match overflow".to_owned())?;
                if b != 255 {
                    break;
                }
            }
        }
        if out.len().saturating_add(match_len) > expected_len {
            return Err("lz4 match exceeds expected length".to_owned());
        }
        for _ in 0..match_len {
            let b = out[out.len() - offset];
            out.push(b);
        }
    }
    if out.len() != expected_len {
        return Err("lz4 output length mismatch".to_owned());
    }
    Ok(out)
}

pub(crate) struct RoostPage {
    raw: Vec<u8>,
    pub(crate) count: usize,
    prefix_end: usize,
    keys: usize,
    values: usize,
}

impl RoostPage {
    pub(crate) fn parse(raw: Vec<u8>) -> Result<Self, String> {
        if raw.len() < 6 {
            return Err("corrupt roost log block".to_owned());
        }
        let count = read_u16_be(&raw, 0)? as usize;
        if count == 0 || count > ROOST_PAGE_ROWS || (count > 1 && raw.len() > ROOST_PAGE_BYTES) {
            return Err("corrupt roost log block count".to_owned());
        }
        let prefix_len = read_u32_be(&raw, 2)? as usize;
        let prefix_end = 6usize
            .checked_add(prefix_len)
            .ok_or_else(|| "corrupt roost prefix".to_owned())?;
        let keys = prefix_end
            .checked_add(8 * (count + 1))
            .ok_or_else(|| "corrupt roost offsets".to_owned())?;
        if keys > raw.len() {
            return Err("corrupt roost directory".to_owned());
        }
        let values = keys
            .checked_add(read_u32_be(&raw, prefix_end + count * 4)? as usize)
            .ok_or_else(|| "corrupt roost keys".to_owned())?;
        let total = values
            .checked_add(read_u32_be(&raw, prefix_end + (count * 2 + 1) * 4)? as usize)
            .ok_or_else(|| "corrupt roost values".to_owned())?;
        if total != raw.len() {
            return Err("corrupt roost block length".to_owned());
        }
        for base in [prefix_end, prefix_end + (count + 1) * 4] {
            if read_u32_be(&raw, base)? != 0 {
                return Err("corrupt roost offset base".to_owned());
            }
            for i in 0..count {
                if read_u32_be(&raw, base + i * 4)? > read_u32_be(&raw, base + (i + 1) * 4)? {
                    return Err("corrupt roost offset order".to_owned());
                }
            }
        }
        Ok(Self {
            raw,
            count,
            prefix_end,
            keys,
            values,
        })
    }

    fn suffix(&self, i: usize) -> &[u8] {
        let base = self.prefix_end + i * 4;
        let start = u32::from_be_bytes([
            self.raw[base],
            self.raw[base + 1],
            self.raw[base + 2],
            self.raw[base + 3],
        ]) as usize;
        let end = u32::from_be_bytes([
            self.raw[base + 4],
            self.raw[base + 5],
            self.raw[base + 6],
            self.raw[base + 7],
        ]) as usize;
        &self.raw[self.keys + start..self.keys + end]
    }

    fn cmp_key(&self, i: usize, key: &[u8]) -> Ordering {
        let prefix = &self.raw[6..self.prefix_end];
        prefix
            .cmp(&key[..key.len().min(prefix.len())])
            .then_with(|| self.suffix(i).cmp(&key[prefix.len()..]))
    }

    pub(crate) fn lower_bound(&self, key: &[u8]) -> usize {
        let (mut lo, mut hi) = (0, self.count);
        while lo < hi {
            let mid = (lo + hi) / 2;
            if self.cmp_key(mid, key).is_lt() {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    pub(crate) fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        let i = self.lower_bound(key);
        (i < self.count && self.cmp_key(i, key).is_eq()).then(|| self.value(i).to_vec())
    }

    pub(crate) fn key(&self, i: usize) -> Vec<u8> {
        let mut out = self.raw[6..self.prefix_end].to_vec();
        out.extend_from_slice(self.suffix(i));
        out
    }

    pub(crate) fn value(&self, i: usize) -> &[u8] {
        let base = self.prefix_end + (self.count + 1 + i) * 4;
        let start = u32::from_be_bytes([
            self.raw[base],
            self.raw[base + 1],
            self.raw[base + 2],
            self.raw[base + 3],
        ]) as usize;
        let end = u32::from_be_bytes([
            self.raw[base + 4],
            self.raw[base + 5],
            self.raw[base + 6],
            self.raw[base + 7],
        ]) as usize;
        &self.raw[self.values + start..self.values + end]
    }
}

pub(crate) const fn roost_page_cache_limit() -> usize {
    ROOST_PAGE_CACHE_LIMIT
}
