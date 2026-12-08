/**
 * businessService.js — CORE business logic, ported 1:1 from BusinessService.gs.
 * RULE: every constraint, scoring order, and tolerance must match the original
 * exactly. Only the I/O (async Sheets calls instead of sync SpreadsheetApp) changed.
 */

const dataService = require('./dataService');

/* ---------------- date helpers (ported from $ helpers in original) ---------------- */

function ceY(year) { return year - 543; } // Buddhist -> CE
function dim(year, month) { return new Date(ceY(year), month + 1, 0).getDate(); } // month is 0-indexed
function dow(year, month, d) { return new Date(ceY(year), month, d).getDay(); }
function isWknd(year, month, d) { const w = dow(year, month, d); return w === 0 || w === 6; }
function nthTue(year, month, d) {
  if (dow(year, month, d) !== 2) return false;
  let c = 0;
  for (let x = 1; x <= d; x++) if (dow(year, month, x) === 2) c++;
  return c === 3;
}
function isHol(d, holidays) { return holidays.some((h) => h.day === d); }
function isClin(year, month, d, holidays) {
  if (isHol(d, holidays)) return false;
  const w = dow(year, month, d);
  return w === 3 || w === 4 || w === 5 || nthTue(year, month, d);
}
function isOff(year, month, d, holidays) { return isWknd(year, month, d) || isHol(d, holidays); }

function roleOf(p) { return p.role === 'LA' ? 'LA' : 'MT'; }
function dutyOK(p) { return p.active && (p.role === 'MT' || p.role === 'HT'); }

/** วันที่ขึ้นเวรได้รายบุคคล (person.dayTypes = {weekday, weekend} — ตั้งค่า > บุคลากร)
 *  isWeekend: true = บล็อกวันหยุด/สุดสัปดาห์ (ศ-ส-อา + นักขัตฤกษ์), false = เวรวันเดี่ยว จ-พฤ
 *  ไม่มี dayTypes = อนุญาตทั้งคู่ (backward-compatible) */
function dayTypeAllowsPerson(p, isWeekend) {
  const dt = p && p.dayTypes;
  if (!dt) return true;
  return isWeekend ? dt.weekend !== false : dt.weekday !== false;
}

function byId(people, pid) { return people.filter((p) => p.id === pid)[0]; }

/* ลาครึ่งวัน — บล็อกเฉพาะเวรที่คาบเกี่ยวช่วงที่ลา ไม่ใช่ทั้งวันแบบ leave/offAll
   ครึ่งเช้า : ทับ ช (08-16) และ X คลินิก (07-08) → บล็อก noCh + noN
   ครึ่งบ่าย : ทับ ช (08-16) เท่านั้น → บล็อก noCh
   เวร บ/บ1 (16.00 เป็นต้นไป) และ ด (00-08) ไม่คาบเกี่ยวกับเวลาราชการ จึงยังจัดให้ได้ตามปกติ */
const HALF_DAY_BLOCKS = { leaveAM: ['noCh', 'noN'], leavePM: ['noCh'] };

/** Ported from avOff()/avNo() in original.
 *  avOff = ว่างทั้งวันไหม (ลาครึ่งวันไม่นับ เพราะยังขึ้นเวรที่ไม่คาบเกี่ยวได้) */
function avOff(availability, pid, day, month, year) {
  return (availability[pid] || []).some((a) => a.day === day && a.mon === month && a.yr === year && (a.type === 'leave' || a.type === 'offAll'));
}
function avNo(availability, pid, day, month, year, type) {
  return (availability[pid] || []).some((a) => {
    if (a.day !== day || a.mon !== month || a.yr !== year) return false;
    if (a.type === 'leave' || a.type === 'offAll' || a.type === type) return true;
    return (HALF_DAY_BLOCKS[a.type] || []).indexOf(type) > -1;
  });
}

/** เวร ด (on call) แบ่งเป็น 2 ช่วงอัตราตามเวลาที่ key เข้ามา: 00.00-03.59 = d0, 04.00-07.59 = d1. */
function onCallPeriod(timeStr) {
  const h = timeStr ? parseInt(String(timeStr).split(':')[0], 10) : NaN;
  if (isNaN(h)) return 'd1';
  return h < 4 ? 'd0' : 'd1';
}

/** Ported from rateFor_(). ความเจาะจง: บุคคล > บทบาท > (ทุกคน) แล้วเสริมด้วยช่วงวันที่ */
function rateFor(rateOvr, rates, p, shift, day) {
  let best = null, score = -1;
  rateOvr.forEach((o) => {
    if (o.shift !== shift) return;
    if (o.pid) { if (o.pid !== p.id) return; }
    else if (o.role) { if (o.role !== roleOf(p) && o.role !== p.role) return; }
    if (o.from && day && (day < o.from || (o.to && day > o.to))) return;
    const s = (o.pid ? 3 : (o.role ? 2 : 0)) * 10 + (o.from ? 1 : 0);
    if (s > score) { score = s; best = o.amount; }
  });
  if (best !== null) return best;
  /* HT มีอัตรามาตรฐานแยกได้ (rates.HT) — ถ้ายังไม่เคยตั้ง ใช้อัตราของ MT เหมือนเดิม */
  const roleRates = (p.role === 'HT' && rates.HT) ? rates.HT : (rates[roleOf(p)] || {});
  return roleRates[shift] || 0;
}

/* ============================================================
 * generateSchedule(year, month) — ported from generate()
 * ============================================================ */
