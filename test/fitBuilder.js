import { FIT_EPOCH_OFFSET } from '../src/fit.js';

// Minimal FIT binary builder per FIT protocol for tests only.
// No Garmin file claim, constructs definition + data messages programmatically.

const SEMI = 2147483648 / 180; // 2^31 /180, inverse for encoding: deg -> semicircles = deg * 2^31/180

function writeVal(buf, off, baseType, size, value, le = true) {
  if (value == null) throw new Error('null value not allowed in builder raw');
  switch (baseType) {
    case 0: // enum
    case 2:
    case 10:
    case 13: {
      buf.writeUInt8(value & 0xFF, off);
      break;
    }
    case 1: {
      buf.writeInt8(value, off);
      break;
    }
    case 3: {
      if (le) buf.writeInt16LE(value, off); else buf.writeInt16BE(value, off);
      break;
    }
    case 4:
    case 11: {
      if (le) buf.writeUInt16LE(value, off); else buf.writeUInt16BE(value, off);
      break;
    }
    case 5: {
      if (le) buf.writeInt32LE(value, off); else buf.writeInt32BE(value, off);
      break;
    }
    case 6:
    case 12: {
      if (le) buf.writeUInt32LE(value, off); else buf.writeUInt32BE(value, off);
      break;
    }
    case 7: {
      const str = String(value);
      buf.write(str, off, size, 'utf8');
      // pad null
      for (let i = str.length; i < size; i++) buf[off + i] = 0;
      break;
    }
    case 8: {
      if (le) buf.writeFloatLE(value, off); else buf.writeFloatBE(value, off);
      break;
    }
    case 9: {
      if (le) buf.writeDoubleLE(value, off); else buf.writeDoubleBE(value, off);
      break;
    }
    default:
      throw new Error(`unsupported baseType ${baseType} in builder`);
  }
}

// field definition: {fieldNum,size,baseType}
function encodeDefinition({ localNum, globalNum, fieldDefs, arch = 0, devFlag = false, devFieldDefs = [] }) {
  const le = arch === 0;
  const numFields = fieldDefs.length;
  const header = 0x40 | (devFlag ? 0x20 : 0) | (localNum & 0x0F);
  const buf = Buffer.alloc(1 + 1 + 1 + 2 + 1 + numFields * 3 + (devFlag ? 1 + devFieldDefs.length * 3 : 0));
  let off = 0;
  buf[off++] = header;
  buf[off++] = 0; // reserved
  buf[off++] = arch;
  if (le) buf.writeUInt16LE(globalNum, off); else buf.writeUInt16BE(globalNum, off);
  off += 2;
  buf[off++] = numFields;
  for (const fd of fieldDefs) {
    buf[off++] = fd.fieldNum;
    buf[off++] = fd.size;
    buf[off++] = fd.baseType & 0x1F;
  }
  if (devFlag) {
    buf[off++] = devFieldDefs.length;
    for (const dfd of devFieldDefs) {
      buf[off++] = dfd.fieldNum;
      buf[off++] = dfd.size;
      buf[off++] = dfd.devIndex ?? 0;
    }
  }
  return buf;
}

function encodeData({ localNum, fieldDefs, values, arch = 0 }) {
  const le = arch === 0;
  const header = localNum & 0x0F;
  const totalSize = fieldDefs.reduce((s, fd) => s + fd.size, 0);
  const buf = Buffer.alloc(1 + totalSize);
  let off = 0;
  buf[off++] = header;
  for (const fd of fieldDefs) {
    const v = values[fd.fieldNum];
    // if value undefined, write 0 (will be decoded but not mapped expected? For unknown skip we want defined)
    // For defined fields we should supply value; if not supplied we write invalid sentinel based on baseType to test skipping?
    // Default to 0 if missing
    const raw = v !== undefined ? v : 0;
    writeVal(buf, off, fd.baseType, fd.size, raw, le);
    off += fd.size;
  }
  return buf;
}

function encodeCompressedData({ localNum, timeOffset, fieldDefs, values, arch = 0 }) {
  const le = arch === 0;
  const header = 0x80 | ((localNum & 0x03) << 5) | (timeOffset & 0x1F);
  const totalSize = fieldDefs.reduce((s, fd) => s + fd.size, 0);
  const buf = Buffer.alloc(1 + totalSize);
  let off = 0;
  buf[off++] = header;
  for (const fd of fieldDefs) {
    const raw = values[fd.fieldNum] !== undefined ? values[fd.fieldNum] : 0;
    writeVal(buf, off, fd.baseType, fd.size, raw, le);
    off += fd.size;
  }
  return buf;
}

