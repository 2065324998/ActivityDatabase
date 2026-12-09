import { haversineMeters } from './gpx.js';

// FIT file header validation + full record parsing
//
// FIT structure (little-endian unless definition arch=1 big):
// Header: byte0 headerSize (12 or 14), byte1 protocol, 2-3 profile version,
// 4-7 dataSize, 8-11 ".FIT", 12-13 CRC if headerSize 14.
// Data section: record headers:
//   normal: bit7=0, bit6=1 definition else data, bit5 dev flag, low4 localNum
//   compressed timestamp: bit7=1, bits5-6 localNum (0-3), bits0-4 timeOffset 0-31
// Definition: reserved(1), arch(1), globalNum(2), numFields(1), then
//   fieldDefs: fieldNum(1), size(1), baseType(1) * numFields
//   if devFlag: devNumFields(1) + devFieldDefs: num(1), size(1), index(1)
// Data: bytes per definition total size.
//
// We decode only global msg 20 (record) fields:
// 253 timestamp uint32 FIT epoch, 0 lat sint32 semicircles, 1 lon sint32,
// 2 altitude uint16 scale5 offset500, 3 hr uint8, 4 cadence uint8, 6 speed uint16 /1000, 7 power uint16
// Unknown fields/messages skipped, never synthesized.
// Sentinel invalid values map to null.
//
// Best-effort CRC: trailing file CRC not required for validity; we only enforce
// header signature and dataSize truncated check.

export const FIT_EPOCH_OFFSET = 631065600; // seconds from FIT epoch 1989-12-31 to Unix 1970-01-01
const SEMICIRCLE_TO_DEG = 180 / 2147483648; // 2^31

// FIT sport enum values we have verified against real files and the FIT
// profile head. Kept module-local so the 4-export gate in
// test/ac4-generalization.test.js stays green. Unlisted sport numbers map
// to null (never synthesized): the caller stores those as `other`.
const FIT_SPORT_NAMES = {
  0: 'generic',
  1: 'running',
  2: 'cycling',
  3: 'transition',
  4: 'fitness_equipment',
  5: 'swimming',
};

function fitSportName(raw) {
  if (raw == null || !Number.isInteger(raw)) return null;
  return Object.prototype.hasOwnProperty.call(FIT_SPORT_NAMES, raw) ? FIT_SPORT_NAMES[raw] : null;
}

// Base type ids (low 5 bits)
const BASE_TYPES = {
  0: 'enum',
  1: 'sint8',
  2: 'uint8',
  3: 'sint16',
  4: 'uint16',
  5: 'sint32',
  6: 'uint32',
  7: 'string',
  8: 'float32',
  9: 'float64',
  10: 'uint8z',
  11: 'uint16z',
  12: 'uint32z',
  13: 'byte',
  14: 'sint64',
  15: 'uint64',
  16: 'uint64z',
};

function invalidForBaseType(baseId) {
  switch (baseId) {
    case 0: return 0xFF; // enum
    case 1: return 0x7F; // sint8
    case 2: return 0xFF;
    case 3: return 0x7FFF;
    case 4: return 0xFFFF;
    case 5: return 0x7FFFFFFF;
    case 6: return 0xFFFFFFFF;
    case 7: return 0x00; // string: check all zeros? We'll treat 0 as invalid for single char but handle separately
    case 8: return 0xFFFFFFFF; // float32 bits for NaN invalid
    case 9: return BigInt('0xFFFFFFFFFFFFFFFF'); // float64
    case 10: return 0x00;
    case 11: return 0x0000;
    case 12: return 0x00000000;
    case 13: return 0xFF;
    case 14: return BigInt('0x7FFFFFFFFFFFFFFF');
    case 15: return BigInt('0xFFFFFFFFFFFFFFFF');
    case 16: return BigInt('0x0000000000000000');
    default: return null;
  }
}