async function generateSchedule(year, month) {
  const people = await dataService.getPeople();
  const settings = await dataService.getSettings();
  const holidays = await dataService.getHolidays(year, month);
  const availabilityRows = await dataService.getAvailability(year, month);
  const availability = {};
  availabilityRows.forEach((a) => {
    availability[a.pid] = availability[a.pid] || [];
    availability[a.pid].push(a);
  });
  const rateOvr = await dataService.getRateOverrides();
  const rates = await dataService.getRates();

  const N = dim(year, month);
  const assign = {}, clinicMt = {}, clinicLa = {}, laB = {};

  const dutyRoster = await dataService.getDutyRoster(year, month);
  const includedIds = dutyRoster && dutyRoster.included;
  const includedClinicIds = dutyRoster && dutyRoster.includedClinic;
  const pool = people.filter((p) => {
    if (!dutyOK(p)) return false;
    return !includedIds || includedIds.indexOf(p.id) > -1;
  });
  if (!pool.length) throw new Error('ไม่มี MT/HT ขึ้นเวรได้');

  const cnt = {}; pool.forEach((p) => { cnt[p.id] = 0; });
  const maxC = +settings.maxC || 4;
  let lastDuty = null;

  const shiftDisabled = settings.shiftDisabled || { n_mt: [], n_la: [], ch: [], b: [], d: [], b1: [] };
  const mn1 = month + 1;
  /* settings.shiftOff = เวรที่ปิดใช้งานถาวร (ตั้งค่า > ประเภทเวร > เปิดใช้งาน) เช่น หน่วยงานที่ใช้แค่ ช กับ บ1
     — ปิดแล้วเท่ากับปิดทุกเดือน ไม่ต้องไปไล่ปิดรายเดือน */
  const shiftOff = Array.isArray(settings.shiftOff) ? settings.shiftOff : [];
  const offK = (k, mk) => shiftOff.indexOf(k) > -1 || (shiftDisabled[mk || k] || []).indexOf(mn1) > -1;
  const disCH = offK('ch');
  const disB = offK('b');
  const disD = offK('d');
  const disB1 = offK('b1');
  const disMT = offK('n', 'n_mt');
  const disLA = offK('n', 'n_la');

  function consec(pid, day) {
    let n = 1, x = day - 1;
    while (x >= 1 && assign[x] && assign[x].b === pid) { n++; x--; }
    return n;
  }
  const isOffFn = (d) => isOff(year, month, d, holidays);

  /* วันที่ขึ้นเวรได้รายบุคคล (person.dayTypes) — แบ่ง 2 กลุ่มตามโครงสร้างบล็อกเวรจริง:
     "วันทำการ" = เวรวันเดี่ยว จ-พฤ · "วันหยุด/สุดสัปดาห์" = บล็อกศุกร์ (ศ-ส-อา) + นักขัตฤกษ์
     (ศุกร์นับเป็นวันหยุดเพราะระบบจัด ศ-ส-อา เป็นบล็อกเดียวเสมอ) ตัวเช็คจริงอยู่ที่ dayTypeAllowsPerson */
  const peopleById = {};
  people.forEach((p) => { peopleById[p.id] = p; });
  const blockIsWeekend = (days) => dow(year, month, days[0]) === 5 || days.some((d) => isOffFn(d));
  const dayTypeAllows = (pid, days) => dayTypeAllowsPerson(peopleById[pid], blockIsWeekend(days));

  function canDuty(pid, days) {
    /* dayTypeAllows = ข้อจำกัดกลุ่มวันรายบุคคล — ครอบทั้ง pick() และ cross-lock อัตโนมัติ
       ส่วน fallback tier สุดท้ายของ pick (pool.slice()) ยังผ่อนให้เมื่อไม่มีใครว่างจริงๆ */
    if (!dayTypeAllows(pid, days)) return false;
    return days.every((d) => !avOff(availability, pid, d, month, year) &&
      !avNo(availability, pid, d, month, year, 'noB') &&
      !avNo(availability, pid, d, month, year, 'noD') &&
      !(!disCH && isOffFn(d) && avNo(availability, pid, d, month, year, 'noCh')));
  }

  /* trailInfo เดือนก่อน */
  let prevM = month - 1, prevY = year;
  if (prevM < 0) { prevM = 11; prevY--; }
  const prevTrail = await dataService.getTrailInfo(prevY, prevM);

  /* lastWeekHolder: pid ที่ได้รับ Fri-Sun block ล่าสุด (ป้องกัน ชบด ติดกัน 2 อาทิตย์) */
  let lastWeekHolder = prevTrail ? prevTrail.lastWeekHolder : null;

  /* ดึง schedule เดือนก่อนครั้งเดียว — ใช้ร่วมกันทั้ง prevLastDayPid fallback และ b1 auto-rotate */
  const prevMonthRows = await dataService.getScheduleAssignments(prevY, prevM);

  /* lastDayPid: อ่านจาก schedule จริงเดือนก่อนก่อน — สะท้อนการสลับเวร/override วันสุดท้ายหลังสร้างตาราง
     (trailInfo.lastDayPid ค้างค่าตอน generate จึงใช้เป็น fallback เท่านั้น) */
  let prevLastDayPid = null;
  if (prevMonthRows.length) {
    const prevN = dim(prevY, prevM);
    const prevUnflat = unflattenAssignments(prevMonthRows, prevN);
    const lastDay = prevUnflat.assign[prevN] || {};
    /* ด ที่ยกยอดข้ามเดือน = คนที่อยู่เวร บ วันสุดท้าย — อ่าน b ก่อน (ตามการสลับเวร) แล้ว fallback ไป d */
    const lastArr = (lastDay.b && lastDay.b.length) ? lastDay.b : lastDay.d;
    if (lastArr && lastArr.length) prevLastDayPid = lastArr[0];
  }
  if (!prevLastDayPid && prevTrail) prevLastDayPid = prevTrail.lastDayPid;

  /* crossLock */
  const crossLock = {};
  if (prevTrail && prevTrail.lastPid && prevTrail.trailingCount > 0) {
    const lockedPid = prevTrail.lastPid;
    let carry = prevTrail.trailingCount;
    let d = 1;
    while (d <= N) {
      const isOffOrHol = isOffFn(d);
      if (!isOffOrHol) break;
      if (carry >= maxC) break;
      if (canDuty(lockedPid, [d])) { crossLock[d] = lockedPid; carry++; d++; }
      else break;
    }
  }

  /* cross-month Fri block: ถ้าเดือนก่อนลงท้ายวันศุกร์ → ส-อา ต้นเดือนต้องเป็นคนเดิม
     อ่าน pid จาก shiftType='b' ของ prevMonthRows โดยตรง (robust ต่อกรณี disD=true) */
  const prevLastDay = dim(prevY, prevM);
  if (dow(prevY, prevM, prevLastDay) === 5) {
    const lastFriBRow = prevMonthRows.find((r) => r.day === prevLastDay && r.shiftType === 'b');
    const friPid = lastFriBRow ? lastFriBRow.pid : prevLastDayPid;
    if (friPid) {
      let lockD = 1;
      while (lockD <= N && isOffFn(lockD)) {
        if (!crossLock[lockD] && canDuty(friPid, [lockD])) crossLock[lockD] = friPid;
        lockD++;
      }
    }
  }

  function pick(days, excludeWeek) {
    if (crossLock[days[0]]) return crossLock[days[0]];
    /* primary: ตัด excludeWeek (ผู้ถือ Fri block อาทิตย์ก่อน) + consec < maxC */
    let cands = pool.filter((p) => canDuty(p.id, days) && consec(p.id, days[0]) < maxC && (!excludeWeek || p.id !== excludeWeek));
    if (!cands.length) cands = pool.filter((p) => canDuty(p.id, days) && consec(p.id, days[0]) < maxC);
    if (!cands.length) cands = pool.filter((p) => canDuty(p.id, days));
    if (!cands.length) cands = pool.slice();
    if (cands.length > 1 && lastDuty) {
      const r = cands.filter((p) => p.id !== lastDuty);
      if (r.length) cands = r;
    }
    cands.sort((a, b) => (cnt[a.id] - cnt[b.id]) || (settings.dist === 'priority' ? a.priority - b.priority : 0));
    return cands[0].id;
  }
  function setD(day, pid) {
    assign[day] = { ch: isOffFn(day) ? pid : null, b: pid, d: pid };
    cnt[pid]++; lastDuty = pid;
  }

  let dd = 1;
  while (dd <= N) {
    if (assign[dd]) { dd++; continue; }
    if (dow(year, month, dd) === 5) {
      const bl = [dd]; let x = dd + 1;
      while (x <= N && isOffFn(x)) { bl.push(x); x++; }
      const pid = pick(bl, lastWeekHolder); bl.forEach((b) => setD(b, pid));
      lastWeekHolder = pid; dd = x;
    } else if (isOffFn(dd)) {
      const bl2 = [dd]; let x2 = dd + 1;
      while (x2 <= N && isOffFn(x2)) { bl2.push(x2); x2++; }
      const pid2 = pick(bl2); bl2.forEach((b) => setD(b, pid2)); dd = x2;
    } else {
      setD(dd, pick([dd])); dd++;
    }
  }

  /* Clinic (น) — shiftDisabled (ค่า dis* ประกาศไว้ด้านบนก่อน canDuty) */
  if (disCH || disB || disD) {
    for (let d3 = 1; d3 <= N; d3++) {
      if (!assign[d3]) continue;
      if (disCH) assign[d3].ch = null;
      if (disB) assign[d3].b = null;
      if (disD) assign[d3].d = null;
    }
  }

  const cp = people.filter((p) => {
    if (!dutyOK(p)) return false;
    return !includedClinicIds || includedClinicIds.indexOf(p.id) > -1;
  });
  const cc = {}; cp.forEach((p) => { cc[p.id] = 0; });
  let lastC = null;
  const laPool = people.filter((p) => p.role === 'LA' && p.active !== false);
  const laClinicCnt = {}; laPool.forEach((p) => { laClinicCnt[p.id] = 0; });

  for (let day = 1; day <= N; day++) {
    if (!isClin(year, month, day, holidays)) continue;
    if (!disMT) {
      const prevD = assign[day - 1] ? assign[day - 1].d : null;
      const todD = assign[day] ? assign[day].d : null;
      /* วันคลินิกเป็นวันทำการเสมอ (พ/พฤ/อังคารที่ n) — คนที่ตั้งค่าไม่ขึ้นเวรวันทำการจึงไม่ถูกจัดคลินิกด้วย */
      const cands = cp.filter((p) => !avNo(availability, p.id, day, month, year, 'noN') && dayTypeAllows(p.id, [day]));
      let cands2 = cands.filter((p) => p.id !== prevD);
      if (!cands2.length) cands2 = cands;
      cands2.sort((a, b) => (cc[a.id] - cc[b.id]) ||
        ((a.id === todD ? 1 : 0) - (b.id === todD ? 1 : 0)) ||
        ((a.id === lastC ? 1 : 0) - (b.id === lastC ? 1 : 0)) ||
        (a.priority - b.priority));
      if (cands2.length) { const pidC = cands2[0].id; cc[pidC]++; lastC = pidC; clinicMt[day] = pidC; }
    }
    if (!disLA) {
      if (settings.clinicLa === '' || settings.clinicLa === undefined || settings.clinicLa === null) {
        // no LA assistant configured
      } else if (settings.clinicLa === 'auto') {
        const laCands = laPool.filter((p) => {
          if (avNo(availability, p.id, day, month, year, 'noN')) return false;
          if (laB[day] === p.id) return false;
          return true;
        });
        if (laCands.length) {
          laCands.sort((a, b) => (laClinicCnt[a.id] - laClinicCnt[b.id]) || (a.priority - b.priority));
          const chosen = laCands[0].id;
          clinicLa[day] = chosen;
          laClinicCnt[chosen]++;
        }
      } else {
        const lp = byId(people, settings.clinicLa);
        if (lp && lp.active && !avNo(availability, settings.clinicLa, day, month, year, 'noN')) clinicLa[day] = settings.clinicLa;
      }
    }
  }

  /* LA บ1 — สลับอัตโนมัติทุกเดือน โดยอ่านจาก b1 จริงเดือนก่อนเท่านั้น (ป้องกัน trailInfo เก่าหรือ generate ทดสอบมีผล) */
  let prevEffectiveLaB = null;
  const prevB1All = prevMonthRows.filter((r) => r.shiftType === 'b1');
  if (prevB1All.length > 0) {
    /* เดือนก่อนมี b1 จริง: อ่าน laB จาก trailInfo หรือตรวจจาก จ/อ */
    if (prevTrail && prevTrail.laB) {
      prevEffectiveLaB = prevTrail.laB;
    } else {
      const prevN2 = dim(prevY, prevM);
      for (let pd = 1; pd <= prevN2 && !prevEffectiveLaB; pd++) {
        const w2 = dow(prevY, prevM, pd);
        if (w2 === 1 || w2 === 2) {
          const b1row = prevB1All.find((r) => r.day === pd);
          if (b1row && b1row.pid === settings.laA) prevEffectiveLaB = 'A';
          else if (b1row && b1row.pid === settings.laB2) prevEffectiveLaB = 'B';
        }
      }
    }
  }
  /* ถ้าไม่มี b1 เดือนก่อน → เดือนแรก ใช้ settings.laB เป็น base */
  const effectiveLaB = prevEffectiveLaB ? (prevEffectiveLaB === 'A' ? 'B' : 'A') : (settings.laB === 'A' ? 'A' : 'B');
  const laMonPer = effectiveLaB === 'A' ? settings.laA : settings.laB2;
  const laWedPer = effectiveLaB === 'A' ? settings.laB2 : settings.laA;
  if (!disB1) {
    for (let day2 = 1; day2 <= N; day2++) {
      const w = dow(year, month, day2);
      if (isOffFn(day2) || w === 5) continue;
      const la = (w === 1 || w === 2) ? laMonPer : (w === 3 || w === 4) ? laWedPer : null;
      const laPerson = la ? byId(people, la) : null;
      if (la && laPerson && laPerson.active && !avNo(availability, la, day2, month, year, 'noB1')) laB[day2] = la;
    }
  }

  let overrides = [];
  let trailInfo = computeTrailInfo(N, assign, isOffFn);
  trailInfo.laB = effectiveLaB;
  trailInfo.lastWeekHolder = lastWeekHolder;

  /* ตรวจ balance ของ crossLock */
  const crossLockedPid = prevTrail ? prevTrail.lastPid : null;
  if (crossLockedPid && Object.keys(crossLock).length > 0) {
    const tol2 = 650;
    const calcM2 = (pid) => {
      let m = 0;
      for (let d4 = 1; d4 <= N; d4++) {
        const a = assign[d4] || {};
        if (isOffFn(d4) && a.ch === pid) m += rateFor(rateOvr, rates, byId(people, pid), 'ch', d4);
        if (a.b === pid) m += rateFor(rateOvr, rates, byId(people, pid), 'b', d4);
        if (clinicMt[d4] === pid) m += rateFor(rateOvr, rates, byId(people, pid), 'n', d4);
      }
      return m;
    };
    const moneys2 = pool.map((p) => ({ p, m: calcM2(p.id) }));
    const avg2 = moneys2.reduce((s, x) => s + x.m, 0) / (moneys2.length || 1);
    const lockedMoney = moneys2.filter((x) => x.p.id === crossLockedPid)[0];
    if (lockedMoney && Math.abs(lockedMoney.m - avg2) > tol2 * 2) {
      const crossDays = Object.keys(crossLock).map(Number).sort((a, b) => a - b);
      crossDays.forEach((dx) => {
        let cands3 = pool.filter((p) => canDuty(p.id, [dx]) && p.id !== crossLockedPid);
        if (!cands3.length) cands3 = pool.filter((p) => p.id !== crossLockedPid);
        if (!cands3.length) cands3 = pool.slice();
        cands3.sort((a, b) => calcM2(a.id) - calcM2(b.id));
        const newPid = cands3[0].id;
        assign[dx] = { ch: isOffFn(dx) ? newPid : null, b: newPid, d: newPid };
        overrides.push({
          day: dx, type: 'cross-month-unlock', from: crossLockedPid, to: newPid, shift: 'b',
          shiftLabel: 'ปล่อย lock ข้ามเดือน (ไม่สมดุล)',
          reason: 'Cross-month lock ทำให้ไม่สมดุลเกิน tolerance',
          time: new Date().toISOString(), aff: [crossLockedPid, newPid]
        });
      });
      trailInfo = { lastPid: null, trailingCount: 0, lastDow: dow(year, month, N), lastDay: N };
    }
  }

  /* POST-BALANCE PASS (tol=650, maxPass=12) */
  const postPassLog = runPostBalancePass(pool, assign, clinicMt, N, isOffFn, maxC, rateOvr, rates, people, year, month);

  /* RULE VIOLATION CHECKER */
  const ruleViolations = checkRuleViolations(pool, assign, clinicMt, N, maxC, year, month, holidays, people);

  await dataService.saveScheduleAssignments(year, month, flattenAssignments(assign, clinicMt, clinicLa, laB, N), 'draft');
  await dataService.finalizeGenerateWrites(year, month, trailInfo, ruleViolations, overrides.concat(postPassLog));

  /* assign[0] = d ข้ามเดือน — ให้ cellToks วันที่ 1 แสดง "ด" ได้ (ไม่บันทึก DB) */
  if (prevLastDayPid && !disD) {
    const cp2 = byId(people, prevLastDayPid);
    if (cp2 && cp2.active !== false) assign[0] = { ch: null, b: null, d: prevLastDayPid };
  }

  return {
    year, month, status: 'draft',
    assign, clinicMt, clinicLa, laB, N,
    postBalanceSwaps: postPassLog.length, ruleViolations
  };
}

