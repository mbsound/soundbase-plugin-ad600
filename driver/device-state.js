// What the AD600 says about itself during a scan session, beyond the scan.
//
// The engine's opening exchange already reads and subscribes to a long list of
// device properties, and prints every answer and every later change as
//
//   DMP GET_REPLY   addr=0x01070470  val[1]=01
//   DMP EVENT       addr=0x01301019  val[1]=00
//
// so nothing extra goes on the wire for any of this: engine-process.js turns
// those lines into `(addr, bytes)` and this module keeps the ones worth having.
// The addresses and value shapes are the device's own published description of
// itself (its DMP property map); the antenna bias switch is the only one of
// them that has also been written to and read back on hardware.
//
// The engine's decoder sometimes reads a scan packet as a property, with a
// random address. A value is therefore only believed when it has exactly the
// shape its property is declared with.
//
// Pure: no I/O, no clock.

/** The six antenna ports. Curve `n` of the scan is port `ANTENNAS[n - 1]`. */
export const ANTENNAS = ['A', 'B', 'C', 'D', 'E', 'F'];
export const ALL_CURVES = [1, 2, 3, 4, 5, 6];

/**
 * RF_SCAN:CURVE_SELECT, the antennas a scan covers: bit `n` is curve `n`.
 * All six is 0x7e.
 */
export const curveMask = (curves) =>
  curves.reduce((mask, curve) => mask | (1 << curve), 0);
export const ALL_CURVES_MASK = curveMask(ALL_CURVES);

/**
 * The curves a request names, as a sorted list with no repeats. Naming none
 * (or nothing the device has) means all of them: a scan of no antenna is not
 * something to arm.
 */
export function normalizeCurves(curves) {
  if (!Array.isArray(curves)) return [...ALL_CURVES];
  const wanted = ALL_CURVES.filter((curve) => curves.includes(curve));
  return wanted.length ? wanted : [...ALL_CURVES];
}

export const ADDRESS = {
  // per antenna port: + 0..5
  antennaBias: 0x01070470, // RF_ANTENNA:DC_POWER_ENABLE, read/write
  antennaBiasFault: 0x01070480, // RF_ANTENNA:DC_FAULT_DETECTED
  antennaMode: 0x010704d0, // RF_ANTENNA:MODE
  antennaRange: 0x01070440, // RF_ANTENNA:RANGE, "470000-1000000" in kHz
  // per curve: + 0..6
  curveName: 0x01070240, // RF_SCAN_DATA:CURVE_NAME
  // one per device
  name: 0x01000012, // GENERIC:NAME
  serial: 0x01000002, // GENERIC:SERIAL_NUM
  firmware: 0x01000004, // GENERIC:PRODUCT_FIRMWARE_VERSION
  temperatureC: 0x01000024, // GENERIC:TEMPERATURE
  serviceFans: 0x01000026, // GENERIC:SERVICE_FANS
  overTemperature: 0x01000028, // GENERIC:OVER_TEMPERATURE
  rfOverload: 0x01301019, // GENERIC_WARNING:RF_OVERLOAD_FAULT
};

/** RF_ANTENNA:MODE */
export const ANTENNA_MODE = {
  disabled: 0,
  visualization: 1,
  coordination: 2,
};

const flag = (bytes, length) =>
  length === 1 && (bytes[0] === 0 || bytes[0] === 1) ? bytes[0] === 1 : null;

// A string property arrives whole only when it is short: the engine prints
// the first 16 bytes of a value. Longer ones are kept as far as they go.
const text = (bytes) => {
  let out = '';
  for (const byte of bytes) {
    if (byte === 0) break;
    if (byte < 0x20 || byte > 0x7e) return null;
    out += String.fromCharCode(byte);
  }
  return out;
};

export class DeviceState {
  constructor() {
    this.reset();
  }

  /** A new session knows nothing until the device has said it again. */
  reset() {
    /** per port: true, false, or null while not yet reported */
    this.bias = ANTENNAS.map(() => null);
    this.biasFault = ANTENNAS.map(() => null);
    /** per port: an ANTENNA_MODE value, or null */
    this.mode = ANTENNAS.map(() => null);
    this.range = ANTENNAS.map(() => null);
    this.curveNames = new Map();
    this.rfOverload = null;
    this.overTemperature = null;
    this.serviceFans = null;
    this.temperatureC = null;
    this.name = null;
    this.serial = null;
    this.firmware = null;
  }