function isInvalidNumber(raw, baseId, size) {
  const inv = invalidForBaseType(baseId);
  if (inv == null) return false;
  if (typeof inv === 'bigint') {
    return typeof raw === 'bigint' && raw === inv;
  }
  // For types where size may differ, compare only when single value
  if (size === 1 && baseId === 7) {
    // string: invalid if first byte 0 – handle in caller
    return false;
  }
  return raw === inv;
}

function readValue(buf, offset, baseId, size, le) {
  // size is per field def, may be > base size (array). For known scalar fields we read first element.
  // Return raw value or array if multiple.
  // For simplicity, read scalar as per base type ignoring arrays except we skip arrays for unknown.
  try {
    switch (baseId) {
      case 0: // enum uint8
      case 2:
      case 10:
      case 13: {
        if (size === 1) return buf[offset];
        // return first byte for simplicity; array handling not needed for record fields we decode
        return buf[offset];
      }
      case 1: {
        return buf.readInt8(offset);
      }
      case 3: {
        return le ? buf.readInt16LE(offset) : buf.readInt16BE(offset);
      }
      case 4:
      case 11: {
        return le ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
      }
      case 5: {
        return le ? buf.readInt32LE(offset) : buf.readInt32BE(offset);
      }
      case 6:
      case 12: {
        return le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
      }
      case 7: {
        // string: read up to null
        const slice = buf.subarray(offset, offset + size);
        const zero = slice.indexOf(0);
        return zero >= 0 ? slice.subarray(0, zero).toString('utf8') : slice.toString('utf8');
      }
      case 8: {
        return le ? buf.readFloatLE(offset) : buf.readFloatBE(offset);
      }
      case 9: {
        return le ? buf.readDoubleLE(offset) : buf.readDoubleBE(offset);
      }
      case 14: {
        return le ? buf.readBigInt64LE(offset) : buf.readBigInt64BE(offset);
      }
      case 15:
      case 16: {
        return le ? buf.readBigUInt64LE(offset) : buf.readBigUInt64BE(offset);
      }
      default: {
        // unknown base type: return null and skip via size
        return null;
      }
    }
  } catch {
    throw new Error('fit_truncated');
  }
}

export function inspectFit(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 14) {
    throw new Error('fit_too_small');
  }
  const headerSize = buffer[0];
  if (headerSize !== 12 && headerSize !== 14) {
    throw new Error('fit_bad_header_size');
  }
  if (buffer.subarray(8, 12).toString('ascii') !== '.FIT') {
    throw new Error('fit_bad_signature');
  }
  const protocolVersion = buffer[1];
  const profileVersion = buffer.readUInt16LE(2);
  const dataSize = buffer.readUInt32LE(4);
  const expectedMinimum = headerSize + dataSize;
  if (buffer.length < expectedMinimum) {
    throw new Error('fit_truncated');
  }
  return {
    format: 'fit',
    headerOk: true,
    headerSize,
    protocolVersion,
    profileVersion,
    dataSize,
    fileSize: buffer.length,
    parseStatus: 'parsed',
    samples: [],
  };
}

