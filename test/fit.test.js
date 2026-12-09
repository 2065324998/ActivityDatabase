import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFit, inspectFit, FIT_EPOCH_OFFSET } from '../src/fit.js';
import { parseActivityBuffer } from '../src/ingest.js';
import {
  buildFitBuffer,
  RECORD_DEFS,
  RECORD_DEFS_WITH_DISTANCE,
  SESSION_DEFS,
  encodeSemicircle,
  buildValidFit,
  buildEmptyFit,
  buildSessionFit,
} from './fitBuilder.js';

// Helper to assert throws with specific message inclusion
function assertThrows(fn, msgPart) {
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
    if (msgPart) assert.match(e.message, new RegExp(msgPart), `expected ${msgPart} in ${e.message}`);
  }
  assert.equal(threw, true, 'should have thrown');
}

test('unit: definition-before-data and order preserved', () => {
  const buf = buildValidFit({ count: 3, startFitTs: 1000000 });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 3);
  assert.equal(parsed.parseStatus, 'parsed');
  // order preserved: seq ascending and lat ascending
  assert.equal(parsed.samples[0].seq, 0);
  assert.equal(parsed.samples[1].seq, 1);
  assert.equal(parsed.samples[2].seq, 2);
  assert.ok(parsed.samples[0].lat < parsed.samples[1].lat);
  // t ISO from FIT_EPOCH_OFFSET
  const expectedFirst = new Date((1000000 + FIT_EPOCH_OFFSET) * 1000).toISOString();
  assert.equal(parsed.samples[0].t, expectedFirst);
  assert.ok(parsed.samples[0].hr_bpm === 120);
});

test('unit: multiple local definitions interleaved', () => {
  // local 0 = file_id (global 0) with dummy field, local 1 = record 20
  const fileIdDef = { localNum: 0, globalNum: 0, fieldDefs: [{ fieldNum: 0, size: 1, baseType: 2 }], arch: 0 };
  const recordDef = { localNum: 1, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 };
  const definitions = [fileIdDef, recordDef];
  const records = [
    { localNum: 0, values: { 0: 1 } }, // file_id
    {
      localNum: 1,
      values: {
        253: 1000000,
        0: encodeSemicircle(51.0),
        1: encodeSemicircle(0.0),
        2: 600 * 5,
        3: 120,
        4: 80,
        6: 2000,
        7: 150,
      },
    },
    {
      localNum: 1,
      values: {
        253: 1000060,
        0: encodeSemicircle(51.001),
        1: encodeSemicircle(0.0),
        2: 601 * 5,
        3: 130,
        4: 82,
        6: 2100,
        7: 160,
      },
    },
  ];
  const buf = buildFitBuffer({ definitions, records });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 2);
  assert.equal(parsed.samples[0].hr_bpm, 120);
  assert.equal(parsed.samples[1].hr_bpm, 130);
});