function computeTrailInfo(N, assign, isOffFn) {
  let trailingCount = 0, lastPid = null, d = N;
  while (d >= 1) {
    if (!isOffFn(d)) break;
    const pid = assign[d] ? assign[d].b : null;
    if (!pid) break;
    if (lastPid === null) lastPid = pid;
    if (pid !== lastPid) break;
    trailingCount++; d--;
  }
  const lastDayPid = assign[N] ? assign[N].d : null;
  return { lastPid, trailingCount, lastDay: N, lastDayPid, laB: null };
}

function runPostBalancePass(pool, assign, clinicMt, N, isOffFn, maxC, rateOvr, rates, people, year, month) {
  const tol = 650, maxPass = 12; const postPassLog = [];
  const calcMoney = (pid) => {
    let m = 0; const person = byId(people, pid);
    for (let d = 1; d <= N; d++) {
      const a = assign[d] || {};
      if (isOffFn(d) && a.ch === pid) m += rateFor(rateOvr, rates, person, 'ch', d);
      if (a.b === pid) m += rateFor(rateOvr, rates, person, 'b', d);
      if (clinicMt[d] === pid) m += rateFor(rateOvr, rates, person, 'n', d);
    }
    return m;
  };
  let recentlyReceived = {};
  for (let pass = 0; pass < maxPass; pass++) {
    const moneys = pool.map((p) => ({ p, m: calcMoney(p.id) }));
    const avg = moneys.reduce((s, x) => s + x.m, 0) / (moneys.length || 1);
    moneys.forEach((x) => { x.diff = x.m - avg; });
    const overList = moneys.filter((x) => x.diff >= tol && !recentlyReceived[x.p.id]).sort((a, b) => b.diff - a.diff);
    if (!overList.length) break;
    const ov = overList[0];
    const underList = moneys.filter((x) => x.p.id !== ov.p.id && !recentlyReceived[x.p.id]).sort((a, b) => a.diff - b.diff);
    if (!underList.length) { recentlyReceived = {}; continue; }
    const un = underList[0];
    let swapped = false;
    const ts = new Date().toISOString();
    /* วันที่ขึ้นเวรได้รายบุคคลของผู้รับ (un) — กันตัวปรับสมดุลย้ายเวรไปให้คนที่ตั้งค่าไม่รับกลุ่มวันนั้น
       (tier วันหยุดต้องรับ weekend ได้, tier วันทำการต้องรับ weekday ได้) */
    const unWeekendOK = dayTypeAllowsPerson(un.p, true);
    const unWeekdayOK = dayTypeAllowsPerson(un.p, false);

    const checkConsec = (uid, d) => {
      let nc = 1, x = d - 1;
      while (x >= 1 && assign[x] && assign[x].b === uid) { nc++; x--; }
      x = d + 1;
      while (x <= N && assign[x] && assign[x].b === uid) { nc++; x++; }
      return nc <= maxC;
    };
    /* d เป็นส่วนหนึ่งของ Fri-block (ศุกร์ + วันหยุดต่อเนื่อง เช่น ส-อา) หรือไม่ — ห้าม swap วันเดียว
       ในบล็อคนี้ เพราะจะทำให้ศุกร์แยกคนกับ ส-อา ที่ตามมา ถ้า backward-walk ชนวันที่ 1 (x<1) ให้เช็ค
       วันที่ 0 ต่อ — Date(year,month,0) โรลโอเวอร์ไปวันสุดท้ายของเดือนก่อนหน้าอัตโนมัติ ทำให้ตรวจจับ
       Fri-block ที่ลากข้ามมาจากศุกร์ท้ายเดือนก่อน (เดือนนี้เริ่มด้วย ส-อา ต่อเนื่อง) ได้ด้วย */
    const inFriBlock = (d) => {
      if (dow(year, month, d) === 5) return true;
      if (!isOffFn(d)) return false;
      let x = d;
      while (x >= 1 && isOffFn(x)) x--;
      if (x >= 1) return dow(year, month, x) === 5;
      return dow(year, month, 0) === 5;
    };

    for (let d1 = 1; d1 <= N && !swapped && unWeekendOK; d1++) {
      const a1 = assign[d1] || {};
      if (!isOffFn(d1)) continue;
      if (inFriBlock(d1)) continue;
      if (a1.ch !== ov.p.id || a1.b !== ov.p.id) continue;
      if (!checkConsec(un.p.id, d1)) continue;
      assign[d1].ch = un.p.id; assign[d1].b = un.p.id; assign[d1].d = un.p.id;
      postPassLog.push({ day: d1, type: 'balance-swap', from: ov.p.id, to: un.p.id, shift: 'ch', shiftLabel: 'ช+บ+ด (วันหยุด)', time: ts, aff: [ov.p.id, un.p.id] });
      swapped = true;
    }
    for (let d2 = 1; d2 <= N && !swapped && unWeekdayOK; d2++) {
      const a2 = assign[d2] || {};
      if (isOffFn(d2)) continue;
      if (inFriBlock(d2)) continue;
      if (a2.b !== ov.p.id) continue;
      if (!checkConsec(un.p.id, d2)) continue;
      assign[d2].b = un.p.id; assign[d2].d = un.p.id;
      postPassLog.push({ day: d2, type: 'balance-swap', from: ov.p.id, to: un.p.id, shift: 'b', shiftLabel: 'บ+ด (วันธรรมดา)', time: ts, aff: [ov.p.id, un.p.id] });
      swapped = true;
    }
    for (let d5 = 1; d5 <= N && !swapped && unWeekdayOK; d5++) {
      const a5 = assign[d5] || {};
      if (isOffFn(d5)) continue;
      if (inFriBlock(d5)) continue; // Fri block: b ต้องเท่ากับ d เสมอ ห้าม swap แยกวัน
      if (a5.b !== ov.p.id) continue;
      if (!checkConsec(un.p.id, d5)) continue;
      assign[d5].b = un.p.id;
      postPassLog.push({ day: d5, type: 'balance-swap', from: ov.p.id, to: un.p.id, shift: 'b', shiftLabel: 'บ อย่างเดียว (ด ยังคงเดิม)', time: ts, aff: [ov.p.id, un.p.id] });
      swapped = true;
    }

    if (swapped) recentlyReceived[un.p.id] = true;
    else break;
  }
  return postPassLog;
}