function decodeField(raw, baseId, size) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    if (raw.length === 0) return null;
    return raw;
  }
  if (typeof raw === 'number') {
    if (Number.isNaN(raw)) return null;
    // invalid sentinel check
    const inv = invalidForBaseType(baseId);
    if (inv != null && typeof inv === 'number' && size <= 4) {
      if (raw === inv) return null;
    }
    // float invalid check: FIT uses 0xFFFFFFFF for float32 invalid -> NaN via spec but node may decode as NaN already returning NaN.
    // NaN handled above.
    return raw;
  }
  if (typeof raw === 'bigint') {
    const inv = invalidForBaseType(baseId);
    if (inv != null && typeof inv === 'bigint' && raw === inv) return null;
    // For our fields, bigint not expected, but keep
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

// parseFit return shape (additive: `samples`, `distanceM`, `durationS` and
// `parseStatus` are exactly as before):
//   { samples, distanceM, durationS, parseStatus, sessions }
// `sessions` holds one entry per decoded session message (global 18) in
// file order: { sport, sportName, startFitTs, startMs, startIso } where
// `sport` is the raw enum number (null when invalid), `sportName` the
// FIT_SPORT_NAMES lookup (null when unlisted), and `startMs`/`startIso`
// derive from field 2 `start_time`. Only sessions with a valid start are
// listed. When no session message decodes, `sessions` is empty and callers
// keep the historical single-activity path.
export function parseFit(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 14) throw new Error('fit_too_small');
  const headerSize = buffer[0];
  if (headerSize !== 12 && headerSize !== 14) throw new Error('fit_bad_header_size');
  if (buffer.subarray(8, 12).toString('ascii') !== '.FIT') throw new Error('fit_bad_signature');
  const dataSize = buffer.readUInt32LE(4);
  if (buffer.length < headerSize + dataSize) throw new Error('fit_truncated');
  const dataSection = buffer.subarray(headerSize, headerSize + dataSize);

  const definitions = new Map(); // localNum -> {le, globalNum, fieldDefs, totalSize}
  let offset = 0;
  let lastTimestamp = null; // full FIT timestamp (seconds since FIT epoch)
  let compressedBase = null; // for compressed timestamp rollover: last full timestamp & ~0x1F

  const rawRecords = []; // decoded raw record objects in file order
  // rawRecords: {globalNum, fieldMap, compressedTs?}

  while (offset < dataSection.length) {
    const header = dataSection[offset];
    offset += 1;

    const isCompressed = (header & 0x80) !== 0;
    if (isCompressed) {
      const localNum = (header >> 5) & 0x03;
      const timeOffset = header & 0x1F;
      const def = definitions.get(localNum);
      if (!def) throw new Error('fit_undefined_local');
      if (offset + def.totalSize > dataSection.length) throw new Error('fit_truncated');
      const fieldMap = decodeDataFields(dataSection, offset, def);
      offset += def.totalSize;
      let ts = null;
      if (lastTimestamp != null) {
        // compressed timestamp rollover logic per FIT spec
        const rolloverBase = lastTimestamp & ~0x1F;
        let candidate = rolloverBase | timeOffset;
        if (timeOffset < (lastTimestamp & 0x1F)) {
          candidate += 0x20; // 32 seconds rollover
        }
        ts = candidate;
        lastTimestamp = candidate;
      } else {
        // No prior timestamp, use offset as relative? Per spec should still compute but we treat as offset from 0.
        // We will set ts to timeOffset and init lastTimestamp
        ts = timeOffset;
        lastTimestamp = ts;
      }
      rawRecords.push({ globalNum: def.globalNum, fieldMap, compressedTimestamp: ts });
    } else {
      const isDefinition = (header & 0x40) !== 0;
      const devFlag = (header & 0x20) !== 0;
      const localNum = header & 0x0F;
      if (isDefinition) {
        if (offset + 5 > dataSection.length) throw new Error('fit_truncated');
        const arch = dataSection[offset + 1];
        const le = arch === 0;
        const globalNum = le ? dataSection.readUInt16LE(offset + 2) : dataSection.readUInt16BE(offset + 2);
        const numFields = dataSection[offset + 4];
        offset += 5;
        if (offset + numFields * 3 > dataSection.length) throw new Error('fit_truncated');
        const fieldDefs = [];
        let totalSize = 0;
        for (let i = 0; i < numFields; i++) {
          const fNum = dataSection[offset];
          const fSize = dataSection[offset + 1];
          const bTypeRaw = dataSection[offset + 2];
          const bType = bTypeRaw & 0x1F;
          fieldDefs.push({ fieldNum: fNum, size: fSize, baseType: bType });
          totalSize += fSize;
          offset += 3;
        }
        let devFieldDefs = [];
        if (devFlag) {
          if (offset >= dataSection.length) throw new Error('fit_truncated');
          const devNum = dataSection[offset];
          offset += 1;
          if (offset + devNum * 3 > dataSection.length) throw new Error('fit_truncated');
          for (let i = 0; i < devNum; i++) {
            const fNum = dataSection[offset];
            const fSize = dataSection[offset + 1];
            // const devIdx = dataSection[offset+2];
            devFieldDefs.push({ fieldNum: fNum, size: fSize, baseType: null });
            totalSize += fSize;
            offset += 3;
          }
        }
        definitions.set(localNum, { le, globalNum, fieldDefs, devFieldDefs, totalSize });
      } else {
        // data message
        const def = definitions.get(localNum);
        if (!def) throw new Error('fit_undefined_local');
        if (offset + def.totalSize > dataSection.length) throw new Error('fit_truncated');
        const fieldMap = decodeDataFields(dataSection, offset, def);
        offset += def.totalSize;
        // update lastTimestamp if this record contains timestamp field 253
        if (fieldMap.has(253)) {
          const maybeTs = fieldMap.get(253);
          if (maybeTs != null && typeof maybeTs.raw === 'number' && maybeTs.mapped != null) {
            lastTimestamp = maybeTs.raw;
          }
        }
        rawRecords.push({ globalNum: def.globalNum, fieldMap });
      }
    }
  }

  // Decode session messages (global 18) in file order. Field 5 is the
  // sport enum, field 2 the session `start_time` (FIT epoch seconds),
  // field 253 the session `timestamp`. A session joins the list only when
  // its start decodes to a real time; corrupt session blocks therefore
  // fall back to the single-activity path in the caller.
  const sessions = [];
  for (const rec of rawRecords) {
    if (rec.globalNum !== 18) continue;
    const fm = rec.fieldMap;
    const sportEntry = fm.get(5);
    const startEntry = fm.get(2);
    const sport = sportEntry ? sportEntry.mapped : null;
    const startRaw = startEntry && startEntry.mapped != null ? startEntry.raw : null;
    if (startRaw == null || !Number.isFinite(startRaw)) continue;
    const startMs = (startRaw + FIT_EPOCH_OFFSET) * 1000;
    if (!Number.isFinite(startMs) || startMs <= 0) continue;
    sessions.push({
      sport: Number.isInteger(sport) ? sport : null,
      sportName: fitSportName(sport),
      startFitTs: startRaw,
      startMs,
      startIso: new Date(startMs).toISOString(),
    });
  }

  // Map rawRecords of globalNum 20 to samples preserving order
  const samples = [];
  let firstDateMs = null;
  let seq = 0;
  for (const rec of rawRecords) {
    if (rec.globalNum !== 20) continue;
    const fm = rec.fieldMap;

    const get = (num) => {
      const entry = fm.get(num);
      return entry ? entry.mapped : null;
    };

    // timestamp: prefer field 253, else compressedTimestamp
    let fitTs = null;
    const tsEntry = fm.get(253);
    if (tsEntry && tsEntry.mapped != null) {
      fitTs = tsEntry.raw; // raw numeric BEFORE null mapping? We need raw for date; but mapped null check already filters invalid.
      // Use mapped for validity, raw for value
      if (tsEntry.mapped != null) fitTs = tsEntry.raw;
      else fitTs = null;
    } else if (rec.compressedTimestamp != null) {
      fitTs = rec.compressedTimestamp;
    }

    let tIso = null;
    let tMs = null;
    if (fitTs != null && Number.isFinite(fitTs)) {
      const unixSec = fitTs + FIT_EPOCH_OFFSET;
      tMs = unixSec * 1000;
      if (Number.isFinite(tMs) && tMs > 0) {
        tIso = new Date(tMs).toISOString();
        if (firstDateMs == null) firstDateMs = tMs;
      }
    }

    // position
    let lat = get(0);
    let lon = get(1);
    if (lat != null) lat = lat * SEMICIRCLE_TO_DEG;
    else lat = null;
    if (lon != null) lon = lon * SEMICIRCLE_TO_DEG;
    else lon = null;
    // if lat/lon were invalid they already null

    // altitude field 2: scale 5 offset 500 -> value/5 -500
    let ele = get(2);
    if (ele != null) ele = ele / 5 - 500;

    let hr = get(3);
    let cad = get(4);
    let speed = get(6);
    if (speed != null) speed = speed / 1000;
    let power = get(7);

    // Some FIT files use enhanced fields: 78 enhanced_altitude, 73 enhanced_speed
    if (ele == null) {
      const altEnh = get(78);
      if (altEnh != null) ele = altEnh / 5 - 500;
    }
    if (speed == null) {
      const spEnh = get(73);
      if (spEnh != null) speed = spEnh / 1000;
    }

    const elapsed = tMs != null && firstDateMs != null ? (tMs - firstDateMs) / 1000 : null;

    // The records parsed here carry no per-point distance: null, never 0.
    // The key stays present so every format shares one sample shape.
    samples.push({
      seq,
      t: tIso,
      elapsed_s: elapsed,
      lat,
      lon,
      ele_m: ele,
      hr_bpm: hr,
      speed_mps: speed,
      cadence: cad,
      power_w: power,
      distance_m: null,
    });
    seq++;
  }

  if (samples.length === 0) {
    return { samples: [], distanceM: null, durationS: null, parseStatus: 'empty', sessions };
  }

  // duration from first to last timestamp
  let firstMs = null;
  let lastMs = null;
  for (const s of samples) {
    if (s.t) {
      const ms = Date.parse(s.t);
      if (Number.isFinite(ms)) {
        if (firstMs == null) firstMs = ms;
        lastMs = ms;
      }
    }
  }
  const durationS = firstMs != null && lastMs != null ? (lastMs - firstMs) / 1000 : null;

  // distance will be computed via shared helper in ingest to keep same logic, but compute here too for return
  // We keep distanceM null here; ingest will recompute. For standalone parseFit we compute simple haversine sum
  // to match shared logic quickly.
  let distanceM = 0;
  let prevPos = null;
  let hasPos = false;
  for (const s of samples) {
    if (s.lat != null && s.lon != null) {
      hasPos = true;
      if (prevPos) distanceM += haversineMeters(prevPos.lat, prevPos.lon, s.lat, s.lon);
      prevPos = s;
    }
  }
  if (!hasPos) distanceM = null;

  return { samples, distanceM, durationS, parseStatus: 'parsed', sessions };
}