test('unit: unknown global 0 and dev-flag fields interleaved with global 20 skipped, order preserved', () => {
  const fileIdDef = { localNum: 0, globalNum: 0, fieldDefs: [{ fieldNum: 1, size: 2, baseType: 4 }], arch: 0 };
  const recordDef = { localNum: 1, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 };
  const devRecordDef = {
    localNum: 2,
    globalNum: 20,
    fieldDefs: RECORD_DEFS.full,
    arch: 0,
    devFlag: true,
    devFieldDefs: [{ fieldNum: 0, size: 4, baseType: 6, devIndex: 0 }],
  };
  const definitions = [fileIdDef, recordDef, devRecordDef];
  // encode dev definition manually includes dev field size 4 extra
  // Our builder's encodeDefinition will include dev fields, but encodeData for that local must skip dev payload?
  // Our parseFit skips dev fields. For builder we need to also write dev payload zeros after normal fields.
  // Extend buildFitBuffer to handle devFlag: our encodeData does not include dev fields, so we need custom data for dev local.
  // Workaround: build two separate buffers and concat manually.
  const bufFileId = (() => {
    const header = Buffer.from([0x40 | 0, 0, 0, 0, 0, 1, 1, 2, 2]); // rough: local0, global0, 1 field
    // Use proper builder for first def via buildFitBuffer helper would be easier to just use builder for all but dev
    // Instead reuse buildFitBuffer for fileId + record1, then manually append dev def + data with extra bytes
    return null;
  })();

  // Simpler: use low-level builder for this case
  const parts = [];
  // file_id def local0
  parts.push(Buffer.from([0x40 | 0, 0, 0, 0, 0, 1, 1, 2, 4])); // definition header local0, arch0, global 0, 1 field: field1 size2 base4=uint16
  // Wait need proper encoding; easier to use function encodeDefinition via dynamic import? We'll build using buildFitBuffer for the defs themselves but include extra zeros for dev data
  // To avoid complexity, we build file using our helpers but handle dev case specially by crafting buffer with dev payload

  // We'll construct buffer step by step using helper functions duplicated here for dev
  function encodeDef(localNum, globalNum, fieldDefs, opts = {}) {
    const arch = opts.arch ?? 0;
    const devFlag = opts.devFlag ?? false;
    const devFieldDefs = opts.devFieldDefs ?? [];
    const hdr = 0x40 | (devFlag ? 0x20 : 0) | (localNum & 0x0F);
    const numF = fieldDefs.length;
    const buf = Buffer.alloc(1 + 1 + 1 + 2 + 1 + numF * 3 + (devFlag ? 1 + devFieldDefs.length * 3 : 0));
    let o = 0;
    buf[o++] = hdr;
    buf[o++] = 0;
    buf[o++] = arch;
    buf.writeUInt16LE(globalNum, o);
    o += 2;
    buf[o++] = numF;
    for (const fd of fieldDefs) {
      buf[o++] = fd.fieldNum;
      buf[o++] = fd.size;
      buf[o++] = fd.baseType & 0x1F;
    }
    if (devFlag) {
      buf[o++] = devFieldDefs.length;
      for (const dfd of devFieldDefs) {
        buf[o++] = dfd.fieldNum;
        buf[o++] = dfd.size;
        buf[o++] = dfd.devIndex ?? 0;
      }
    }
    return buf;
  }
  function encodeDataRec(localNum, fieldDefs, vals, extraBytes = 0) {
    const total = fieldDefs.reduce((s, fd) => s + fd.size, 0) + extraBytes;
    const buf = Buffer.alloc(1 + total);
    let o = 0;
    buf[o++] = localNum & 0x0F;
    for (const fd of fieldDefs) {
      const raw = vals[fd.fieldNum] ?? 0;
      if (fd.baseType === 2) buf.writeUInt8(raw, o);
      else if (fd.baseType === 4) buf.writeUInt16LE(raw, o);
      else if (fd.baseType === 5) buf.writeInt32LE(raw, o);
      else if (fd.baseType === 6) buf.writeUInt32LE(raw, o);
      else buf.writeUInt8(raw, o);
      o += fd.size;
    }
    // extra dev bytes zero
    for (let i = 0; i < extraBytes; i++) buf[o++] = 0;
    return buf;
  }

  const dataParts = [];
  dataParts.push(encodeDef(0, 0, [{ fieldNum: 1, size: 2, baseType: 4 }]));
  dataParts.push(encodeDef(1, 20, RECORD_DEFS.full));
  dataParts.push(encodeDef(2, 20, RECORD_DEFS.full, { devFlag: true, devFieldDefs: [{ fieldNum: 0, size: 4, baseType: 6, devIndex: 0 }] }));
  // unknown global 0 data
  dataParts.push(encodeDataRec(0, [{ fieldNum: 1, size: 2, baseType: 4 }], { 1: 1234 }));
  // record 20 data local1
  dataParts.push(
    encodeDataRec(1, RECORD_DEFS.full, {
      253: 1000000,
      0: encodeSemicircle(51.0),
      1: encodeSemicircle(0.0),
      2: 600 * 5,
      3: 120,
      6: 2000,
      7: 150,
      4: 80,
    })
  );
  // dev record local2 with extra 4 bytes dev payload
  dataParts.push(
    encodeDataRec(
      2,
      RECORD_DEFS.full,
      {
        253: 1000060,
        0: encodeSemicircle(51.001),
        1: encodeSemicircle(0.0),
        2: 601 * 5,
        3: 130,
        6: 2100,
        7: 160,
        4: 82,
      },
      4
    )
  );
  const dataSection = Buffer.concat(dataParts);
  const headerSize = 14;
  const fileBuf = Buffer.alloc(headerSize + dataSection.length + 2);
  fileBuf[0] = headerSize;
  fileBuf[1] = 0x20;
  fileBuf.writeUInt16LE(0x0800, 2);
  fileBuf.writeUInt32LE(dataSection.length, 4);
  fileBuf.write('.FIT', 8, 'ascii');
  dataSection.copy(fileBuf, headerSize);

  const parsed = parseFit(fileBuf);
  assert.equal(parsed.samples.length, 2);
  assert.equal(parsed.samples[0].hr_bpm, 120);
  assert.equal(parsed.samples[1].hr_bpm, 130);
});