function checkRuleViolations(pool, assign, clinicMt, N, maxC, year, month, holidays, people) {
  const violations = [];
  pool.forEach((p) => {
    let run = 0, runStart = 1;
    for (let d = 1; d <= N + 1; d++) {
      const hasB = assign[d] && assign[d].b === p.id;
      if (hasB) { if (run === 0) runStart = d; run++; }
      else {
        if (run > maxC) {
          violations.push({
            type: 'maxC', pid: p.id, name: p.short,
            msg: p.short + ' ขึ้นเวรติดต่อกัน ' + run + ' วัน (วันที่ ' + runStart + '-' + (d - 1) + ') เกิน maxC=' + maxC,
            days: Array.from({ length: run }, (_, i) => runStart + i),
            severity: 'warn'
          });
        }
        run = 0;
      }
    }
  });
  /* ชบดติดกัน 2 อาทิตย์: ตรวจ 14+ วันเวรบ่าย/ดึกติดต่อกัน */
  pool.forEach((p) => {
    let run = 0, runStart = 1;
    for (let d = 1; d <= N + 1; d++) {
      const hasB = assign[d] && assign[d].b === p.id;
      if (hasB) { if (run === 0) runStart = d; run++; }
      else {
        if (run >= 14) {
          violations.push({
            type: 'consec_week', pid: p.id, name: (byId(people, p.id) || p).short,
            msg: (byId(people, p.id) || p).short + ' ขึ้นเวรชบดติดต่อกัน 2 สัปดาห์ (วันที่ ' + runStart + '-' + (runStart + run - 1) + ') รวม ' + run + ' วัน',
            days: Array.from({ length: run }, (_, i) => runStart + i),
            severity: 'warn'
          });
        }
        run = 0;
      }
     }
  });
  for (let d2 = 2; d2 <= N; d2++) {
    if (!isClin(year, month, d2, holidays)) continue;
    const prevD = assign[d2 - 1] ? assign[d2 - 1].d : null;
    const clinD = clinicMt[d2];
    if (prevD && clinD && prevD === clinD) {
      violations.push({
        type: 'd_n_overlap', pid: prevD, name: (byId(people, prevD) || {}).short || prevD,
        msg: ((byId(people, prevD) || {}).short || prevD) + ' มีเวร ด (คืนที่ ' + (d2 - 1) + ') ซ้อนกับ น คลินิก (วันที่ ' + d2 + ') — พักไม่เพียงพอ',
        days: [d2 - 1, d2], severity: 'warn'
      });
    }
  }
  const dowLabel = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
  for (let d3 = 1; d3 <= N; d3++) {
    if (dow(year, month, d3) !== 5) continue;
    const friPid = assign[d3] ? assign[d3].b : null;
    if (!friPid) continue;
    let x = d3 + 1; const offDays = [d3];
    while (x <= N && isOff(year, month, x, holidays)) {
      const pid = (assign[x] && (assign[x].b || assign[x].ch));
      if (pid && pid !== friPid) {
        violations.push({
          type: 'fri_block_split', pid: friPid, name: (byId(people, friPid) || {}).short || friPid,
          msg: 'วันที่ ' + d3 + '(ศ)-' + x + '(' + dowLabel[dow(year, month, x)] + ') ไม่ใช่คนเดียวกัน',
          days: offDays.concat([x]), severity: 'info'
        });
        break;
      }
      offDays.push(x); x++;
    }
  }
  return violations;
}