export function buildFitBuffer({ definitions, records, headerSize = 14 }) {
  // definitions: array of {localNum, globalNum, fieldDefs, arch?, devFlag?, devFieldDefs?}
  // records: array of {localNum, values, compressed?: {timeOffset}, arch?}
  const parts = [];
  const defMap = new Map();
  for (const d of definitions) {
    defMap.set(d.localNum, d);
    parts.push(encodeDefinition(d));
  }
  for (const r of records) {
    const def = defMap.get(r.localNum);
    if (!def) throw new Error(`no def for local ${r.localNum}`);
    if (r.compressed) {
      parts.push(
        encodeCompressedData({
          localNum: r.localNum,
          timeOffset: r.compressed.timeOffset,
          fieldDefs: def.fieldDefs,
          values: r.values,
          arch: def.arch ?? 0,
        })
      );
    } else {
      parts.push(
        encodeData({
          localNum: r.localNum,
          fieldDefs: def.fieldDefs,
          values: r.values,
          arch: def.arch ?? 0,
        })
      );
    }
  }
  const dataSection = Buffer.concat(parts);
  const total = headerSize + dataSection.length + 2;
  const file = Buffer.alloc(total);
  file[0] = headerSize;
  file[1] = 0x20;
  file.writeUInt16LE(0x0800, 2);
  file.writeUInt32LE(dataSection.length, 4);
  file.write('.FIT', 8, 'ascii');
  // header CRC placeholder 0
  // bytes 12-13 already 0 from alloc
  dataSection.copy(file, headerSize);
  // trailing CRC 2 bytes placeholder 0
  file[total - 2] = 0;
  file[total - 1] = 0;
  return file;
}

// Convenience builders for record message (global 20)
export const RECORD_DEFS = {
  full: [
    { fieldNum: 253, size: 4, baseType: 6 }, // timestamp uint32
    { fieldNum: 0, size: 4, baseType: 5 }, // lat sint32
    { fieldNum: 1, size: 4, baseType: 5 }, // lon sint32
    { fieldNum: 2, size: 2, baseType: 4 }, // alt uint16
    { fieldNum: 3, size: 1, baseType: 2 }, // hr uint8
    { fieldNum: 4, size: 1, baseType: 2 }, // cadence uint8
    { fieldNum: 6, size: 2, baseType: 4 }, // speed uint16
    { fieldNum: 7, size: 2, baseType: 4 }, // power uint16
  ],
  // without timestamp (for compressed test)
  noTs: [
    { fieldNum: 0, size: 4, baseType: 5 },
    { fieldNum: 1, size: 4, baseType: 5 },
    { fieldNum: 2, size: 2, baseType: 4 },
    { fieldNum: 3, size: 1, baseType: 2 },
    { fieldNum: 6, size: 2, baseType: 4 },
  ],
};

export function encodeSemicircle(deg) {
  return Math.round(deg * (2147483648 / 180));
}

export function makeTimestamp(fitSeconds) {
  return fitSeconds;
}

export function isoFromFitTs(fitTs) {
  return new Date((fitTs + FIT_EPOCH_OFFSET) * 1000).toISOString();
}

// Build a simple valid FIT with N records for e2e
export function buildValidFit({ count = 3, startFitTs = 1000000, latStart = 51.0, lonStart = 0.0 } = {}) {
  const definitions = [{ localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 }];
  const records = [];
  for (let i = 0; i < count; i++) {
    const fitTs = startFitTs + i * 60;
    records.push({
      localNum: 0,
      values: {
        253: fitTs,
        0: encodeSemicircle(latStart + i * 0.001),
        1: encodeSemicircle(lonStart),
        2: (100 + i) * 5 + 500 * 5, // reverse of /5 -500: actual 100+i => raw = (actual+500)*5
        3: 120 + i * 5,
        4: 80 + i,
        6: 2000 + i * 100, // speed 2.0 + ...
        7: 150 + i * 10,
      },
    });
  }
  return buildFitBuffer({ definitions, records });
}

