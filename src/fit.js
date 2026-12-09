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
// We decode global msg 20 (record) fields:
// 253 timestamp uint32 FIT epoch, 0 lat sint32 semicircles, 1 lon sint32,
// 2 altitude uint16 scale5 offset500, 3 hr uint8, 4 cadence uint8, 5 distance uint32 /100,
// 6 speed uint16 /1000, 7 power uint16;
// plus global msg 18 (session) fields 2 start_time, 5 sport, 6 sub_sport, 253 timestamp;
// plus global msg 19 (lap) fields 2 start_time, 7 total_elapsed_time /1000,
// 8 total_timer_time /1000, 9 total_distance /100, 11 total_calories,
// 15 avg_heart_rate, 16 max_heart_rate, 253 timestamp, 254 message_index.
// First session wins for sport/start (multi-session fan-out is AC-32's job).
// Lap sums beat session totals, matching the TCX lap-sum precedent.
// Unknown fields/messages skipped, never synthesized.
// Sentinel invalid values map to null.
//
// Best-effort CRC: trailing file CRC not required for validity; we only enforce
// header signature and dataSize truncated check.

export const FIT_EPOCH_OFFSET = 631065600; // seconds from FIT epoch 1989-12-31 to Unix 1970-01-01
const SEMICIRCLE_TO_DEG = 180 / 2147483648; // 2^31

// FIT profile (SDK 21.171) sport enum, global messages 18/19 field 5.
// Lowercase names so raw_sport reads like the TCX precedent's sport value.
const SPORT_NAMES = {
  0: 'generic', 1: 'running', 2: 'cycling', 3: 'transition',
  4: 'fitness_equipment', 5: 'swimming', 6: 'basketball', 7: 'soccer',
  8: 'tennis', 9: 'american_football', 10: 'training', 11: 'walking',
  12: 'cross_country_skiing', 13: 'alpine_skiing', 14: 'snowboarding',
  15: 'rowing', 16: 'mountaineering', 17: 'hiking', 18: 'multisport',
  19: 'paddling', 20: 'flying', 21: 'e_biking', 22: 'motorcycling',
  23: 'boating', 24: 'driving', 25: 'golf', 26: 'hang_gliding',
  27: 'horseback_riding', 28: 'hunting', 29: 'fishing', 30: 'inline_skating',
  31: 'rock_climbing', 32: 'sailing', 33: 'ice_skating', 34: 'sky_diving',
  35: 'snowshoeing', 36: 'snowmobiling', 37: 'stand_up_paddleboarding',
  38: 'surfing', 39: 'wakeboarding', 40: 'water_skiing', 41: 'kayaking',
  42: 'rafting', 43: 'windsurfing', 44: 'kitesurfing', 45: 'tactical',
  46: 'jumpmaster', 47: 'boxing', 48: 'floor_climbing', 49: 'baseball',
  53: 'diving', 62: 'hiit', 64: 'racket', 65: 'wheelchair_push_walk',
  66: 'wheelchair_push_run', 67: 'meditation', 69: 'disc_golf',
  71: 'cricket', 72: 'rugby', 73: 'hockey', 74: 'lacrosse',
  75: 'volleyball', 76: 'water_tubing', 77: 'wakesurfing',
  80: 'mixed_martial_arts', 82: 'snorkeling', 83: 'dance',
  84: 'jump_rope', 254: 'all',
};

// FIT profile sub-sport enum, global messages 18/19 field 6.
const SUB_SPORT_NAMES = {
  0: 'generic', 1: 'treadmill', 2: 'street', 3: 'trail', 4: 'track',
  5: 'spin', 6: 'indoor_cycling', 7: 'road', 8: 'mountain',
  9: 'downhill', 10: 'recumbent', 11: 'cyclocross', 12: 'hand_cycling',
  13: 'track_cycling', 14: 'indoor_rowing', 15: 'elliptical',
  16: 'stair_climbing', 17: 'lap_swimming', 18: 'open_water',
  19: 'flexibility_training', 20: 'strength_training', 21: 'warm_up',
  22: 'match', 23: 'exercise', 24: 'challenge', 25: 'indoor_skiing',
  26: 'cardio_training', 27: 'indoor_walking', 28: 'e_bike_fitness',
  29: 'bmx', 30: 'casual_walking', 31: 'speed_walking',
  32: 'bike_to_run_transition', 33: 'run_to_bike_transition',
  34: 'swim_to_bike_transition', 35: 'atv', 36: 'motocross',
  37: 'backcountry', 38: 'resort', 39: 'rc_drone', 40: 'wingsuit',
  41: 'whitewater', 42: 'skate_skiing', 43: 'yoga', 44: 'pilates',
  45: 'indoor_running', 46: 'gravel_cycling', 47: 'e_bike_mountain',
  48: 'commuting', 49: 'mixed_surface', 50: 'navigate', 51: 'track_me',
  52: 'map', 53: 'single_gas_diving', 54: 'multi_gas_diving',
  55: 'gauge_diving', 56: 'apnea_diving', 57: 'apnea_hunting',
  58: 'virtual_activity', 59: 'obstacle', 62: 'breathing',
  65: 'sail_race', 67: 'ultra', 68: 'indoor_climbing', 69: 'bouldering',
  70: 'hiit', 73: 'amrap', 74: 'emom', 75: 'tabata', 84: 'pickleball',
  85: 'padel', 86: 'indoor_wheelchair_walk', 87: 'indoor_wheelchair_run',
  88: 'indoor_hand_cycling', 94: 'squash', 95: 'badminton',
  96: 'racquetball', 97: 'table_tennis', 110: 'fly_canopy',
  111: 'fly_paraglide', 112: 'fly_paramotor', 113: 'fly_pressurized',
  114: 'fly_navigate', 115: 'fly_timer', 116: 'fly_altimeter',
  117: 'fly_wx', 118: 'fly_vfr', 119: 'fly_ifr', 254: 'all',
};

