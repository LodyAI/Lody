use loro::GlobalMemoryBudget;

const MIB: u64 = 1024 * 1024;
const MIN_HEAP_BYTES: u64 = 512 * MIB;
const MAX_HEAP_BYTES: u64 = 2560 * MIB;
const MIN_HIGH_WATERMARK_BYTES: u64 = 200 * MIB;
const MIN_TARGET_WATERMARK_BYTES: u64 = 160 * MIB;
const MIN_OVERRIDE_MIB: u64 = 256;
const MAX_OVERRIDE_MIB: u64 = 3072;

/// Process-wide Loro document memory budget configured for the Rust daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoroMemoryBudgetConfig {
    pub max_heap_bytes: u64,
    pub high_watermark_bytes: u64,
    pub target_watermark_bytes: u64,
}

/// Resolve the daemon's Loro memory budget from effective host/cgroup memory and an optional
/// MiB override (`LODY_LORO_WASM_MAX_HEAP_MB`).
///
/// Matches the Node CLI daemon's scaling: 25% of effective memory clamped to `[512 MiB, 2.5 GiB]`
/// with proportional soft reclamation watermarks (`target < high < max_heap`).
pub fn resolve_daemon_loro_memory_budget(
    override_mib: Option<u64>,
    effective_memory_bytes: u64,
) -> LoroMemoryBudgetConfig {
    let default_max_heap_bytes = if effective_memory_bytes > 0 {
        let quarter_mib = (effective_memory_bytes / 4) / MIB;
        (quarter_mib * MIB).clamp(MIN_HEAP_BYTES, MAX_HEAP_BYTES)
    } else {
        MIN_HEAP_BYTES
    };
    let max_heap_bytes = override_mib
        .filter(|&mib| (MIN_OVERRIDE_MIB..=MAX_OVERRIDE_MIB).contains(&mib))
        .map(|mib| mib * MIB)
        .unwrap_or(default_max_heap_bytes);

    let half_mib = ((max_heap_bytes / 2) / MIB) * MIB;
    let high_watermark_bytes = half_mib
        .max(MIN_HIGH_WATERMARK_BYTES)
        .min((max_heap_bytes * 3) / 4);
    let forty_pct_mib = (((max_heap_bytes * 2) / 5) / MIB) * MIB;
    let target_watermark_bytes = forty_pct_mib
        .max(MIN_TARGET_WATERMARK_BYTES)
        .min(high_watermark_bytes.saturating_sub(MIB).max(1));

    LoroMemoryBudgetConfig {
        max_heap_bytes,
        high_watermark_bytes,
        target_watermark_bytes,
    }
}

/// Apply the resolved daemon Loro memory budget to `loro`'s process-wide budget.
pub fn configure_daemon_loro_memory_budget(
    override_mib: Option<u64>,
    effective_memory_bytes: u64,
) -> LoroMemoryBudgetConfig {
    let config = resolve_daemon_loro_memory_budget(override_mib, effective_memory_bytes);
    loro::set_global_memory_budget(
        GlobalMemoryBudget::new()
            .with_max_heap_bytes(config.max_heap_bytes)
            .with_watermarks(config.high_watermark_bytes, config.target_watermark_bytes),
    );
    config
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * MIB;

    #[test]
    fn budget_scales_within_bounds_and_preserves_watermark_order() {
        for mem in [0, GIB, 2 * GIB, 4 * GIB, 8 * GIB, 16 * GIB, 64 * GIB] {
            let cfg = resolve_daemon_loro_memory_budget(None, mem);
            assert!(cfg.max_heap_bytes >= MIN_HEAP_BYTES);
            assert!(cfg.max_heap_bytes <= MAX_HEAP_BYTES);
            assert!(cfg.target_watermark_bytes < cfg.high_watermark_bytes);
            assert!(cfg.high_watermark_bytes < cfg.max_heap_bytes);
        }

        assert_eq!(
            resolve_daemon_loro_memory_budget(None, 2 * GIB).max_heap_bytes,
            512 * MIB
        );
        assert_eq!(
            resolve_daemon_loro_memory_budget(None, 16 * GIB),
            LoroMemoryBudgetConfig {
                max_heap_bytes: 2560 * MIB,
                high_watermark_bytes: 1280 * MIB,
                target_watermark_bytes: 1024 * MIB,
            }
        );
    }

    #[test]
    fn override_bounds_are_enforced_and_out_of_range_falls_back() {
        let low = resolve_daemon_loro_memory_budget(Some(256), 16 * GIB);
        assert_eq!(low.max_heap_bytes, 256 * MIB);
        assert!(low.target_watermark_bytes < low.high_watermark_bytes);
        assert!(low.high_watermark_bytes < low.max_heap_bytes);

        let high = resolve_daemon_loro_memory_budget(Some(3072), 2 * GIB);
        assert_eq!(high.max_heap_bytes, 3072 * MIB);

        // Out-of-range overrides fall back to the host-scaled budget.
        assert_eq!(
            resolve_daemon_loro_memory_budget(Some(100), 16 * GIB).max_heap_bytes,
            2560 * MIB
        );
        assert_eq!(
            resolve_daemon_loro_memory_budget(Some(99_999), 16 * GIB).max_heap_bytes,
            2560 * MIB
        );
    }
}