function flattenAssignments(assign, clinicMt, clinicLa, laB, N) {
  const rows = [];
  for (let d = 1; d <= N; d++) {
    const a = assign[d] || {};
    if (a.ch) rows.push({ day: d, shiftType: 'ch', pid: a.ch });
    if (a.b) rows.push({ day: d, shiftType: 'b', pid: a.b });
    if (a.d) rows.push({ day: d, shiftType: 'd', pid: a.d });
    if (clinicMt[d]) rows.push({ day: d, shiftType: 'n_mt', pid: clinicMt[d] });
    if (clinicLa[d]) rows.push({ day: d, shiftType: 'n_la', pid: clinicLa[d] });
    if (laB[d]) rows.push({ day: d, shiftType: 'b1', pid: laB[d] });
  }
  return rows;
}

/** ตั้งแต่รองรับหลายคนต่อ 1 เวร/1 วัน (ผ่าน override) — ch/b/d และ clinicMt/clinicLa/laB
 *  เก็บเป็น array ของ pid แทนค่าเดียว (rows ที่ day+shiftType ซ้ำกันคือหลายคนอยู่เวรเดียวกัน) */
function unflattenAssignments(rows, N) {
  const assign = {}, clinicMt = {}, clinicLa = {}, laB = {}, n1 = {};
  for (let d = 1; d <= N; d++) assign[d] = { ch: [], b: [], d: [] };
  rows.forEach((r) => {
    if (!r.pid) return;
    if (r.shiftType === 'ch') assign[r.day].ch.push(r.pid);
    else if (r.shiftType === 'b') assign[r.day].b.push(r.pid);
    else if (r.shiftType === 'd') assign[r.day].d.push(r.pid);
    else if (r.shiftType === 'n_mt') (clinicMt[r.day] = clinicMt[r.day] || []).push(r.pid);
    else if (r.shiftType === 'n_la') (clinicLa[r.day] = clinicLa[r.day] || []).push(r.pid);
    else if (r.shiftType === 'b1') (laB[r.day] = laB[r.day] || []).push(r.pid);
    else if (r.shiftType === 'n1') (n1[r.day] = n1[r.day] || []).push(r.pid);
  });
  return { assign, clinicMt, clinicLa, laB, n1, N };
}

/* ============================================================
 * saveSchedule(year, month, assignments, status)
 * ============================================================ */
async function saveSchedule(year, month, assignments, status) {
  await dataService.saveScheduleAssignments(year, month, assignments, status || 'draft');
  return { year, month, status: status || 'draft', count: assignments.length };
}

/* createBlankSchedule(year, month) — ตารางเปล่าสำหรับจัดเวรเองผ่าน override
   เขียน sentinel row 1 แถว (shiftType 'blank' — unflattenAssignments ไม่รู้จัก จึงไม่กระทบ grid/รายงาน)
   เพื่อให้เดือนนับเป็น 'draft' + trailInfo กลาง ๆ กันเดือนถัดไปอ่านค่าค้าง */
async function createBlankSchedule(year, month) {
  const N = dim(year, month);
  await dataService.clearSchedule(year, month);
  await dataService.saveScheduleAssignments(year, month, [{ day: 0, shiftType: 'blank', pid: '' }], 'draft');
  await dataService.finalizeGenerateWrites(year, month,
    { lastPid: null, trailingCount: 0, lastDow: dow(year, month, N), lastDay: N, lastDayPid: null, laB: null }, [], []);
  return { year, month, status: 'draft', blank: true };
}

