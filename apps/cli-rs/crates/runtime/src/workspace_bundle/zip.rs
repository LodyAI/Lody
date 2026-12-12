use flate2::Crc;
use lody_ports::{PortError, PortErrorKind, PortResult};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

const LFH_SIG: u32 = 0x0403_4b50;
const CD_SIG: u32 = 0x0201_4b50;
const EOCD_SIG: u32 = 0x0605_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const ZIP64_LOCATOR_SIG: u32 = 0x0706_4b50;
const ZIP64_EXTRA_ID: u16 = 0x0001;

const U32_MAX_U64: u64 = 0xffff_ffff;
const U16_MAX_USIZE: usize = 0xffff;
const FLAG_UTF8: u16 = 0x0800;
const FLAG_DATA_DESCRIPTOR: u16 = 0x0008;
// DOS date 1980-01-01 00:00: entries carry no timestamps.
const DOS_DATE: u16 = (1 << 5) | 1;
const MAX_EOCD_COMMENT_SCAN: u64 = 65_535 + 22;

struct WrittenEntry {
    name: Vec<u8>,
    crc: u32,
    size: u64,
    offset: u64,
}

/// Streaming store-only ZIP writer matching TS `ZipStoreWriter` (emits ZIP64 past classic limits).
pub(crate) struct ZipStoreWriter {
    writer: BufWriter<File>,
    offset: u64,
    entries: Vec<WrittenEntry>,
    names: BTreeSet<String>,
}

impl ZipStoreWriter {
    pub(crate) fn new(file: File) -> Self {
        Self {
            writer: BufWriter::new(file),
            offset: 0,
            entries: Vec::new(),
            names: BTreeSet::new(),
        }
    }

