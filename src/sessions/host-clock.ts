/**
 * The monotonic clock the processes of one host share, and whether two readings of it can be compared.
 *
 * @remarks
 * `process.hrtime` reads `QueryPerformanceCounter` on Windows, `CLOCK_MONOTONIC` on Linux and
 * `mach_continuous_time` on macOS (libuv 1.50.0 to 1.52.1, Node 24.0 to 26.15): each counts from the
 * boot, for every process alike, and no change of the wall clock moves it. Time asleep counts on
 * Windows and macOS, not on Linux.
 *
 * A reading is worthless after a reboot. Linux names the boot (`boot_id`). Windows and macOS offer no
 * such name without starting a program, and the wall clock minus the uptime moves with the very
 * clock changes this clock is there to see through. There only a value below the earlier one proves
 * a reboot; the difference across an unnoticed one is shorter than the time that passed.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';

/** One reading of the host's monotonic clock. */
export interface HostClockReading {
  /** Whole milliseconds since the boot. */
  monotonicMs: number;
  /** The boot it belongs to; absent where the system does not name it. */
  bootId?: string;
}

/** The identifier of the running boot, or undefined where the system does not name it (Windows, macOS). */
export function readBootId(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
  } catch {
    // Without /proc the boot has no name, as on the other systems.
    return undefined;
  }
}

/** Reads the clock now. */
export function readHostClock(): HostClockReading {
  const bootId = readBootId();
  return { monotonicMs: Number(process.hrtime.bigint() / 1_000_000n), ...(bootId ? { bootId } : {}) };
}

/**
 * The time between two readings.
 * @param earlier - A stored reading, maybe of another process or boot, or damaged.
 * @param later - A reading of this process.
 * @returns Milliseconds, or undefined when the readings are known not to share a boot.
 */
export function hostClockElapsedMs(earlier: HostClockReading, later: HostClockReading): number | undefined {
  // A subtraction would coerce a damaged value such as null or a numeric string.
  if (earlier.bootId !== later.bootId || !Number.isFinite(earlier.monotonicMs)) return undefined;
  const elapsed = later.monotonicMs - earlier.monotonicMs;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
}