export function buildEmptyFit() {
  const headerSize = 14;
  const total = headerSize + 2;
  const buf = Buffer.alloc(total);
  buf[0] = headerSize;
  buf[1] = 0x20;
  buf.writeUInt16LE(0x0800, 2);
  buf.writeUInt32LE(0, 4);
  buf.write('.FIT', 8, 'ascii');
  return buf;
}

// Session (18) and lap (19) definition layouts for tests only.
// Raw values are pre-scale (elapsed ms x1000, distance cm x100).
export const SESSION_DEFS = [
  { fieldNum: 253, size: 4, baseType: 6 }, // timestamp uint32
  { fieldNum: 2, size: 4, baseType: 6 }, // start_time uint32
  { fieldNum: 5, size: 1, baseType: 0 }, // sport enum
  { fieldNum: 6, size: 1, baseType: 0 }, // sub_sport enum
  { fieldNum: 7, size: 4, baseType: 6 }, // total_elapsed_time scale 1000
  { fieldNum: 8, size: 4, baseType: 6 }, // total_timer_time scale 1000
  { fieldNum: 9, size: 4, baseType: 6 }, // total_distance scale 100
  { fieldNum: 11, size: 2, baseType: 4 }, // total_calories uint16
];

export const LAP_DEFS = [
  { fieldNum: 253, size: 4, baseType: 6 }, // timestamp uint32
  { fieldNum: 254, size: 2, baseType: 4 }, // message_index uint16
  { fieldNum: 2, size: 4, baseType: 6 }, // start_time uint32
  { fieldNum: 7, size: 4, baseType: 6 }, // total_elapsed_time scale 1000
  { fieldNum: 8, size: 4, baseType: 6 }, // total_timer_time scale 1000
  { fieldNum: 9, size: 4, baseType: 6 }, // total_distance scale 100
  { fieldNum: 11, size: 2, baseType: 4 }, // total_calories uint16
  { fieldNum: 15, size: 1, baseType: 2 }, // avg_heart_rate uint8
  { fieldNum: 16, size: 1, baseType: 2 }, // max_heart_rate uint8
];

// Record layout with device distance (field 5, uint32, scale 100).
export const RECORD_DEFS_WITH_DISTANCE = [
  ...RECORD_DEFS.full,
  { fieldNum: 5, size: 4, baseType: 6 },
];

// Compose a file from one session plus laps plus records. Lap entries take
// human units ({ timeS, distanceM, calories, avgHr, maxHr, startFitTs,
// endFitTs }); session takes { sport, subSport, startFitTs, endFitTs }.
// Records use RECORD_DEFS.full values as-is; pass recordDefs to override.
export function buildSessionFit({
  session = { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 },
  laps = [],
  records = [],
  recordDefs = RECORD_DEFS.full,
} = {}) {
  // A session without a sub-sport omits field 6 from the definition itself:
  // the builder fills missing values with 0, which would read as generic.
  const sessionDefs =
    session && session.subSport === undefined
      ? SESSION_DEFS.filter((fd) => fd.fieldNum !== 6)
      : SESSION_DEFS;
  const definitions = [
    { localNum: 0, globalNum: 18, fieldDefs: sessionDefs, arch: 0 },
    { localNum: 1, globalNum: 19, fieldDefs: LAP_DEFS, arch: 0 },
    { localNum: 2, globalNum: 20, fieldDefs: recordDefs, arch: 0 },
  ];
  const fileRecords = [];
  if (session) {
    const values = {
      253: session.endFitTs,
      2: session.startFitTs,
      5: session.sport,
      7: 0,
      8: 0,
      9: 0,
      11: 0,
    };
    if (session.subSport !== undefined) values[6] = session.subSport;
    fileRecords.push({ localNum: 0, values });
  }
  laps.forEach((lap, i) => {
    fileRecords.push({
      localNum: 1,
      values: {
        253: lap.endFitTs,
        254: i,
        2: lap.startFitTs,
        7: Math.round((lap.timeS ?? 0) * 1000),
        8: Math.round((lap.timeS ?? 0) * 1000),
        9: Math.round((lap.distanceM ?? 0) * 100),
        11: lap.calories ?? 0,
        15: lap.avgHr ?? 0xFF,
        16: lap.maxHr ?? 0xFF,
      },
    });
  });
  for (const r of records) {
    fileRecords.push({ localNum: 2, values: r });
  }
  return buildFitBuffer({ definitions, records: fileRecords });
}