    pub(crate) fn add(&mut self, name: &str, bytes: &[u8]) -> PortResult<()> {
        if !self.names.insert(name.to_string()) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Duplicate bundle entry: {name}"),
            ));
        }
        let encoded = name.as_bytes();
        let name_len = u16::try_from(encoded.len()).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "bundle entry name too long")
        })?;
        let crc = crc32(bytes);
        let size = bytes.len() as u64;
        let zip64 = size >= U32_MAX_U64;
        let extra = if zip64 {
            zip64_extra(&[size, size])
        } else {
            Vec::new()
        };
        let extra_len = u16::try_from(extra.len())
            .map_err(|_| PortError::new(PortErrorKind::Internal, "zip64 extra exceeds u16"))?;

        let mut header = [0u8; 30];
        header[0..4].copy_from_slice(&LFH_SIG.to_le_bytes());
        header[4..6].copy_from_slice(&(if zip64 { 45u16 } else { 20u16 }).to_le_bytes());
        header[6..8].copy_from_slice(&FLAG_UTF8.to_le_bytes());
        header[8..10].copy_from_slice(&0u16.to_le_bytes());
        header[10..12].copy_from_slice(&0u16.to_le_bytes());
        header[12..14].copy_from_slice(&DOS_DATE.to_le_bytes());
        header[14..18].copy_from_slice(&crc.to_le_bytes());
        let size32 = if zip64 { 0xffff_ffffu32 } else { size as u32 };
        header[18..22].copy_from_slice(&size32.to_le_bytes());
        header[22..26].copy_from_slice(&size32.to_le_bytes());
        header[26..28].copy_from_slice(&name_len.to_le_bytes());
        header[28..30].copy_from_slice(&extra_len.to_le_bytes());

        let entry_offset = self.offset;
        self.write_all(&header)?;
        self.write_all(encoded)?;
        self.write_all(&extra)?;
        self.write_all(bytes)?;

        self.entries.push(WrittenEntry {
            name: encoded.to_vec(),
            crc,
            size,
            offset: entry_offset,
        });
        Ok(())
    }

    pub(crate) fn finish(mut self) -> PortResult<File> {
        let central_start = self.offset;
        let entries = std::mem::take(&mut self.entries);
        for entry in &entries {
            let need_comp = entry.size >= U32_MAX_U64;
            let need_uncomp = entry.size >= U32_MAX_U64;
            let need_off = entry.offset >= U32_MAX_U64;
            let mut values = Vec::new();
            if need_uncomp {
                values.push(entry.size);
            }
            if need_comp {
                values.push(entry.size);
            }
            if need_off {
                values.push(entry.offset);
            }
            let extra = if values.is_empty() {
                Vec::new()
            } else {
                zip64_extra(&values)
            };
            let name_len = u16::try_from(entry.name.len()).map_err(|_| {
                PortError::new(PortErrorKind::Internal, "entry name length exceeds u16")
            })?;
            let extra_len = u16::try_from(extra.len())
                .map_err(|_| PortError::new(PortErrorKind::Internal, "zip64 extra exceeds u16"))?;

            let mut header = [0u8; 46];
            header[0..4].copy_from_slice(&CD_SIG.to_le_bytes());
            header[4..6].copy_from_slice(&45u16.to_le_bytes());
            header[6..8]
                .copy_from_slice(&(if values.is_empty() { 20u16 } else { 45u16 }).to_le_bytes());
            header[8..10].copy_from_slice(&FLAG_UTF8.to_le_bytes());
            header[10..12].copy_from_slice(&0u16.to_le_bytes());
            header[12..14].copy_from_slice(&0u16.to_le_bytes());
            header[14..16].copy_from_slice(&DOS_DATE.to_le_bytes());
            header[16..20].copy_from_slice(&entry.crc.to_le_bytes());
            header[20..24].copy_from_slice(
                &(if need_comp {
                    0xffff_ffffu32
                } else {
                    entry.size as u32
                })
                .to_le_bytes(),
            );
            header[24..28].copy_from_slice(
                &(if need_uncomp {
                    0xffff_ffffu32
                } else {
                    entry.size as u32
                })
                .to_le_bytes(),
            );
            header[28..30].copy_from_slice(&name_len.to_le_bytes());
            header[30..32].copy_from_slice(&extra_len.to_le_bytes());
            header[42..46].copy_from_slice(
                &(if need_off {
                    0xffff_ffffu32
                } else {
                    entry.offset as u32
                })
                .to_le_bytes(),
            );

            self.write_all(&header)?;
            self.write_all(&entry.name)?;
            self.write_all(&extra)?;
        }

        let central_size = self.offset - central_start;
        let count = entries.len();
        let zip64 =
            count >= U16_MAX_USIZE || central_start >= U32_MAX_U64 || central_size >= U32_MAX_U64;

        if zip64 {
            let record_offset = self.offset;
            let mut record = [0u8; 56];
            record[0..4].copy_from_slice(&ZIP64_EOCD_SIG.to_le_bytes());
            record[4..12].copy_from_slice(&44u64.to_le_bytes());
            record[12..14].copy_from_slice(&45u16.to_le_bytes());
            record[14..16].copy_from_slice(&45u16.to_le_bytes());
            record[24..32].copy_from_slice(&(count as u64).to_le_bytes());
            record[32..40].copy_from_slice(&(count as u64).to_le_bytes());
            record[40..48].copy_from_slice(&central_size.to_le_bytes());
            record[48..56].copy_from_slice(&central_start.to_le_bytes());

            let mut locator = [0u8; 20];
            locator[0..4].copy_from_slice(&ZIP64_LOCATOR_SIG.to_le_bytes());
            locator[8..16].copy_from_slice(&record_offset.to_le_bytes());
            locator[16..20].copy_from_slice(&1u32.to_le_bytes());

            self.write_all(&record)?;
            self.write_all(&locator)?;
        }

        let mut end = [0u8; 22];
        end[0..4].copy_from_slice(&EOCD_SIG.to_le_bytes());
        let count16 = if zip64 { 0xffffu16 } else { count as u16 };
        end[8..10].copy_from_slice(&count16.to_le_bytes());
        end[10..12].copy_from_slice(&count16.to_le_bytes());
        end[12..16].copy_from_slice(
            &(if zip64 {
                0xffff_ffffu32
            } else {
                central_size as u32
            })
            .to_le_bytes(),
        );
        end[16..20].copy_from_slice(
            &(if zip64 {
                0xffff_ffffu32
            } else {
                central_start as u32
            })
            .to_le_bytes(),
        );
        self.write_all(&end)?;

        self.writer
            .flush()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        let file = self
            .writer
            .into_inner()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        file.sync_all()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        Ok(file)
    }

    fn write_all(&mut self, bytes: &[u8]) -> PortResult<()> {
        self.writer
            .write_all(bytes)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        self.offset += bytes.len() as u64;
        Ok(())
    }
}