test('unit: compressed timestamp header with 5-bit offset rolling over 32s, elapsed_s monotonic', () => {
  // Build def without timestamp field, then data with compressed headers
  const defNoTs = { localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.noTs, arch: 0 };
  const fullDef = { localNum: 1, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 };
  // We'll use two local defs: local0 = noTs for compressed, local1 = full for initial timestamp to seed accumulator
  const definitions = [fullDef, defNoTs];

  // Need to manually encode because compressed header uses special
  function encodeDef(localNum, globalNum, fieldDefs) {
    const buf = Buffer.alloc(1 + 1 + 1 + 2 + 1 + fieldDefs.length * 3);
    let o = 0;
    buf[o++] = 0x40 | (localNum & 0x0F);
    buf[o++] = 0;
    buf[o++] = 0;
    buf.writeUInt16LE(globalNum, o);
    o += 2;
    buf[o++] = fieldDefs.length;
    for (const fd of fieldDefs) {
      buf[o++] = fd.fieldNum;
      buf[o++] = fd.size;
      buf[o++] = fd.baseType;
    }
    return buf;
  }
  function encodeData(localNum, fieldDefs, vals) {
    const total = fieldDefs.reduce((s, f) => s + f.size, 0);
    const buf = Buffer.alloc(1 + total);
    let o = 0;
    buf[o++] = localNum & 0x0F;
    for (const fd of fieldDefs) {
      const raw = vals[fd.fieldNum] ?? 0;
      if (fd.baseType === 2) buf.writeUInt8(raw, o);
      else if (fd.baseType === 4) buf.writeUInt16LE(raw, o);
      else if (fd.baseType === 5) buf.writeInt32LE(raw, o);
      else if (fd.baseType === 6) buf.writeUInt32LE(raw, o);
      o += fd.size;
    }
    return buf;
  }
  function encodeCompressed(localNum, timeOffset, fieldDefs, vals) {
    const total = fieldDefs.reduce((s, f) => s + f.size, 0);
    const buf = Buffer.alloc(1 + total);
    let o = 0;
    buf[o++] = 0x80 | ((localNum & 0x03) << 5) | (timeOffset & 0x1F);
    for (const fd of fieldDefs) {
      const raw = vals[fd.fieldNum] ?? 0;
      if (fd.baseType === 2) buf.writeUInt8(raw, o);
      else if (fd.baseType === 4) buf.writeUInt16LE(raw, o);
      else if (fd.baseType === 5) buf.writeInt32LE(raw, o);
      else if (fd.baseType === 6) buf.writeUInt32LE(raw, o);
      o += fd.size;
    }
    return buf;
  }

  const parts = [];
  parts.push(encodeDef(1, 20, RECORD_DEFS.full));
  parts.push(encodeDef(0, 20, RECORD_DEFS.noTs));
  // first record with full timestamp 1000000 (binary: low 5 bits = 0)
  // 1000000 in binary: ... let's pick timestamp where low 5 bits = 30 to test rollover
  // To cause rollover, set last timestamp = X where low5=30, next timeOffset=2 => should rollover +32
  const baseTs = 1000030; // low5 bits = 30 (since 30 %32 =30)
  parts.push(
    encodeData(1, RECORD_DEFS.full, {
      253: baseTs,
      0: encodeSemicircle(51.0),
      1: encodeSemicircle(0.0),
      2: 600 * 5,
      3: 120,
      4: 80,
      6: 2000,
      7: 150,
    })
  );
  // compressed with offset 2 -> should be baseTs rolled over: (baseTs & ~0x1F)=1000000, |2 =1000002 but since 2<30, +32 => 1000034
  // Wait compute: base 1000030 & ~31 = 1000000 (since 1000030-30=1000000), |2 =1000002, plus 32 =1000034
  // So next ts =1000034
  parts.push(
    encodeCompressed(0, 2, RECORD_DEFS.noTs, {
      0: encodeSemicircle(51.001),
      1: encodeSemicircle(0.0),
      2: 601 * 5,
      3: 130,
      6: 2100,
    })
  );
  // next offset 5 -> last was 2 (low bits 2), now 5 >2 so no extra rollover: (1000034 &~31)=1000032 |5=1000037
  parts.push(
    encodeCompressed(0, 5, RECORD_DEFS.noTs, {
      0: encodeSemicircle(51.002),
      1: encodeSemicircle(0.0),
      2: 602 * 5,
      3: 140,
      6: 2200,
    })
  );

  const dataSection = Buffer.concat(parts);
  const headerSize = 14;
  const file = Buffer.alloc(headerSize + dataSection.length + 2);
  file[0] = headerSize;
  file[1] = 0x20;
  file.writeUInt16LE(0x0800, 2);
  file.writeUInt32LE(dataSection.length, 4);
  file.write('.FIT', 8, 'ascii');
  dataSection.copy(file, headerSize);

  const parsed = parseFit(file);
  assert.equal(parsed.samples.length, 3);
  assert.ok(parsed.samples[0].elapsed_s === 0);
  assert.ok(parsed.samples[1].elapsed_s > parsed.samples[0].elapsed_s);
  assert.ok(parsed.samples[2].elapsed_s > parsed.samples[1].elapsed_s);
  // Check monotonic timestamp conversion
  assert.ok(parsed.samples[1].t > parsed.samples[0].t);
  assert.ok(parsed.samples[2].t > parsed.samples[1].t);
});