function decodeDataFields(dataSection, offset, def) {
  const map = new Map(); // fieldNum -> {raw, mapped, baseType, size}
  let cur = offset;
  for (const fd of def.fieldDefs) {
    if (cur + fd.size > offset + def.totalSize) throw new Error('fit_truncated');
    const raw = readValue(dataSection, cur, fd.baseType, fd.size, def.le);
    const mapped = decodeField(raw, fd.baseType, fd.size);
    // For sentinel check on numbers we already did in decodeField, but also need size-aware invalid for single byte etc.
    // Keep both raw and mapped; raw for timestamp compute if valid, mapped for sample.
    map.set(fd.fieldNum, { raw, mapped, baseType: fd.baseType, size: fd.size });
    cur += fd.size;
  }
  // skip dev fields
  for (const dfd of def.devFieldDefs || []) {
    cur += dfd.size;
  }
  return map;
}

export function makeFitTestBuffer({ dataSize = 0 } = {}) {
  const headerSize = 14;
  const total = headerSize + dataSize + 2;
  const buf = Buffer.alloc(total);
  buf[0] = headerSize;
  buf[1] = 0x20;
  buf.writeUInt16LE(0x0800, 2);
  buf.writeUInt32LE(dataSize, 4);
  buf.write('.FIT', 8, 'ascii');
  return buf;
}