fn zip64_extra(values: &[u64]) -> Vec<u8> {
    let mut extra = Vec::with_capacity(4 + values.len() * 8);
    extra.extend_from_slice(&ZIP64_EXTRA_ID.to_le_bytes());
    extra.extend_from_slice(&((values.len() * 8) as u16).to_le_bytes());
    for value in values {
        extra.extend_from_slice(&value.to_le_bytes());
    }
    extra
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(bytes);
    crc.sum()
}

#[derive(Debug, Clone)]
struct CentralEntry {
    crc32: u32,
    size: u64,
    local_header_offset: u64,
}

/// Store-only ZIP / ZIP64 reader enforcing safe filenames, no duplicate entries, and CRC-32 checks.
pub(crate) struct ZipStoreReader {
    file: File,
    file_len: u64,
    entries: BTreeMap<String, CentralEntry>,
}

impl ZipStoreReader {
    pub(crate) fn open(path: &Path) -> PortResult<Self> {
        let mut file = File::open(path).map_err(|e| {
            PortError::new(PortErrorKind::NotFound, format!("cannot read bundle: {e}"))
        })?;
        let file_len = file
            .metadata()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?
            .len();
        if file_len < 22 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Cannot read bundle: file is too small to be a ZIP archive",
            ));
        }

        let scan_len = file_len.min(MAX_EOCD_COMMENT_SCAN) as usize;
        let scan_start = file_len - scan_len as u64;
        let mut tail = vec![0u8; scan_len];
        file.seek(SeekFrom::Start(scan_start))
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        file.read_exact(&mut tail)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;

        let eocd_rel = find_eocd(&tail).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "Cannot read bundle: missing ZIP End of Central Directory",
            )
        })?;
        let eocd_offset = scan_start + eocd_rel as u64;
        let eocd = &tail[eocd_rel..eocd_rel + 22];
        let disk_no = read_u16(eocd, 4);
        let cd_disk = read_u16(eocd, 6);
        if disk_no != 0 || cd_disk != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Cannot read bundle: multi-disk ZIP archives are not supported",
            ));
        }
        let eocd_entries_disk = read_u16(eocd, 8);
        let eocd_entries_total = read_u16(eocd, 10);
        if eocd_entries_disk != eocd_entries_total {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Cannot read bundle: inconsistent ZIP central directory count",
            ));
        }
        let mut entry_count = u64::from(eocd_entries_total);
        let mut cd_size = u64::from(read_u32(eocd, 12));
        let mut cd_offset = u64::from(read_u32(eocd, 16));

        let needs_zip64 = entry_count == u64::from(u16::MAX)
            || cd_size == U32_MAX_U64
            || cd_offset == U32_MAX_U64;
        if eocd_offset >= 20 {
            let mut locator = [0u8; 20];
            file.seek(SeekFrom::Start(eocd_offset - 20))
                .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
            file.read_exact(&mut locator)
                .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
            if read_u32(&locator, 0) == ZIP64_LOCATOR_SIG {
                let z64_offset = read_u64(&locator, 8);
                let z64_end = z64_offset.checked_add(56).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "invalid ZIP64 EOCD offset")
                })?;
                if z64_end > eocd_offset {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid ZIP64 EOCD offset",
                    ));
                }
                let mut z64 = [0u8; 56];
                file.seek(SeekFrom::Start(z64_offset))
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                file.read_exact(&mut z64)
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                if read_u32(&z64, 0) != ZIP64_EOCD_SIG {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid ZIP64 EOCD signature",
                    ));
                }
                if entry_count == u64::from(u16::MAX) {
                    entry_count = read_u64(&z64, 32);
                }
                if cd_size == U32_MAX_U64 {
                    cd_size = read_u64(&z64, 40);
                }
                if cd_offset == U32_MAX_U64 {
                    cd_offset = read_u64(&z64, 48);
                }
            } else if needs_zip64 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing ZIP64 EOCD locator",
                ));
            }
        } else if needs_zip64 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "missing ZIP64 EOCD locator",
            ));
        }

        let cd_end = cd_offset.checked_add(cd_size).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "central directory overflow")
        })?;
        if cd_end > file_len || cd_size > 256 * 1024 * 1024 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "central directory out of bounds",
            ));
        }

        let mut cd_buf = vec![0u8; cd_size as usize];
        file.seek(SeekFrom::Start(cd_offset))
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        file.read_exact(&mut cd_buf)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;

        let mut entries = BTreeMap::new();
        let mut pos = 0usize;
        for _ in 0..entry_count {
            if pos + 46 > cd_buf.len() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "truncated ZIP central directory header",
                ));
            }
            let hdr = &cd_buf[pos..pos + 46];
            if read_u32(hdr, 0) != CD_SIG {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid ZIP central directory signature",
                ));
            }
            let flags = read_u16(hdr, 8);
            let compression = read_u16(hdr, 10);
            let crc = read_u32(hdr, 16);
            let comp32 = read_u32(hdr, 20);
            let uncomp32 = read_u32(hdr, 24);
            let name_len = read_u16(hdr, 28) as usize;
            let extra_len = read_u16(hdr, 30) as usize;
            let comment_len = read_u16(hdr, 32) as usize;
            let lfh_off32 = read_u32(hdr, 42);

            let meta_end = pos + 46 + name_len + extra_len + comment_len;
            if meta_end > cd_buf.len() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "truncated ZIP central directory entry",
                ));
            }
            let name_bytes = &cd_buf[pos + 46..pos + 46 + name_len];
            let extra_bytes = &cd_buf[pos + 46 + name_len..pos + 46 + name_len + extra_len];
            pos = meta_end;

            let name = std::str::from_utf8(name_bytes).map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "bundle entry name is not valid UTF-8",
                )
            })?;
            validate_safe_zip_entry_name(name)?;

            if compression != 0 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Compressed bundle entry: {name}"),
                ));
            }
            if flags & FLAG_DATA_DESCRIPTOR != 0 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Unsupported ZIP data descriptor on entry: {name}"),
                ));
            }

            let mut uncomp_size = u64::from(uncomp32);
            let mut comp_size = u64::from(comp32);
            let mut lfh_offset = u64::from(lfh_off32);
            if uncomp32 == u32::MAX || comp32 == u32::MAX || lfh_off32 == u32::MAX {
                let z64_vals = parse_zip64_extra(extra_bytes)?;
                let mut idx = 0usize;
                if uncomp32 == u32::MAX {
                    uncomp_size = *z64_vals.get(idx).ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "missing ZIP64 uncompressed size",
                        )
                    })?;
                    idx += 1;
                }
                if comp32 == u32::MAX {
                    comp_size = *z64_vals.get(idx).ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing ZIP64 compressed size")
                    })?;
                    idx += 1;
                }
                if lfh_off32 == u32::MAX {
                    lfh_offset = *z64_vals.get(idx).ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing ZIP64 header offset")
                    })?;
                }
            }

            if comp_size != uncomp_size {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Stored bundle entry size mismatch: {name}"),
                ));
            }
            if entries.contains_key(name) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Duplicate bundle entry: {name}"),
                ));
            }
            entries.insert(
                name.to_string(),
                CentralEntry {
                    crc32: crc,
                    size: uncomp_size,
                    local_header_offset: lfh_offset,
                },
            );
        }

        if pos != cd_buf.len() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "corrupt ZIP central directory trailing bytes",
            ));
        }

        Ok(Self {
            file,
            file_len,
            entries,
        })
    }

    pub(crate) fn has_entry(&self, name: &str) -> bool {
        self.entries.contains_key(name)
    }

    pub(crate) fn read_entry(&mut self, name: &str, max_bytes: usize) -> PortResult<Vec<u8>> {
        let entry = self
            .entries
            .get(name)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Bundle entry missing: {name}"),
                )
            })?
            .clone();
        if entry.size > max_bytes as u64 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Bundle entry exceeds maximum size: {name}"),
            ));
        }
        let lfh_end = entry.local_header_offset.checked_add(30).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "local header offset overflow")
        })?;
        if lfh_end > self.file_len {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Truncated local file header: {name}"),
            ));
        }

        let mut lfh = [0u8; 30];
        self.file
            .seek(SeekFrom::Start(entry.local_header_offset))
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        self.file
            .read_exact(&mut lfh)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        if read_u32(&lfh, 0) != LFH_SIG {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid local file header signature: {name}"),
            ));
        }
        if read_u16(&lfh, 8) != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Compressed bundle entry: {name}"),
            ));
        }
        let fname_len = u64::from(read_u16(&lfh, 26));
        let extra_len = u64::from(read_u16(&lfh, 28));
        let data_start = lfh_end
            .checked_add(fname_len)
            .and_then(|v| v.checked_add(extra_len))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "local entry data offset overflow",
                )
            })?;
        let data_end = data_start.checked_add(entry.size).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "local entry data size overflow",
            )
        })?;
        if data_end > self.file_len {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Bundle entry truncated: {name}"),
            ));
        }

        let mut buf = vec![0u8; entry.size as usize];
        self.file
            .seek(SeekFrom::Start(data_start))
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        self.file
            .read_exact(&mut buf)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        if crc32(&buf) != entry.crc32 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Bundle entry CRC mismatch: {name}"),
            ));
        }
        Ok(buf)
    }
}