test('unit: sentinel invalid values map to null fields, no throw', () => {
  const definitions = [{ localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 }];
  const records = [
    {
      localNum: 0,
      values: {
        253: 1000000,
        0: 0x7FFFFFFF, // invalid lat
        1: 0x7FFFFFFF, // invalid lon
        2: 0xFFFF, // invalid alt
        3: 0xFF, // invalid hr
        4: 0xFF, // invalid cadence
        6: 0xFFFF, // invalid speed
        7: 0xFFFF, // invalid power
      },
    },
  ];
  const buf = buildFitBuffer({ definitions, records });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 1);
  const s = parsed.samples[0];
  assert.equal(s.lat, null);
  assert.equal(s.lon, null);
  assert.equal(s.ele_m, null);
  assert.equal(s.hr_bpm, null);
  assert.equal(s.cadence, null);
  assert.equal(s.speed_mps, null);
  assert.equal(s.power_w, null);
});

test('unit: empty FIT returns empty status', () => {
  const buf = buildEmptyFit();
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 0);
  assert.equal(parsed.parseStatus, 'empty');
});

test('unit: inspectFit still gates bad files', () => {
  // bad signature
  const badSig = Buffer.alloc(14);
  badSig[0] = 14;
  badSig[1] = 0x20;
  badSig.writeUInt16LE(0x0800, 2);
  badSig.writeUInt32LE(0, 4);
  badSig.write('.BAD', 8, 'ascii');
  assertThrows(() => inspectFit(badSig), 'fit_bad_signature');
  assertThrows(() => parseFit(badSig), 'fit_bad_signature');

  // truncated
  const trunc = Buffer.alloc(14);
  trunc[0] = 14;
  trunc.writeUInt16LE(0x0800, 2);
  trunc.writeUInt32LE(100, 4);
  trunc.write('.FIT', 8, 'ascii');
  assertThrows(() => inspectFit(trunc), 'fit_truncated');
  assertThrows(() => parseFit(trunc), 'fit_truncated');

  // too small
  assertThrows(() => inspectFit(Buffer.alloc(5)), 'fit_too_small');

  // undefined local
  const defOnly = buildFitBuffer({
    definitions: [{ localNum: 1, globalNum: 20, fieldDefs: RECORD_DEFS.full }],
    records: [{ localNum: 1, values: { 253: 1000000, 0: encodeSemicircle(51), 1: encodeSemicircle(0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150 } }],
  });
  // mutate data section to have header local 0 without def
  const dsStart = 14;
  defOnly[dsStart] = 0x00; // data message local 0 undefined
  assertThrows(() => parseFit(defOnly), 'fit_undefined_local');
});

test('unit: session decodes sport, sub-sport, rawSport and start time', () => {
  const buf = buildSessionFit({
    session: { sport: 2, subSport: 58, startFitTs: 1000000, endFitTs: 1000600 },
  });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 0);
  assert.equal(parsed.fit.sport, 'cycling');
  assert.equal(parsed.fit.subSport, 'virtual_activity');
  assert.equal(parsed.fit.rawSport, 'cycling/virtual_activity');
  assert.equal(parsed.fit.startedAtMs, (1000000 + FIT_EPOCH_OFFSET) * 1000);
  assert.equal(parsed.fit.lapTotals.lapCount, 0);
});