  /**
   * One reported property value.
   *
   * @param {number} addr the property's address
   * @param {Buffer} bytes the value, or the start of it
   * @param {number} length the value's full length
   * @returns {'bias' | 'condition' | 'detail' | null} what kind of thing
   *   changed, or null when nothing did: `condition` is something a user may
   *   need telling, `detail` is only worth a line in the log
   */
  update(addr, bytes, length) {
    const port = (base) =>
      addr >= base && addr < base + ANTENNAS.length ? addr - base : -1;
    const set = (list, index, value, kind) => {
      if (value === null || list[index] === value) return null;
      list[index] = value;
      return kind;
    };
    const put = (key, value, kind) => {
      if (value === null || this[key] === value) return null;
      this[key] = value;
      return kind;
    };

    let i = port(ADDRESS.antennaBias);
    if (i >= 0) return set(this.bias, i, flag(bytes, length), 'bias');
    i = port(ADDRESS.antennaBiasFault);
    if (i >= 0) return set(this.biasFault, i, flag(bytes, length), 'condition');
    i = port(ADDRESS.antennaMode);
    if (i >= 0) {
      const mode = length === 1 && bytes[0] <= 2 ? bytes[0] : null;
      return set(this.mode, i, mode, 'condition');
    }
    i = port(ADDRESS.antennaRange);
    if (i >= 0) {
      const range = text(bytes);
      return set(
        this.range,
        i,
        // whole only: the engine prints 16 bytes of a value, and a list of
        // ranges cut short there would be read as narrower than it is
        range && length === bytes.length && /^[ 0-9,-]+$/.test(range)
          ? range
          : null,
        'condition'
      );
    }
    if (addr >= ADDRESS.curveName && addr <= ADDRESS.curveName + 6) {
      const name = text(bytes);
      const index = addr - ADDRESS.curveName;
      if (!name || this.curveNames.get(index) === name) return null;
      this.curveNames.set(index, name);
      return 'detail';
    }

    switch (addr) {
      case ADDRESS.rfOverload:
        return put('rfOverload', flag(bytes, length), 'condition');
      case ADDRESS.overTemperature:
        return put('overTemperature', flag(bytes, length), 'condition');
      case ADDRESS.serviceFans:
        return put('serviceFans', flag(bytes, length), 'condition');
      case ADDRESS.temperatureC:
        // one signed byte; a reading outside this is not a temperature
        if (length !== 1) return null;
        return put(
          'temperatureC',
          bytes.readInt8(0) >= -40 && bytes.readInt8(0) <= 125
            ? bytes.readInt8(0)
            : null,
          'detail'
        );
      case ADDRESS.name:
        return put('name', text(bytes) || null, 'detail');
      case ADDRESS.serial:
        return put('serial', text(bytes) || null, 'detail');
      case ADDRESS.firmware:
        // four 16-bit fields: major.minor.patch.build
        if (length !== 8 || bytes.length < 8) return null;
        return put(
          'firmware',
          [0, 2, 4, 6].map((at) => bytes.readUInt16BE(at)).join('.'),
          'detail'
        );
      default:
        return null;
    }
  }

  /**
   * Does the range an antenna port is set for on the device take in a scan
   * of `startKhz` to `stopKhz`? Null when the device has not said, or said
   * something this cannot read.
   *
   * RF_ANTENNA:RANGE is a list of ranges in kHz, "470000-636000,941000-960000".
   */
  antennaCovers(index, startKhz, stopKhz) {
    const range = this.range[index];
    if (!range) return null;
    const spans = range
      .split(',')
      .map((part) => /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part))
      .map((m) => (m ? [Number(m[1]), Number(m[2])] : null));
    if (!spans.length || spans.includes(null)) return null;
    return spans.some(([lo, hi]) => lo <= startKhz && stopKhz <= hi);
  }

  /** One line for the log: what kind of unit this is and how it is set up. */
  describe() {
    const perPort = (list, show) =>
      ANTENNAS.map((letter, i) =>
        list[i] === null ? null : `${letter} ${show(list[i])}`
      )
        .filter(Boolean)
        .join(', ');
    const modes = ['disabled', 'visualization', 'visualization+coordination'];
    return [
      this.name && `name "${this.name}"`,
      this.firmware && `firmware ${this.firmware}`,
      this.serial && `serial ${this.serial}`,
      this.temperatureC !== null && `${this.temperatureC} °C`,
      perPort(this.bias, (on) => (on ? 'on' : 'off')) &&
        `bias ${perPort(this.bias, (on) => (on ? 'on' : 'off'))}`,
      perPort(this.mode, (mode) => modes[mode]) &&
        `antenna mode ${perPort(this.mode, (mode) => modes[mode])}`,
      perPort(this.range, (range) => `${range} kHz`) &&
        `antenna range ${perPort(this.range, (range) => `${range} kHz`)}`,
      this.curveNames.size &&
        `curves ${[...this.curveNames]
          .sort(([a], [b]) => a - b)
          .map(([index, name]) => `${index} "${name}"`)
          .join(', ')}`,
    ]
      .filter(Boolean)
      .join('; ');
  }
}