/* checkPublishCoverage(year, month) — ก่อนเผยแพร่: ตรวจว่าทุกวันมีคนขึ้นเวรครบตามบทบาทของแต่ละเวรไหม
   ช/บ/ด/น(MT) ต้องเป็น MT/HT · น(LA) และ บ1 ต้องเป็น LA · เวรที่ปิดใช้งาน (shiftOff / shiftDisabled รายเดือน) ไม่นับ
   คืน { issues:[{ day, dowLabel, missing:[ข้อความ] }] } — ว่าง = ครบ */
async function checkPublishCoverage(year, month) {
  const N = dim(year, month);
  let prevM = month - 1, prevY = year;
  if (prevM < 0) { prevM = 11; prevY--; }
  const [rows, prevRows, prevTrail, people, settings, holidays] = await Promise.all([
    dataService.getScheduleAssignments(year, month),
    dataService.getScheduleAssignments(prevY, prevM),
    dataService.getTrailInfo(prevY, prevM),
    dataService.getPeople(),
    dataService.getSettings(),
    dataService.getHolidays(year, month)
  ]);
  const real = rows.filter((r) => r.day >= 1 && r.pid);
  if (!real.length) return { issues: [{ day: 0, dowLabel: '', missing: ['ยังไม่มีเวรในตารางเดือนนี้'] }] };

  const shiftDisabled = settings.shiftDisabled || {};
  const shiftOff = Array.isArray(settings.shiftOff) ? settings.shiftOff : [];
  const mn1 = month + 1;
  const offK = (k, mk) => shiftOff.indexOf(k) > -1 || (shiftDisabled[mk || k] || []).indexOf(mn1) > -1;
  const disCH = offK('ch'), disB = offK('b'), disD = offK('d'), disB1 = offK('b1');
  const disMT = offK('n', 'n_mt'), disLA = offK('n', 'n_la');
  const clinicLaOn = !!settings.clinicLa && settings.clinicLa !== 'no';
  const hasB1 = real.some((r) => r.shiftType === 'b1');

  const roleLbl = (r) => ((settings.roleLabels || {})[r] || '').trim() || r;
  const mtLbl = roleLbl('MT') === roleLbl('HT') ? roleLbl('MT') : roleLbl('MT') + '/' + roleLbl('HT');
  const laLbl = roleLbl('LA');
  const roleOfPid = {};
  people.forEach((p) => { if (p.active !== false) roleOfPid[p.id] = p.role; }); /* คนที่ปิดใช้งานแล้วไม่แสดงในตาราง จึงไม่นับว่าอยู่เวร */
  const isMT = (pid) => roleOfPid[pid] === 'MT' || roleOfPid[pid] === 'HT';
  const isLA = (pid) => roleOfPid[pid] === 'LA';

  const has = {};
  real.forEach((r) => { (has[r.day + '|' + r.shiftType] = has[r.day + '|' + r.shiftType] || []).push(r.pid); });
  const filled = (d, type, roleFn) => (has[d + '|' + type] || []).some(roleFn);

  const prevReal = prevRows.filter((r) => r.day >= 1 && r.pid);
  const prevN = dim(prevY, prevM);
  const prevLast = (type) => prevReal.filter((r) => r.day === prevN && r.shiftType === type).map((r) => r.pid);
  const carryPids = prevLast('b').length ? prevLast('b') : prevLast('d');
  if (!carryPids.length && prevTrail && prevTrail.lastDayPid) carryPids.push(prevTrail.lastDayPid);
  const carryKnown = prevReal.length > 0;
  const carryFilled = carryPids.some(isMT);

  const dowLabels = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
  const issues = [];
  for (let d = 1; d <= N; d++) {
    const off = isOff(year, month, d, holidays);
    const w = dow(year, month, d);
    const missing = [];
    if (off && !disCH && !filled(d, 'ch', isMT)) missing.push('เวรเช้า (ช) ขาด ' + mtLbl);
    if (!disB && !filled(d, 'b', isMT)) missing.push('เวรบ่าย (บ) ขาด ' + mtLbl);
    /* ด (on call 00-08) แสดงในช่องวัน d เป็นของ assign[d-1].d — ด ของวันสุดท้ายไปแสดงเดือนถัดไป จึงไม่นับเป็นของเดือนนี้
       ช่องวันที่ 1 ใช้ ด ที่ยกยอดจากเดือนก่อน (อ่านจาก บ/ด วันสุดท้ายเหมือนหน้าตาราง) — เช็คเมื่อเดือนก่อนมีตารางเท่านั้น */
    if (!disD && (d > 1 ? !filled(d - 1, 'd', isMT) : (carryKnown && !carryFilled))) missing.push('เวรดึก (ด) ขาด ' + mtLbl);
    if (isClin(year, month, d, holidays)) {
      if (!disMT && !filled(d, 'n_mt', isMT)) missing.push('เวรคลินิก (น) ขาด ' + mtLbl);
      if (!disLA && clinicLaOn && !filled(d, 'n_la', isLA)) missing.push('เวรคลินิก (น) ขาด ' + laLbl);
    }
    if (!disB1 && hasB1 && !off && w >= 1 && w <= 4 && !filled(d, 'b1', isLA)) missing.push('เวรเสริมบ่าย (บ1) ขาด ' + laLbl);
    if (missing.length) issues.push({ day: d, dowLabel: dowLabels[w], missing });
  }
  return { issues };
}

/* publishSchedule(year, month, force) — ถ้ามีวันที่เวรไม่ครบตามบทบาทและไม่ได้ force
   จะไม่เผยแพร่ แต่คืน status 'incomplete' พร้อมรายการให้หน้าเว็บถามยืนยันก่อน */
async function publishSchedule(year, month, force) {
  if (!force) {
    const { issues } = await checkPublishCoverage(year, month);
    if (issues.length) return { year, month, status: 'incomplete', issues };
  }
  await dataService.setScheduleStatus(year, month, 'published');
  return { year, month, status: 'published' };
}

/* ============================================================
 * loadCalendar(year, month)
 * ============================================================ */