test('unit: rawSport is bare sport when sub-sport is generic or missing', () => {
  const generic = parseFit(
    buildSessionFit({ session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 } }),
  );
  assert.equal(generic.fit.rawSport, 'running');
  const missing = parseFit(
    buildSessionFit({ session: { sport: 1, startFitTs: 1000000, endFitTs: 1000600 } }),
  );
  assert.equal(missing.fit.rawSport, 'running');
  assert.equal(missing.fit.subSport, null);
});

test('unit: first session wins for multi-session files', () => {
  // Two session messages back to back: running first, cycling second.
  const buf = buildFitBuffer({
    definitions: [{ localNum: 0, globalNum: 18, fieldDefs: SESSION_DEFS, arch: 0 }],
    records: [
      { localNum: 0, values: { 253: 1000600, 2: 1000000, 5: 1, 6: 0, 7: 0, 8: 0, 9: 0, 11: 0 } },
      { localNum: 0, values: { 253: 1001200, 2: 1000600, 5: 2, 6: 7, 7: 0, 8: 0, 9: 0, 11: 0 } },
    ],
  });
  const parsed = parseFit(buf);
  assert.equal(parsed.fit.sport, 'running');
  assert.equal(parsed.fit.rawSport, 'running');
  assert.equal(parsed.fit.startedAtMs, (1000000 + FIT_EPOCH_OFFSET) * 1000);
});

test('unit: altitude scale 5 offset 500 and speed /1000 conversion', () => {
  const definitions = [{ localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 }];
  const records = [
    {
      localNum: 0,
      values: {
        253: 1000000,
        0: encodeSemicircle(51.0),
        1: encodeSemicircle(0.0),
        2: (100 + 500) * 5, // actual 100
        3: 120,
        4: 80,
        6: 2500, // actual 2.5 mps
        7: 200,
      },
    },
  ];
  const buf = buildFitBuffer({ definitions, records });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples[0].ele_m, 100);
  assert.equal(parsed.samples[0].speed_mps, 2.5);
});

test('unit: record distance field 5 scale 100, real 0 stays 0', () => {
  const buf = buildSessionFit({
    session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000180 },
    records: [
      { 253: 1000000, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150, 5: 0 },
      { 253: 1000060, 0: encodeSemicircle(51.001), 1: encodeSemicircle(0.0), 2: 601 * 5, 3: 130, 4: 82, 6: 2100, 7: 160, 5: 12345 },
    ],
    recordDefs: RECORD_DEFS_WITH_DISTANCE,
  });
  const parsed = parseFit(buf);
  assert.equal(parsed.samples.length, 2);
  assert.equal(parsed.samples[0].distance_m, 0, 'a real device 0 stays 0');
  assert.equal(parsed.samples[1].distance_m, 123.45);
});

test('unit: missing or invalid record distance stays null, never 0', () => {
  const withoutField = parseFit(
    buildSessionFit({
      session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000060 },
      records: [
        { 253: 1000000, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150 },
      ],
    }),
  );
  assert.equal(withoutField.samples[0].distance_m, null);
  const invalid = parseFit(
    buildSessionFit({
      session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000060 },
      records: [
        { 253: 1000000, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150, 5: 0xFFFFFFFF },
      ],
      recordDefs: RECORD_DEFS_WITH_DISTANCE,
    }),
  );
  assert.equal(invalid.samples[0].distance_m, null);
});