function sportName(raw) {
  if (raw == null) return null;
  if (Object.hasOwn(SPORT_NAMES, raw)) return SPORT_NAMES[raw];
  return `sport_${raw}`;
}

function subSportName(raw) {
  if (raw == null) return null;
  if (Object.hasOwn(SUB_SPORT_NAMES, raw)) return SUB_SPORT_NAMES[raw];
  return null;
}

function fitTimestampToMs(raw) {
  if (raw == null || !Number.isFinite(raw)) return null;
  const ms = (raw + FIT_EPOCH_OFFSET) * 1000;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// Companion to sumLapTotals in src/gpx.js (kept separate per the
// export-count gate there): sums FIT lap (19) totals with the same
// null-never-zero rules — avgHr is the mean of laps that carry one,
// maxHr the max of those that carry one. Per-lap time prefers
// total_elapsed_time (7, includes pauses, like TCX TotalTimeSeconds)
// over total_timer_time (8).
function sumFitLapTotals(laps) {
  const list = Array.isArray(laps) ? laps : [];
  let timeS = null;
  let distanceM = null;
  let calories = null;
  let avgHr = null;
  let maxHr = null;
  if (list.length > 0) {
    let t = 0;
    let tHas = false;
    let d = 0;
    let dHas = false;
    let c = 0;
    let cHas = false;
    const avgs = [];
    const maxs = [];
    for (const lap of list) {
      if (lap.timeS != null) {
        t += lap.timeS;
        tHas = true;
      }
      if (lap.distanceM != null) {
        d += lap.distanceM;
        dHas = true;
      }
      if (lap.calories != null) {
        c += lap.calories;
        cHas = true;
      }
      if (lap.avgHr != null) avgs.push(lap.avgHr);
      if (lap.maxHr != null) maxs.push(lap.maxHr);
    }
    timeS = tHas ? t : null;
    distanceM = dHas ? d : null;
    calories = cHas ? c : null;
    avgHr = avgs.length > 0 ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null;
    maxHr = maxs.length > 0 ? Math.max(...maxs) : null;
  }
  return { timeS, distanceM, calories, avgHr, maxHr, lapCount: list.length };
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
    // Device cumulative distance, scale 100. A real 0 at the workout start
    // stays 0; a missing or invalid field stays null, never a filled 0.
    let dist = get(5);
    if (dist != null) dist = dist / 100;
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
      distance_m: dist,
    });
    seq++;
  }

  // Session (18) and lap (19) decode, shared by every return below so a
  // record-less file still carries its sport, start and lap totals.
  const sessions = [];
  const lapRows = [];
  for (const rec of rawRecords) {
    if (rec.globalNum !== 18 && rec.globalNum !== 19) continue;
    const fm = rec.fieldMap;
    const val = (num) => {
      const entry = fm.get(num);
      return entry ? entry.mapped : null;
    };
    if (rec.globalNum === 18) {
      sessions.push({
        sport: sportName(val(5)),
        subSport: subSportName(val(6)),
        startMs: fitTimestampToMs(val(2)),
      });
    } else {
      const elapsed = val(7);
      const timer = val(8);
      const lapDist = val(9);
      lapRows.push({
        timeS: elapsed != null ? elapsed / 1000 : timer != null ? timer / 1000 : null,
        distanceM: lapDist != null ? lapDist / 100 : null,
        calories: val(11),
        avgHr: val(15),
        maxHr: val(16),
      });
    }
  }
  const session = sessions.length > 0 ? sessions[0] : null;
  const lapTotals = sumFitLapTotals(lapRows);
  // raw_sport is the file sport, plus the sub-sport when it says more than
  // generic: bare `running`, never `running/` or `running/null`.
  const rawSport =
    session?.sport != null
      ? session.subSport != null && session.subSport !== 'generic'
        ? `${session.sport}/${session.subSport}`
        : session.sport
      : null;
  const startedAtMs = session?.startMs ?? firstDateMs ?? null;
  const fit = {
    sport: session?.sport ?? null,
    subSport: session?.subSport ?? null,
    rawSport,
    startedAtMs,
    lapTotals,
  };

  if (samples.length === 0) {
    return { samples: [], distanceM: null, durationS: null, parseStatus: 'empty', fit };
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

  return { samples, distanceM, durationS, parseStatus: 'parsed', fit };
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