async function loadCalendar(year, month) {
  const N = dim(year, month);
  const rows = await dataService.getScheduleAssignments(year, month);
  const status = rows.length ? rows[0].status : 'none';
  const unflat = unflattenAssignments(rows, N);

  /* assign[0] = d ข้ามเดือน — ให้ cellToks วันที่ 1 แสดง "ด" (ไม่บันทึก DB)
     เผื่อหลายคนอยู่เวร ด วันสุดท้ายของเดือนก่อนพร้อมกันได้ (ผ่าน override) */
  const prevLastDayPidsForLoad = await (async () => {
    let prevM2 = month - 1, prevY2 = year;
    if (prevM2 < 0) { prevM2 = 11; prevY2--; }
    /* อ่านจาก schedule จริงเดือนก่อนก่อน — สะท้อนการสลับเวร/override วันสุดท้ายหลังสร้างตาราง
       (trailInfo.lastDayPid ค้างค่าตอน generate จึงใช้เป็น fallback เท่านั้น) */
    const pr = await dataService.getScheduleAssignments(prevY2, prevM2);
    if (pr.length) {
      const pN = dim(prevY2, prevM2);
      const pu = unflattenAssignments(pr, pN);
      const lastDay = pu.assign[pN] || {};
      /* ด ที่ยกยอดข้ามเดือน = คนที่อยู่เวร บ วันสุดท้าย (บ 16-00 ต่อเนื่องเป็น ด 00-08 คืนนั้น)
         อ่านจาก b ก่อน เพื่อให้ตามการสลับเวร บ วันสุดท้ายหลังสร้างตาราง แล้วค่อย fallback ไป d */
      if (lastDay.b && lastDay.b.length) return lastDay.b;
      if (lastDay.d && lastDay.d.length) return lastDay.d;
    }
    const pt = await dataService.getTrailInfo(prevY2, prevM2);
    if (pt && pt.lastDayPid) return [pt.lastDayPid];
    return [];
  })();
  if (prevLastDayPidsForLoad.length) {
    const people2 = await dataService.getPeople();
    const activePrevLDP = prevLastDayPidsForLoad.filter((pid) => { const cp3 = byId(people2, pid); return cp3 && cp3.active !== false; });
    if (activePrevLDP.length) unflat.assign[0] = { ch: [], b: [], d: activePrevLDP };
  }

  return {
    year, month, N, status,
    assign: unflat.assign, clinicMt: unflat.clinicMt, clinicLa: unflat.clinicLa, laB: unflat.laB, n1: unflat.n1,
    holidays: await dataService.getHolidays(year, month),
    ruleViolations: await dataService.getRuleViolations(year, month),
    overrides: await dataService.getOverrides(year, month),
    oncall: await dataService.getOnCallRecords(year, month),
    people: await dataService.getActivePeople(),
    /* เวลาปฏิบัติงานที่ตั้งไว้ (ตั้งค่า > เวลาปฏิบัติงานแต่ละเวร) — ส่งมากับ calendar เพื่อให้
       หน้าตารางเวรแสดง legend/การ์ดพิมพ์ตามเวลาจริงได้โดยไม่ต้องยิงขอ settings อีกรอบ */
    shiftTimes: (await dataService.getSettings()).shiftTimes || {},
    shiftOff: (await dataService.getSettings()).shiftOff || []
  };
}

/* ============================================================
 * calculateWorkload(year, month) — ported 1:1 from collectPay()
 * ============================================================ */
async function calculateWorkload(year, month) {
  const people = await dataService.getActivePeople();
  const N = dim(year, month);
  const scheduleRows = await dataService.getScheduleAssignments(year, month);
  const unflat = unflattenAssignments(scheduleRows, N);
  const holidays = await dataService.getHolidays(year, month);
  const oncall = await dataService.getOnCallRecords(year, month);
  const payAdjRows = await dataService.getPayAdjustments(year, month);

  const r = {};
  people.forEach((p) => { r[p.id] = { ch: [], b: [], b1: [], n: [], n1: [], d: [], d0: [], d1: [] }; });

  for (let d = 1; d <= N; d++) {
    const a = unflat.assign[d];
    if (a) {
      if (isOff(year, month, d, holidays)) (a.ch || []).forEach((pid) => { if (r[pid]) r[pid].ch.push(d); });
      (a.b || []).forEach((pid) => { if (r[pid]) r[pid].b.push(d); });
    }
    (unflat.laB[d] || []).forEach((pid) => { if (r[pid]) r[pid].b1.push(d); });
    (unflat.clinicMt[d] || []).forEach((pid) => { if (r[pid]) r[pid].n.push(d); });
    (unflat.clinicLa[d] || []).forEach((pid) => { if (r[pid]) r[pid].n.push(d); });
    (unflat.n1[d] || []).forEach((pid) => { if (r[pid]) r[pid].n1.push(d); });
  }
  oncall.forEach((o) => {
    const dt = new Date(o.date);
    const day = (dt.getFullYear() === ceY(year) && dt.getMonth() === month) ? dt.getDate() : null;
    if (!day || !r[o.pid]) return;
    if (r[o.pid].d.indexOf(day) === -1) r[o.pid].d.push(day);
    const period = onCallPeriod(o.time);
    if (r[o.pid][period].indexOf(day) === -1) r[o.pid][period].push(day);
  });
  payAdjRows.forEach((adj) => {
    if (r[adj.pid]) {
      Object.keys(adj).forEach((sh) => {
        if (['ch', 'b', 'b1', 'n', 'n1', 'd', 'd0', 'd1'].indexOf(sh) > -1) r[adj.pid][sh] = adj[sh];
      });
    }
  });

  const rateOvr = await dataService.getRateOverrides();
  const rates = await dataService.getRates();
  const money = {};
  people.forEach((p) => {
    let m = 0;
    r[p.id].ch.forEach((day) => { m += rateFor(rateOvr, rates, p, 'ch', day); });
    r[p.id].b.forEach((day) => { m += rateFor(rateOvr, rates, p, 'b', day); });
    r[p.id].b1.forEach((day) => { m += rateFor(rateOvr, rates, p, 'b1', day); });
    r[p.id].n.forEach((day) => { m += rateFor(rateOvr, rates, p, 'n', day); });
    r[p.id].n1.forEach((day) => { m += rateFor(rateOvr, rates, p, 'n1', day); });
    r[p.id].d0.forEach((day) => { m += rateFor(rateOvr, rates, p, 'd0', day); });
    r[p.id].d1.forEach((day) => { m += rateFor(rateOvr, rates, p, 'd1', day); });
    money[p.id] = m;
  });

  return { byPerson: r, money, people };
}

/* ============================================================
 * calculateBalance(year, month, tolerance)
 * ============================================================ */