test('unit: multi-lap sums match the TCX precedent, missing stays null', () => {
  const buf = buildSessionFit({
    session: { sport: 1, subSport: 3, startFitTs: 1000000, endFitTs: 1000600 },
    laps: [
      { startFitTs: 1000000, endFitTs: 1000300, timeS: 300, distanceM: 1000, calories: 100, avgHr: 120, maxHr: 150 },
      { startFitTs: 1000300, endFitTs: 1000600, timeS: 300, distanceM: 2000, calories: 200, avgHr: 140, maxHr: 170 },
    ],
  });
  const parsed = parseFit(buf);
  assert.deepEqual(parsed.fit.lapTotals, {
    timeS: 600,
    distanceM: 3000,
    calories: 300,
    avgHr: 130,
    maxHr: 170,
    lapCount: 2,
  });
  const noHr = parseFit(buildSessionFit({ session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 } }));
  assert.equal(noHr.fit.lapTotals.lapCount, 0);
  assert.equal(noHr.fit.lapTotals.avgHr, null);
  assert.equal(noHr.fit.lapTotals.distanceM, null);
});

test('unit: ingest maps running to run, cycling to ride, swimming to other with raw kept', () => {
  const run = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({ session: { sport: 1, subSport: 1, startFitTs: 1000000, endFitTs: 1000600 } }),
  });
  assert.equal(run.normalizedType, 'run');
  assert.equal(run.rawSport, 'running/treadmill');
  const ride = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({ session: { sport: 2, subSport: 6, startFitTs: 1000000, endFitTs: 1000600 } }),
  });
  assert.equal(ride.normalizedType, 'ride');
  assert.equal(ride.rawSport, 'cycling/indoor_cycling');
  const swim = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({ session: { sport: 5, subSport: 17, startFitTs: 1000000, endFitTs: 1000600 } }),
  });
  assert.equal(swim.normalizedType, 'other', 'swimming is other, never swim');
  assert.equal(swim.rawSport, 'swimming/lap_swimming');
  const unknown = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({ session: { sport: 52, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 } }),
  });
  assert.equal(unknown.normalizedType, 'other');
  assert.equal(unknown.rawSport, 'sport_52');
});

test('unit: startedAt prefers session start, else first record, else null; caller wins', () => {
  const expectedSession = new Date((1000000 + FIT_EPOCH_OFFSET) * 1000).toISOString();
  const withSession = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({
      session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 },
      records: [
        { 253: 1000010, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150 },
      ],
    }),
  });
  assert.equal(withSession.startedAt, expectedSession);
  const noSession = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildFitBuffer({
      definitions: [{ localNum: 0, globalNum: 20, fieldDefs: RECORD_DEFS.full, arch: 0 }],
      records: [
        { localNum: 0, values: { 253: 1000010, 0: encodeSemicircle(51.0), 1: encodeSemicircle(0.0), 2: 600 * 5, 3: 120, 4: 80, 6: 2000, 7: 150 } },
      ],
    }),
  });
  assert.equal(noSession.startedAt, new Date((1000010 + FIT_EPOCH_OFFSET) * 1000).toISOString());
  assert.equal(noSession.normalizedType, 'other');
  assert.equal(noSession.rawSport, null);
  const neither = parseActivityBuffer({ filename: 'a.fit', buffer: buildEmptyFit() });
  assert.equal(neither.startedAt, null);
  assert.equal(neither.parseStatus, 'empty');
  const caller = parseActivityBuffer({
    filename: 'a.fit',
    buffer: buildSessionFit({ session: { sport: 2, subSport: 0, startFitTs: 1000000, endFitTs: 1000600 } }),
    type: 'run',
    startedAt: '2026-11-20T07:00:00.000Z',
  });
  assert.equal(caller.normalizedType, 'run', 'explicit caller type wins');
  assert.equal(caller.rawSport, 'cycling', 'the file sport value is still kept');
  assert.equal(caller.startedAt, '2026-11-20T07:00:00.000Z', 'explicit caller time wins');
});

test('unit: laps without records import as summary-only with totals, not empty', () => {
  const buf = buildSessionFit({
    session: { sport: 1, subSport: 0, startFitTs: 1000000, endFitTs: 1004680 },
    laps: [
      { startFitTs: 1000000, endFitTs: 1004680, timeS: 4680, distanceM: 16093.44, calories: 1056 },
    ],
  });
  const parsed = parseActivityBuffer({ filename: 'a.fit', buffer: buf });
  assert.equal(parsed.parseStatus, 'summary');
  assert.equal(parsed.samples.length, 0);
  assert.equal(parsed.distanceM, 16093.44);
  assert.equal(parsed.durationS, 4680);
  assert.equal(parsed.normalizedType, 'run');
  assert.equal(parsed.lapTotals.lapCount, 1);
  assert.equal(parsed.lapTotals.avgHr, null);
});