fn validate_safe_zip_entry_name(name: &str) -> PortResult<()> {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.split('/').any(|seg| seg == "." || seg == "..")
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsafe bundle entry path: {name}"),
        ));
    }
    Ok(())
}

fn find_eocd(tail: &[u8]) -> Option<usize> {
    if tail.len() < 22 {
        return None;
    }
    for i in (0..=tail.len() - 22).rev() {
        if read_u32(tail, i) == EOCD_SIG {
            let comment_len = usize::from(read_u16(tail, i + 20));
            if i + 22 + comment_len == tail.len() {
                return Some(i);
            }
        }
    }
    None
}

fn parse_zip64_extra(extra: &[u8]) -> PortResult<Vec<u64>> {
    let mut pos = 0usize;
    while pos + 4 <= extra.len() {
        let id = read_u16(extra, pos);
        let len = usize::from(read_u16(extra, pos + 2));
        let end = pos + 4 + len;
        if end > extra.len() {
            break;
        }
        if id == ZIP64_EXTRA_ID {
            let mut vals = Vec::new();
            let mut off = pos + 4;
            while off + 8 <= end {
                vals.push(read_u64(extra, off));
                off += 8;
            }
            return Ok(vals);
        }
        pos = end;
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "missing ZIP64 extra field",
    ))
}

fn read_u16(buf: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([buf[off], buf[off + 1]])
}

fn read_u32(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_u64(buf: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        buf[off],
        buf[off + 1],
        buf[off + 2],
        buf[off + 3],
        buf[off + 4],
        buf[off + 5],
        buf[off + 6],
        buf[off + 7],
    ])
}