async function calculateBalance(year, month, tolerance) {
  const tol = +tolerance || 650;
  const wl = await calculateWorkload(year, month);
  const rateOvr = await dataService.getRateOverrides();
  const rates = await dataService.getRates();
  const scheduleRows = await dataService.getScheduleAssignments(year, month);
  const hasSchedule = scheduleRows.length > 0;
  const overrides = await dataService.getOverrides(year, month);
  const ruleViolations = await dataService.getRuleViolations(year, month);
  const trailInfo = await dataService.getTrailInfo(year, month);

  const people = wl.people.filter((p) => p.active !== false);
  const stats = people.map((p) => {
    const shifts = wl.byPerson[p.id] || { ch: [], b: [], b1: [], n: [], d: [] };
    return { p, role: p.role || 'MT', rg: (p.role === 'HT' || p.role === 'MT') ? 'MT' : 'LA', money: wl.money[p.id] || 0, shifts };
  }).sort((a, b) => (a.p.priority || 99) - (b.p.priority || 99));

  const mtStats = stats.filter((x) => x.rg === 'MT');
  const laStats = stats.filter((x) => x.rg === 'LA');

  function calcGrp(grp) {
    const avg = grp.reduce((s, x) => s + x.money, 0) / (grp.length || 1);
    grp.forEach((x) => { x.diff = x.money - avg; x.avg = avg; });
    return avg;
  }
  const mtAvg = calcGrp(mtStats), laAvg = calcGrp(laStats);
  const unbalMT = mtStats.filter((x) => Math.abs(x.diff) > tol).length;
  const unbalLA = laStats.filter((x) => Math.abs(x.diff) > tol).length;
  const gapMT = mtStats.length > 1 ? Math.max(...mtStats.map((x) => x.money)) - Math.min(...mtStats.map((x) => x.money)) : 0;
  const gapLA = laStats.length > 1 ? Math.max(...laStats.map((x) => x.money)) - Math.min(...laStats.map((x) => x.money)) : 0;

  const availabilityRows = await dataService.getAvailability(year, month);
  const availByPid = {};
  availabilityRows.forEach((a) => { availByPid[a.pid] = (availByPid[a.pid] || 0) + 1; });

  function constraints(over, under) {
    const reasons = [];
    const sameRateGroup = (over.role === 'HT' || over.role === 'MT') === (under.role === 'HT' || under.role === 'MT');
    const underAvail = availByPid[under.p.id] || 0;
    if (underAvail > 0) reasons.push({ ok: false, label: (under.p.short || under.p.name || under.p.id) + ' มีวันลา ' + underAvail + ' วัน' });
    if (sameRateGroup && underAvail === 0) reasons.push({ ok: true, label: 'สลับได้ — อัตราค่าตอบแทนเดียวกัน' });
    return reasons;
  }

  function buildPairs(grp) {
    const over = grp.filter((x) => x.diff > tol).sort((a, b) => b.diff - a.diff);
    const under = grp.filter((x) => x.diff < -tol).sort((a, b) => a.diff - b.diff);
    const pairs = [];
    over.forEach((ov) => {
      under.forEach((un) => {
        if (ov.p.id === un.p.id) return;
        const bs = ov.shifts.b.length > 0 ? 'b' : ov.shifts.ch.length > 0 ? 'ch' : ov.shifts.b1.length > 0 ? 'b1' : 'n';
        const sR = rateFor(rateOvr, rates, ov.p, bs, 1) || 0;
        const uR = rateFor(rateOvr, rates, un.p, bs, 1) || 0;
        const nOv = ov.money - sR, nUn = un.money + uR;
        const curGap = ov.money - un.money;
        const newGap = Math.abs(nOv - nUn);
        const impact = curGap - newGap;
        const reasons = constraints(ov, un);
        const canSwap = reasons.filter((r) => !r.ok).length === 0;
        pairs.push({
          ovId: ov.p.id, ovName: ov.p.short || ov.p.name, ovMoney: ov.money,
          unId: un.p.id, unName: un.p.short || un.p.name, unMoney: un.money,
          reasons, canSwap, bestShift: bs,
          sRate: sR, uRate: uR, newOvM: nOv, newUnM: nUn, impact
        });
      });
    });
    pairs.sort((a, b) => b.impact - a.impact);
    return pairs;
  }

  const swaps = (overrides || []).filter((o) => o.type === 'balance-swap');
  const unlocks = (overrides || []).filter((o) => o.type === 'cross-month-unlock');

  return {
    hasSchedule, tolerance: tol,
    mtStats, laStats, mtAvg, laAvg,
    unbalMT, unbalLA, gapMT, gapLA,
    swapPairsMT: buildPairs(mtStats), swapPairsLA: buildPairs(laStats),
    autoSwaps: swaps, autoUnlocks: unlocks, trailInfo,
    ruleViolations
  };
}

/** Ported from _bpApproveSwap(). */
async function approveBalanceSwap(year, month, ovId, unId, shift) {
  const N = dim(year, month);
  const scheduleRows = await dataService.getScheduleAssignments(year, month);
  const unflat = unflattenAssignments(scheduleRows, N);
  let swapDay = null;

  if (shift === 'b') {
    for (let d1 = N; d1 >= 1; d1--) { if (unflat.assign[d1] && (unflat.assign[d1].b || []).indexOf(ovId) > -1) { swapDay = d1; break; } }
  } else if (shift === 'ch') {
    for (let d2 = N; d2 >= 1; d2--) { if (unflat.assign[d2] && (unflat.assign[d2].ch || []).indexOf(ovId) > -1) { swapDay = d2; break; } }
  } else if (shift === 'b1') {
    for (let d3 = N; d3 >= 1; d3--) { if ((unflat.laB[d3] || []).indexOf(ovId) > -1) { swapDay = d3; break; } }
  } else if (shift === 'n') {
    for (let d4 = N; d4 >= 1; d4--) {
      if ((unflat.clinicMt[d4] || []).indexOf(ovId) > -1 || (unflat.clinicLa[d4] || []).indexOf(ovId) > -1) { swapDay = d4; break; }
    }
  }
  if (!swapDay) throw new Error('ไม่พบวันที่จะสลับ');

  await dataService.removeAssignment(year, month, swapDay, shift, ovId);
  await dataService.addAssignment(year, month, swapDay, shift, unId);
  await dataService.addOverride(year, month, {
    day: swapDay, type: 'balance-swap', shift, from: ovId, to: unId,
    reason: 'สมดุลเวร: ' + ovId + ' → ' + unId
  });
  return { day: swapDay };
}

/** จุดปฏิบัติงานที่ตั้ง rotate:true + rotateWith คู่กัน ให้สลับ assigned กันทุกๆ เดือนคู่/เดือนคี่. */
function rotateStationsForMonth(stations, year, month) {
  const k = year * 12 + month;
  const byIdMap = {}, orig = {};
  const result = (stations || []).map((s) => {
    const copy = Object.assign({}, s, { assigned: (s.assigned || []).slice() });
    byIdMap[copy.id] = copy;
    orig[copy.id] = copy.assigned;
    return copy;
  });
  const done = {};
  result.forEach((s) => {
    if (done[s.id] || !s.rotate || !s.rotateWith || !byIdMap[s.rotateWith]) return;
    /* ตามสาย rotateWith ไปเรื่อยๆ — ถ้าวนกลับมาที่ตัวเองคือวงหมุนเวียน (คู่ = วง 2 จุด, 3 จุดขึ้นไปก็ได้)
       คนประจำจุดหนึ่งย้ายไปจุดที่ตั้ง "สลับกับ" ไว้ ทีละ 1 ก้าวต่อเดือน (วง n จุดครบรอบทุก n เดือน) */
    const order = [s.id];
    let next = byIdMap[s.rotateWith];
    while (next && order.indexOf(next.id) === -1) {
      order.push(next.id);
      next = (next.rotate && next.rotateWith) ? byIdMap[next.rotateWith] : null;
    }
    if (next && next.id === s.id) {
      const n = order.length, steps = k % n;
      order.forEach((id, i) => {
        byIdMap[order[(i + steps) % n]].assigned = orig[id];
        done[id] = true;
      });
    } else if (k % 2 === 1 && !done[s.rotateWith]) {
      /* สายไม่ปิดเป็นวง (จุดปลายทางไม่ได้ตั้งหมุนเวียน) — คงพฤติกรรมเดิม: สลับคู่ทุกเดือนคี่ */
      const partner = byIdMap[s.rotateWith];
      s.assigned = orig[partner.id];
      partner.assigned = orig[s.id];
      done[s.id] = done[partner.id] = true;
    }
  });
  return result;
}

module.exports = {
  generateSchedule,
  createBlankSchedule,
  saveSchedule,
  publishSchedule,
  checkPublishCoverage,
  loadCalendar,
  calculateWorkload,
  calculateBalance,
  approveBalanceSwap,
  rateFor,
  onCallPeriod,
  dim,
  dow,
  isOff,
  isHol,
  isClin,
  rotateStationsForMonth,
  unflattenAssignments
};
