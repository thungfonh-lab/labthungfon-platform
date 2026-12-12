/**
 * ReportService.gs — ported 1:1 from renderRep()/repOT()/repN()/repPay()/
 * repPayPerson()/repShiftSummary()/repTeamOverview()/repOcRec()/sigRow()/
 * bahtText()/exportWord()/exportExcel() (lines ~2694-3151 of source file).
 * Server now returns HTML strings; frontend renders them into #repBody
 * exactly like the original did, and triggers the same Blob-download pattern.
 */

var TH_M = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
var TH_DOW = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
var SHIFT_DEFS = {
  ch: { name: 'เวรเช้า', short: 'ช', color: '#0a4f47', bg: '#d9ebe8' },
  b: { name: 'เวรบ่าย 16-00', short: 'บ', color: '#2f5fa0', bg: '#e7eef8' },
  /* สัญลักษณ์ บ1 → "บ ขีดเส้นใต้" ตามฟีดแบ็ก — short ใช้เฉพาะใน HTML ของรายงาน (chip/หัวตาราง) */
  b1: { name: 'เวรเสริมบ่าย 16-20', short: '<u>บ</u>', color: '#7a4fa0', bg: '#efe7f7' },
  /* ตามฟีดแบ็ก: เลขกำกับเวรคลินิกนอกเวลาอิงเวลาเริ่ม ไม่ใช่ลำดับที่เพิ่มเข้าระบบ — n (07-08, เพิ่มก่อน)
     ชื่อว่า "2" เพราะเริ่มทีหลัง n1 (06-08, เพิ่มทีหลัง) ที่ชื่อว่า "1" เพราะเริ่มก่อน */
  n: { name: 'เวรคลินิกนอกเวลา 2 07-08', short: 'น', color: '#6b4e16', bg: '#ede0c4' },
  /* n1 = เวรคลินิกนอกเวลา 1 (ค่าเริ่มต้น 06.00-08.00 น.) — เวรใหม่แยกจาก n โดยสิ้นเชิง มีเวลา/อัตรา
     ของตัวเอง กำหนดคนขึ้นเวรเองผ่าน Override ในตารางเวรเท่านั้น (ไม่มีการจัดอัตโนมัติ) ตามฟีดแบ็ก —
     สัญลักษณ์ "น ขีดเส้นใต้" ให้เข้าชุดเดียวกับ n แต่แยกแยะได้แบบเดียวกับ บ/บ1 */
  n1: { name: 'เวรคลินิกนอกเวลา 1 06-08', short: '<u>น</u>', color: '#b5541c', bg: '#f8dfc4' },
  d: { name: 'เวรดึก On call (00-08)', short: 'ด', color: '#7a5618', bg: '#f7ecd6' },
  d0: { name: 'เวรดึก On call (00.00-04.00)', short: 'ด', color: '#7a5618', bg: '#f7ecd6' },
  d1: { name: 'เวรดึก On call (04.00-08.00)', short: 'ด', color: '#7a5618', bg: '#f7ecd6' }
};

/* เวลาปฏิบัติงานของแต่ละเวร — ค่าเริ่มต้น ผู้ใช้แก้เองได้ที่ ตั้งค่า > เวลาปฏิบัติงานแต่ละเวร
   (เก็บใน settings.shiftTimes แบบเดียวกับ settings.reportTitles) เวรดึกไม่อยู่ในนี้เพราะ
   แบ่งเป็น 2 ช่วงอัตราตายตัวตามระเบียบ (d0 00.00-04.00 / d1 04.01-08.00) */
var DEFAULT_SHIFT_TIMES = {
  ch: { s: '08.00', e: '16.00' },
  b: { s: '16.00', e: '00.00' },
  b1: { s: '16.00', e: '20.00' },
  n: { s: '07.00', e: '08.00' },
  n1: { s: '06.00', e: '08.00' }
};

var ReportService = (function () {

  function money_(n) { return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2 }); }

  /** เวลาเริ่ม/สิ้นสุดของเวรหนึ่ง จาก settings — fallback เป็นค่าเริ่มต้นทีละฟิลด์
   *  (เผื่อ settings เก็บมาไม่ครบ/ว่าง จะได้ไม่กลายเป็น undefined โผล่บนเอกสาร) */
  function shiftTime_(settings, key) {
    var def = DEFAULT_SHIFT_TIMES[key] || { s: '', e: '' };
    var cfg = ((settings || {}).shiftTimes || {})[key] || {};
    return { s: cfg.s || def.s, e: cfg.e || def.e };
  }

  /** ชื่อเวรพร้อมช่วงเวลาปัจจุบัน เช่น "เวรคลินิกนอกเวลา 07-08" — ใช้แทน SHIFT_DEFS[id].name
   *  ในที่ที่มี settings อยู่ในมือ เพื่อให้ชื่อเวรเปลี่ยนตามเวลาที่ตั้งไว้ */
  function shiftName_(settings, id) {
    var base = (SHIFT_DEFS[id] || {}).name || id;
    if (!DEFAULT_SHIFT_TIMES[id]) return base;
    var t = shiftTime_(settings, id);
    /* ตัดช่วงเวลาเดิมที่ติดมากับชื่อ (เช่น " 07-08", " 16-00") แล้วต่อช่วงเวลาปัจจุบันแทน */
    return base.replace(/\s*\d{2}[.:]?\d{0,2}\s*-\s*\d{2}[.:]?\d{0,2}$/, '') +
      ' ' + t.s.replace('.00', '') + '-' + t.e.replace('.00', '');
  }

  /** Ported from bahtText() (lines 2695-2700). */
  function bahtText_(n) {
    n = Math.round(n);
    if (n === 0) return 'ศูนย์บาทถ้วน';
    var tn = ['', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
    var tp = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน'];
    function g(x) {
      var s = '', st = String(x), L = st.length;
      for (var i = 0; i < L; i++) {
        var dv = +st[i], pos = L - i - 1;
        if (dv === 0) continue;
        if (pos === 1 && dv === 1) s += 'สิบ';
        else if (pos === 1 && dv === 2) s += 'ยี่สิบ';
        else if (pos === 0 && dv === 1 && L > 1) s += 'เอ็ด';
        else s += tn[dv] + tp[pos];
      }
      return s;
    }
    var s = '', m = Math.floor(n / 1e6), rem = n % 1e6;
    if (m) s += g(m) + 'ล้าน';
    if (rem) s += g(rem);
    return s + 'บาทถ้วน';
  }

  function fullN_(p) { return p ? (p.pfx || '') + p.name : ''; }
  function roleOf_(p) { return p.role === 'LA' ? 'LA' : 'MT'; }
  /* จัดลำดับคนให้ MT (รวม HT) อยู่กลุ่มเดียวกัน LA อยู่กลุ่มเดียวกัน แล้วเรียงตาม Priority ในแต่ละกลุ่ม
     ใช้กับ people ต้นทางของทุกรายงาน (repPay_/repTeamOverview_/ฯลฯ) ให้แถวคนในรายงานเรียงลำดับ
     เดียวกับตารางเวรและการ์ดติดต่อ */
  function sortByGroupPriority_(people) {
    return people.slice().sort(function (a, b) {
      var ga = a.role === 'LA' ? 1 : 0, gb = b.role === 'LA' ? 1 : 0;
      return (ga - gb) || ((a.priority || 99) - (b.priority || 99));
    });
  }

  function sigRow_(settings) {
    function block_(name, title) {
      return '<div class="sig"><div>(ลงชื่อ)..................................................</div>' +
        '<div style="margin-top:10px;">(' + name + ')</div><div style="margin-top:6px;">' + title + '</div></div>';
    }
    /* ผู้ลงนามคนที่ 2 ของใบเบิกเงินรวม = ผู้จ่ายเงิน (ตั้งค่า > ผู้ลงนาม) แทนผู้อำนวยการ ตามฟีดแบ็ก */
    return '<div class="sig-row">' + block_(settings.signH, settings.signHT) + block_(settings.signPay, settings.signPayT || 'ผู้จ่ายเงิน') + '</div>';
  }

  function dStr_(d, year, month) {
    return d + ' ' + TH_M[month] + ' ' + year;
  }

  function reportHeader_(settings, year, month) {
    return '<div class="dtitle" id="repTit"></div><div class="dline">' +
      [settings.org, settings.hosp, settings.prov].filter(Boolean).join(' ') + '</div>' +
      '<div class="dline">ประจำเดือน ' + TH_M[month] + ' พ.ศ.' + year + '</div>';
  }

  function titleFor_(settings, kind) { return ((settings.reportTitles || {})[kind]) || REPORT_TITLES[kind] || ''; }

  /** บรรทัดหัวรายงาน ฝังไว้ใน <thead> ของตารางเอง (ไม่ใช่ div แยกนอกตาราง) เพื่อให้เบราว์เซอร์พิมพ์
   *  หัวนี้ซ้ำในหน้าที่ 2 โดยอัตโนมัติเมื่อตารางยาวเกิน 1 แผ่น (display:table-header-group) */
  function reportHeaderRows_(settings, year, month, colspan) {
    var orgLine = [settings.org, settings.hosp, settings.prov].filter(Boolean).join(' ');
    return '<tr class="rt-head-row"><th colspan="' + colspan + '" class="dtitle" id="repTit"></th></tr>' +
      (orgLine ? '<tr class="rt-head-row"><th colspan="' + colspan + '" class="dline">' + orgLine + '</th></tr>' : '') +
      '<tr class="rt-head-row"><th colspan="' + colspan + '" class="dline">ประจำเดือน ' + TH_M[month] + ' พ.ศ.' + year + '</th></tr>';
  }

  var OT_TYPE_LABEL_ = { ch: 'เวรเช้า', b: 'เวรบ่าย' };
  /* ตัดคอลัมน์ "หมายเหตุ" ออกตามฟีดแบ็ก — พื้นที่ที่ว่างยกให้ช่องลายมือชื่อ (.sig-col) แทน (ดู .rep-tbl-sig .sig-col ใน style.html) */
  var SIG_HEAD_ROW_ = '<tr><th>วัน เดือน ปี</th><th>ชื่อ-สกุล</th><th>ตำแหน่ง</th><th>ประเภท</th><th>เวลามา</th><th class="sig-col">ลายมือชื่อ</th><th>เวลากลับ</th><th class="sig-col">ลายมือชื่อ</th></tr>';
  /* table-layout:fixed อ่านความกว้างคอลัมน์จากแถวแรกของตารางเท่านั้น (CSS spec) — แถวแรกในที่นี้คือ
     แถวหัวรายงาน (colspan=8, ไม่มี width ระบุ) ทำให้ทุกคอลัมน์ถูกหารเท่ากันโดยไม่สนใจ % ที่ตั้งไว้ใน CSS
     ต้องระบุความกว้างผ่าน <colgroup><col> แทน ซึ่งมีผลเหนือกว่าทุกแถวเสมอ (% ต้องตรงกับ .rep-tbl-sig th:nth-child ใน style.html) */

  /** Ported from repOT() (2735-2744). */
  function repOT_(workload, year, month, scheduleAssign, N, settings, holidays) {
    var rows = [];
    for (var d = 1; d <= N; d++) {
      var a = scheduleAssign[d];
      if (!a) continue;
      var tCh = shiftTime_(settings, 'ch'), tB = shiftTime_(settings, 'b');
      if (BusinessService.isOff_(year, month, d, holidays || [])) (a.ch || []).forEach(function (pid) { rows.push([d, pid, 'ch', tCh.s, tCh.e]); });
      (a.b || []).forEach(function (pid) { rows.push([d, pid, 'b', tB.s, tB.e]); });
    }
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (row) {
      var p = workload.people.filter(function (x) { return x.id === row[1]; })[0];
      if (!p) return;
      h += '<tr><td class="c">' + dStr_(row[0], year, month) + '</td><td class="l">' + fullN_(p) + '</td><td class="c">' + p.title + '</td>' +
        '<td class="c">' + OT_TYPE_LABEL_[row[2]] + '</td><td class="c">' + row[3] + '</td><td class="sig-col"></td><td class="c">' + row[4] + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /** OT timesheet สำหรับเวร บ1 เวรเสริมบ่าย — รูปแบบจัดวางเดียวกับ repOT_ (otsheet) ทุกอย่าง
   *  ต่างกันแค่ดึงข้อมูลจาก calendar.laB แทน assign.ch/assign.b */
  function repOTB1_(workload, year, month, laB, N, settings) {
    var rows = [];
    for (var d = 1; d <= N; d++) {
      var tB1 = shiftTime_(settings, 'b1');
      (laB[d] || []).forEach(function (pid) { rows.push([d, pid, 'b1', tB1.s, tB1.e]); });
    }
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (row) {
      var p = workload.people.filter(function (x) { return x.id === row[1]; })[0];
      if (!p) return;
      h += '<tr><td class="c">' + dStr_(row[0], year, month) + '</td><td class="l">' + fullN_(p) + '</td><td class="c">' + p.title + '</td>' +
        '<td class="c">เวรบ่าย</td><td class="c">' + row[3] + '</td><td class="sig-col"></td><td class="c">' + row[4] + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /* เหมือน repOTB1_ ทุกอย่าง แต่กรองเหลือแค่บทบาทเดียว (LA หรือ MT) — ปกติเวร บ1 (16.00-20.00) จัดอัตโนมัติ
     ให้เฉพาะ LA (ดู laPool ใน BusinessService.generateSchedule_) แต่ผ่านหน้า Override หัวหน้าใส่ MT
     เข้าเวรนี้ได้เหมือนกัน ใช้ฟังก์ชันเดียวสร้าง 2 รายงานแยกกันคนละแท็บ (otsheetb1la/otsheetb1mt)
     คนละหัวรายงาน/ชื่อรายงานตามปกติ — ไม่ใช่ตารางเดียวใส่ป้ายกลุ่มคั่น (หัวรายงานเพี้ยนไปจากรายงานอื่นตามฟีดแบ็ก) */
  function repOTB1ByRole_(workload, year, month, laB, N, settings, role) {
    var rows = [];
    var tB1 = shiftTime_(settings, 'b1');
    for (var d = 1; d <= N; d++) {
      (laB[d] || []).forEach(function (pid) {
        var p = workload.people.filter(function (x) { return x.id === pid; })[0];
        if (p && roleOf_(p) === role) rows.push([d, p, tB1.s, tB1.e]);
      });
    }
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (row) {
      var d2 = row[0], p = row[1], s = row[2], e = row[3];
      h += '<tr><td class="c">' + dStr_(d2, year, month) + '</td><td class="l">' + fullN_(p) + '</td><td class="c">' + p.title + '</td>' +
        '<td class="c">เวรบ่าย</td><td class="c">' + s + '</td><td class="sig-col"></td><td class="c">' + e + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /** OT timesheet สำหรับเวรดึก (on call) — รูปแบบจัดวางเดียวกับ repOT_ (otsheet) ทุกอย่าง
   *  แยกเป็น 2 ช่วงเวลาตามฟีดแบ็ก: ด (00.00-04.00) และ ด (04.00-08.00) — ดึงจากบันทึก on call จริง
   *  (ไม่ใช่ตารางเวร) นับ 1 แถวต่อคน/วัน/ช่วงเวลา ไม่ซ้ำแม้มีหลาย LAB ในช่วงเดียวกัน */
  function repOTD_(year, month, oncall, people, settings) {
    function ocDayOf(o) {
      var dt = new Date(o.date);
      return (dt.getFullYear() === year - 543 && dt.getMonth() === month) ? dt.getDate() : null;
    }
    var PERIOD_TIME_ = { d0: ['00.00', '04.00'], d1: ['04.01', '08.00'] };
    var PERIOD_LABEL_ = { d0: 'เวรดึก On call', d1: 'เวรดึก On call' };
    var seen = {}, rows = [];
    oncall.forEach(function (o) {
      var d = ocDayOf(o);
      if (!d) return;
      var period = BusinessService.onCallPeriod_(o.time);
      var key = o.pid + '_' + d + '_' + period;
      if (seen[key]) return;
      seen[key] = true;
      rows.push([d, o.pid, period]);
    });
    rows.sort(function (a, b) { return a[0] - b[0]; });
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (row) {
      var p = people.filter(function (x) { return x.id === row[1]; })[0];
      if (!p) return;
      var t = PERIOD_TIME_[row[2]];
      h += '<tr><td class="c">' + dStr_(row[0], year, month) + '</td><td class="l">' + fullN_(p) + '</td><td class="c">' + p.title + '</td>' +
        '<td class="c">' + PERIOD_LABEL_[row[2]] + '</td><td class="c">' + t[0] + '</td><td class="sig-col"></td><td class="c">' + t[1] + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /** Ported from repN() (2745-2751). */
  /* OT timesheet รวม — รวม 3 รายงาน (OT timesheet เวรเช้า-บ่าย + บ1 ทุกบทบาท + เวรดึก On call) เป็นตารางเดียว
     ให้ทุกบทบาทเซ็นชื่อในใบเดียว เรียงตามวันที่ แล้วเวลาเริ่มเวร (เวลาเท่ากันเรียงเวลาสิ้นสุด แล้วตามลำดับที่ดึงมา)
     cal = ปฏิทินเวรของเดือน (null ถ้ายังไม่มีตารางเวร — ยังแสดงเวรดึก On call จากบันทึกจริงได้)
     schedPeople/ocPeople แยกกันเพราะรายงานเดิมใช้ลิสต์คนต่างกัน (workload.people vs people) คงตามเดิมเพื่อให้ผลตรงกัน */
  function repOTAll_(schedPeople, ocPeople, year, month, cal, oncall, settings) {
    function toMin(x) { var m = String(x || '').split(/[.:]/); return (+m[0] || 0) * 60 + (+m[1] || 0); }
    var rows = []; /* { d, p, label, s, e } */
    if (cal) {
      var find = function (pid) { return schedPeople.filter(function (x) { return x.id === pid; })[0]; };
      var tCh = shiftTime_(settings, 'ch'), tB = shiftTime_(settings, 'b'), tB1 = shiftTime_(settings, 'b1');
      for (var d = 1; d <= cal.N; d++) {
        (function (day) {
          var a = cal.assign[day];
          if (a) {
            if (BusinessService.isOff_(year, month, day, cal.holidays || [])) (a.ch || []).forEach(function (pid) { var p = find(pid); if (p) rows.push({ d: day, p: p, label: OT_TYPE_LABEL_.ch, s: tCh.s, e: tCh.e }); });
            (a.b || []).forEach(function (pid) { var p = find(pid); if (p) rows.push({ d: day, p: p, label: OT_TYPE_LABEL_.b, s: tB.s, e: tB.e }); });
          }
          (cal.laB[day] || []).forEach(function (pid) { var p = find(pid); if (p) rows.push({ d: day, p: p, label: 'เวรบ่าย', s: tB1.s, e: tB1.e }); });
        })(d);
      }
    }
    var PERIOD_TIME = { d0: ['00.00', '04.00'], d1: ['04.01', '08.00'] };
    var seen = {};
    (oncall || []).forEach(function (o) {
      var dt = new Date(o.date);
      if (!(dt.getFullYear() === year - 543 && dt.getMonth() === month)) return;
      var day = dt.getDate();
      var period = BusinessService.onCallPeriod_(o.time);
      var key = o.pid + '_' + day + '_' + period;
      if (seen[key]) return;
      seen[key] = true;
      var p = ocPeople.filter(function (x) { return x.id === o.pid; })[0];
      if (p) rows.push({ d: day, p: p, label: 'เวรดึก On call', s: PERIOD_TIME[period][0], e: PERIOD_TIME[period][1] });
    });
    function endMin(r) { var s = toMin(r.s), e = toMin(r.e); return e <= s ? e + 1440 : e; }
    rows.sort(function (a, b) { return (a.d - b.d) || (toMin(a.s) - toMin(b.s)) || (endMin(a) - endMin(b)); });
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (r) {
      h += '<tr><td class="c">' + dStr_(r.d, year, month) + '</td><td class="l">' + fullN_(r.p) + '</td><td class="c">' + r.p.title + '</td>' +
        '<td class="c">' + r.label + '</td><td class="c">' + r.s + '</td><td class="sig-col"></td><td class="c">' + r.e + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  function repN_(workload, year, month, clinicMt, clinicLa, N, settings) {
    var rows = [];
    for (var d = 1; d <= N; d++) {
      (clinicMt[d] || []).forEach(function (pid) { rows.push([d, pid]); });
      (clinicLa[d] || []).forEach(function (pid) { rows.push([d, pid]); });
    }
    var tN = shiftTime_(settings, 'n');
    var h = '<table class="rep-tbl rep-tbl-sig"><thead>' + reportHeaderRows_(settings, year, month, 8) + SIG_HEAD_ROW_ + '</thead><tbody>';
    rows.forEach(function (row) {
      var p = workload.people.filter(function (x) { return x.id === row[1]; })[0];
      if (!p) return;
      h += '<tr><td class="c">' + dStr_(row[0], year, month) + '</td><td class="l">' + fullN_(p) + '</td><td class="c">' + p.title + '</td>' +
        '<td class="c">คลินิกนอกเวลา</td><td class="c">' + tN.s + '</td><td class="sig-col"></td><td class="c">' + tN.e + '</td><td class="sig-col"></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /** Ported from pg() helper (2752-2757). คอลัมน์สุดท้ายเป็นช่องเซ็นชื่อผู้รับเงินเปล่าๆ ให้กรอกด้วยมือ
   *  ต่อจาก "จำนวนเงิน" ตามตัวอย่างฟอร์มที่หน่วยงานแนบมา. */
  /* showZero: แสดงแถวของคนที่ไม่มีวันปฏิบัติงานในเวรนี้ด้วย (รวม 0 วัน/0 บาท) แทนการข้ามไปเงียบๆ
     ใช้กับเวรดึก On call (d0/d1) ตามฟีดแบ็ก — เดือนไหนไม่มีใครโดนตาราง On call เลย ส่วนนั้นเคยว่างเปล่า
     ไม่มีแถวข้อมูลใต้หัวข้อกลุ่มเลย (ดูเหมือนรายงานพัง) ทั้งที่ควรยืนยันชัดเจนว่า "ไม่มีใครขึ้นเวรนี้จริง"
     เวรอื่น (ch/b/b1) ยังคงพฤติกรรมเดิม (ข้ามคนที่ไม่มีวันเพื่อไม่ให้รายชื่อพนักงานที่ไม่เกี่ยวข้องมาปน) */
  function payGroup_(title, rows, shift, rateOvr, rates, showZero) {
    var h = '<tr class="grp"><td colspan="8">' + title + '</td></tr>', i = 0, sub = 0;
    rows.forEach(function (item) {
      var has = item.days && item.days.length;
      if (!has && !showZero) return;
      i++;
      var amt = has ? item.days.reduce(function (s, d) { return s + BusinessService.rateFor_(rateOvr, rates, item.p, shift, d); }, 0) : 0;
      sub += amt;
      var rate = has ? BusinessService.rateFor_(rateOvr, rates, item.p, shift, item.days[0]) : BusinessService.rateFor_(rateOvr, rates, item.p, shift);
      h += '<tr><td class="c">' + i + '</td><td class="l">' + fullN_(item.p) + '</td><td class="l">' + item.p.title + '</td><td class="c">' + rate + '</td>' +
        '<td class="l" style="white-space:normal">' + (has ? item.days.join(', ') : '—') + '</td><td class="c">' + (has ? item.days.length : 0) + '</td><td class="r">' + money_(amt) + '</td><td></td></tr>';
    });
    return { h: h, sub: sub };
  }

  /* หัวกลุ่มในใบเบิกเงินรวม — ชื่อเวรคงที่ ส่วนช่วงเวลาดึงจาก settings.shiftTimes (แก้ได้ที่หน้าตั้งค่า)
     ยกเว้น d0/d1 ที่เป็นช่วงอัตราตายตัวตามระเบียบ จึงคงไว้ */
  var PAY_SECTION_NAME_ = { n: 'เวรคลินิกนอกเวลา', ch: 'เวรเช้า', b: 'เวรบ่าย', b1: 'เวรบ่าย' };
  function paySectionLabel_(settings, key) {
    if (key === 'd0') return 'เวรดึก On call (00.00-04.00 น.)';
    if (key === 'd1') return 'เวรดึก On call (04.01-08.00 น.)';
    var t = shiftTime_(settings, key);
    return PAY_SECTION_NAME_[key] + ' (' + t.s + '-' + t.e + ' น.)';
  }

  /** หัวรายงานเฉพาะใบเบิกเงินรวม — ชื่อรายงาน (ตัวหนา) อยู่บรรทัดเดียวกับชื่อหน่วยงาน/เดือน
   *  (ต่างจาก reportHeader_ ทั่วไปที่วางซ้อนกึ่งกลาง) ใช้ซ้ำทั้งหน้า 1 และหน้า 2. */
  function payPageHeader_(title, settings, year, month) {
    return '<div style="text-align:center;margin-bottom:12px;line-height:1.55;">' +
      '<div style="font-weight:700;font-size:15px;margin-bottom:3px;">' + title + '</div>' +
      '<div style="font-size:12.5px;">' + [settings.org, settings.hosp, settings.prov].filter(Boolean).join(' ') + '</div>' +
      '<div style="font-size:12.5px;">ประจำเดือน ' + TH_M[month] + ' พ.ศ.' + year + '</div></div>';
  }

  /** Ported from repPay() (2758-2773). ตามฟีดแบ็กล่าสุด: รวมทุกประเภทเวร (ช/บ/ด/น/บ1)
   *  เป็นชุดเดียว — หัวรายงาน/ยอดรวม/ลงนามปรากฏครั้งเดียวที่ท้ายเอกสาร (ไม่แยกหน้า/ไม่ซ้ำหัว). */
  function repPay_(r, people, rateOvr, rates, settings, year, month) {
    var MT = people.filter(function (p) { return p.role !== 'LA'; });
    var LA = people.filter(function (p) { return p.role === 'LA'; });
    var title = titleFor_(settings, 'pay');
    var theadRow = '<thead><tr><th>ลำดับ</th><th>ชื่อ-สกุล</th><th>ตำแหน่ง</th><th>อัตรา</th><th>วันที่ปฏิบัติงาน</th><th>รวม</th><th>จำนวนเงิน</th><th>ลายมือชื่อ<br>ผู้รับเงิน</th></tr></thead>';
    var sig = sigRow_(settings);

    /* เรียงกลุ่มตามเวลาเริ่มเวร (00.00 -> 16.00) และเวรดึก on call แยกเป็น 2 บล็อกตามช่วงเวลา
       (d0/d1) — ถ้ายุบเป็นแถวเดียวต่อคน วันที่จะซ้ำกันระหว่าง 2 ช่วง ทำให้ อัตรา x รวม
       ไม่เท่ากับจำนวนเงิน การเงินตรวจสอบยอดไม่ได้. */
    var tot = 0;
    var h = payPageHeader_(title, settings, year, month) + '<div class="rep-tbl-wrap"><table class="rep-tbl">' + theadRow + '<tbody>';
    var g = payGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, 'd0'), MT.map(function (p) { return { p: p, days: (r[p.id] || {}).d0 }; }), 'd0', rateOvr, rates, true);
    h += g.h; tot += g.sub;
    g = payGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, 'd1'), MT.map(function (p) { return { p: p, days: (r[p.id] || {}).d1 }; }), 'd1', rateOvr, rates, true);
    h += g.h; tot += g.sub;
    g = payGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, 'ch'), MT.concat(LA).map(function (p) { return { p: p, days: (r[p.id] || {}).ch }; }), 'ch', rateOvr, rates);
    h += g.h; tot += g.sub;
    g = payGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, 'b'), MT.map(function (p) { return { p: p, days: (r[p.id] || {}).b }; }), 'b', rateOvr, rates);
    h += g.h; tot += g.sub;
    /* บ1 ปกติมีแต่ LA แต่ MT อาจได้ผ่าน Override เข้ามาด้วย (payGroup_ ข้ามคนที่ไม่มีวันอยู่แล้ว
       จึงใส่ MT.concat(LA) ได้โดยไม่กระทบคนที่ไม่มี บ1) — ไม่งั้นเงิน MT ที่ทำ บ1 จะตกหล่นจากใบเบิกเงิน */
    g = payGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, 'b1'), MT.concat(LA).map(function (p) { return { p: p, days: (r[p.id] || {}).b1 }; }), 'b1', rateOvr, rates);
    h += g.h; tot += g.sub;
    h += '<tr class="tot"><td colspan="6" class="r">รวมจ่ายทั้งสิ้น</td><td class="r">' + money_(tot) + '</td><td></td></tr></tbody></table></div>';
    h += '<div style="margin-top:7px;font-size:12.5px">รวมเป็นเงิน (ตัวอักษร) <b>' + bahtText_(tot) + '</b></div>';
    h += '<div style="font-size:12px;margin-top:4px">หัวหน้าผู้ควบคุมขอรับรองว่าผู้รับค่าตอบแทนได้ปฏิบัติงานจริง</div>' + sig;

    return h;
  }

  /** Ported from repPayPerson() (2774-2790). */
  /* ใบเบิกเงินรวม (แบบฟอร์มหลักฐานการเบิกจ่าย) — รายงานแยกจาก repPay_ เดิม ใช้เงื่อนไขเดียวกันทุกอย่าง
     แต่จัดหน้าตามแบบฟอร์มราชการ: วันที่ปฏิบัติงานรวมเป็นช่องเดียว (เรียงวันจากน้อยไปมาก ไม่แบ่งช่องขีดๆ),
     รวมเวลาเป็นชั่วโมงแยกวันปกติ/วันหยุด (คิดจากเวลาปฏิบัติงานของแต่ละเวรใน settings.shiftTimes),
     หมายเหตุใส่ "อัตรา ... บาท/เวร" ตามตำแหน่ง (MT/ผู้ช่วย) ของแต่ละคน */
  var PAYFORM_COLS_ = 9; /* ลำดับ, ชื่อ, วันที่ปฏิบัติงาน, วันปกติ, วันหยุด, จำนวนเงิน, วัน เดือน ปี ที่รับเงิน, ลายมือชื่อ, หมายเหตุ */
  function shiftHours_(settings, key) {
    var t = key === 'd0' ? { s: '00.00', e: '04.00' } : key === 'd1' ? { s: '04.01', e: '08.00' } : shiftTime_(settings, key);
    function toMin(x) { var m = String(x || '').split(/[.:]/); return (+m[0] || 0) * 60 + (+m[1] || 0); }
    var diff = toMin(t.e) - toMin(t.s);
    if (diff <= 0) diff += 24 * 60;
    return Math.round(diff / 30) / 2;
  }
  function hrs_(n) { return n % 1 === 0 ? String(n) : n.toFixed(1); }
  function payFormGroup_(title, rows, shift, rateOvr, rates, showZero, settings, isOffDay) {
    var H = shiftHours_(settings, shift);
    var h = '<tr class="grp"><td colspan="' + PAYFORM_COLS_ + '" class="l">' + title + '</td></tr>';
    var i = 0, sub = 0, subN = 0, subH = 0;
    rows.forEach(function (item) {
      /* เรียงวันจากน้อยไปมาก — วัน On call เรียงตามลำดับที่บันทึก (เช่น 11, 10) จึงต้องเรียงใหม่ก่อนแสดง */
      var days = (item.days || []).slice().sort(function (x, y) { return x - y; });
      var has = days.length > 0;
      if (!has && !showZero) return;
      i++;
      var rl = has ? days.map(function (d) { return BusinessService.rateFor_(rateOvr, rates, item.p, shift, d); }) : [BusinessService.rateFor_(rateOvr, rates, item.p, shift)];
      var rateTxt = rl.filter(function (v, k) { return rl.indexOf(v) === k; }).map(function (v) { return v + '/เวร'; }).join(', ');
      var amt = days.reduce(function (s, d) { return s + BusinessService.rateFor_(rateOvr, rates, item.p, shift, d); }, 0);
      var nOff = days.filter(isOffDay).length;
      var hN = (days.length - nOff) * H, hH = nOff * H;
      sub += amt; subN += hN; subH += hH;
      h += '<tr><td class="c">' + i + '</td><td class="l">' + fullN_(item.p) + '</td>' +
        '<td class="l" style="white-space:normal">' + days.join(', ') + '</td>' +
        '<td class="c">' + hrs_(hN) + '</td><td class="c">' + hrs_(hH) + '</td><td class="r">' + money_(amt) + '</td>' +
        '<td></td><td></td><td class="l" style="white-space:normal">' + rateTxt + '</td></tr>';
    });
    return { h: h, sub: sub, subN: subN, subH: subH };
  }

  /* หัวแบบฟอร์มราชการ 2 บรรทัด: ชื่อเอกสาร + "ส่วนราชการ ... ประจำเดือน ... พ.ศ. ..." ตามต้นฉบับ */
  function payFormHeader_(title, settings, year, month) {
    return '<div style="text-align:center;margin-bottom:10px;line-height:1.55;">' +
      '<div style="font-weight:700;font-size:16.5px;">' + title + '</div>' +
      '<div style="font-size:13.5px;">ส่วนราชการ ' + [settings.org, settings.hosp, settings.prov].filter(Boolean).join(' ') +
      ' &nbsp; ประจำเดือน ' + TH_M[month] + ' &nbsp; พ.ศ. ' + year + '</div></div>';
  }

  function repPayForm_(r, people, rateOvr, rates, settings, year, month, holidays, titleKind) {
    var MT = people.filter(function (p) { return p.role !== 'LA'; });
    var LA = people.filter(function (p) { return p.role === 'LA'; });
    function isOffDay(d) { return BusinessService.isOff_(year, month, d, holidays || []); }
    /* ความกว้างคอลัมน์ (มีผลเมื่อ table-layout:fixed — ใช้ในแนวตั้งให้ไม่ล้นขอบขวา) */
    var colgroup = '<colgroup><col style="width:5%"><col style="width:19%"><col style="width:28%"><col style="width:6%"><col style="width:6%">' +
      '<col style="width:9%"><col style="width:8%"><col style="width:8%"><col style="width:11%"></colgroup>';
    var thead = '<thead><tr><th rowspan="2">ลำดับที่</th><th rowspan="2">ชื่อ</th><th rowspan="2">วันที่ปฏิบัติงาน</th>' +
      '<th colspan="2">รวมเวลาปฏิบัติงาน</th><th rowspan="2">จำนวนเงิน</th><th rowspan="2">วัน เดือน ปี<br>ที่รับเงิน</th><th rowspan="2">ลายมือชื่อ<br>ผู้รับเงิน</th><th rowspan="2">หมายเหตุ</th></tr>' +
      '<tr><th>วันปกติ<br>(ชั่วโมง)</th><th>วันหยุด<br>(ชั่วโมง)</th></tr></thead>';
    var groups = [['d0', MT, true], ['d1', MT, true], ['ch', MT.concat(LA), false], ['b', MT, false], ['b1', MT.concat(LA), false]];
    var tot = 0, totN = 0, totH = 0;
    var h = payFormHeader_(titleFor_(settings, titleKind || 'payForm'), settings, year, month) + '<div class="rep-tbl-wrap"><table class="rep-tbl payform-tbl">' + colgroup + thead + '<tbody>';
    groups.forEach(function (gd) {
      var key = gd[0];
      var g = payFormGroup_('วันที่ปฏิบัติงาน ' + paySectionLabel_(settings, key), gd[1].map(function (p) { return { p: p, days: (r[p.id] || {})[key] }; }), key, rateOvr, rates, gd[2], settings, isOffDay);
      h += g.h; tot += g.sub; totN += g.subN; totH += g.subH;
    });
    h += '<tr class="tot"><td colspan="3" class="r">รวม</td><td class="c">' + hrs_(totN) + '</td><td class="c">' + hrs_(totH) + '</td><td class="r">' + money_(tot) + '</td><td></td><td></td><td></td></tr></tbody></table></div>';
    h += '<div style="margin-top:8px;font-size:13.5px">รวมเงินจ่ายทั้งสิ้น (ตัวอักษร) <b>' + bahtText_(tot) + '</b></div>';
    h += '<div style="font-size:13.5px;margin-top:4px">ขอรับรองว่า ผู้มีรายชื่อข้างต้นปฏิบัติงานนอกเวลาจริง</div>' +
    sigRow_(settings);
    return h;
  }

  /* ใบเบิกเงินรวม (แบบตารางรายวัน) — หัวรายงานเหมือน repPayForm_ ตารางตามแบบฟอร์มที่หน่วยงานส่งมา:
     1 แถวต่อคน ติ๊กถูก 1 อันในวันที่มาปฏิบัติงาน (มีเวรใดก็ได้ในวันนั้น) แรเงาวันหยุด แล้วนับวันปกติ/วันหยุดจากวันที่ติ๊ก
     เวรดึกติ๊กเฉพาะวันที่มีบันทึก on-call จริง (ด* ในตารางเวร) — ด ที่ไม่ถูกตามไม่นับว่ามาทำงาน
     ไม่ใส่คำนำหน้าชื่อ (ตามฟีดแบ็ก) ประเภทเวร/บทบาทและการคิดเงินใช้ชุดเดียวกับ repPayForm_ ยอดเงินจึงตรงกันเสมอ */
  /* คำนำหน้าแบบทางราชการสำหรับใบเบิกแบบตารางรายวัน — ใช้ค่า civ ที่ตั้งในหน้าบุคลากรก่อน ไม่มีจึงเดาจาก pfx
     (ทนพ. = ชาย → นาย, ทนพญ. = หญิง → นางสาว — แก้เป็น "นาง" รายคนได้ที่ ตั้งค่า > บุคลากร) */
  function civPfx_(p) {
    if (p.civ) return p.civ;
    var x = String(p.pfx || '');
    if (/นางสาว|น\.ส\./.test(x)) return 'นางสาว';
    if (/^นาง/.test(x)) return 'นาง';
    if (/^นาย/.test(x)) return 'นาย';
    if (/ญ/.test(x)) return 'นางสาว';
    if (x) return 'นาย';
    return '';
  }
  /* แยกเป็น 2 รายงาน (ตามฟีดแบ็ก): payGrid = เวรปกติ (ช/บ/บ1), payGridOncall = เวรดึก On call (00.00-04.00 + 04.01-08.00)
     รูปแบบตารางเดียวกัน แยกแท็บแทนการต่อเป็น 2 หน้าในรายงานเดียว เพราะการพิมพ์บน iPad (html.ios-fit) ย่อรายงานให้พอดี 1 หน้า */
  var PAYGRID_SHIFTS_ = { payGrid: [['ch', true], ['b', false], ['b1', true]], payGridOncall: [['d0', false], ['d1', false]] }; /* [เวร, LA นับด้วย] */
  function repPayGrid_(r, people, rateOvr, rates, settings, year, month, holidays, N, kind) {
    var shifts = PAYGRID_SHIFTS_[kind];
    /* On call: ช่องรวมเวลาเป็นช่องเดียว นับจำนวนครั้งที่ถูกตาม (รายช่วง 00-04/04-08) ไม่แยกวันปกติ/วันหยุด — ช่องติ๊กยังติ๊กวันละ 1 ช่อง (ตามฟีดแบ็ก) */
    var oneCnt = kind === 'payGridOncall';
    function isOffDay(d) { return BusinessService.isOff_(year, month, d, holidays || []); }
    var dayHead = '', colDays = '';
    for (var d = 1; d <= N; d++) {
      dayHead += '<th class="pg-day' + (isOffDay(d) ? ' pg-off' : '') + '">' + d + '</th>';
      colDays += '<col class="pg-col-day">';
    }
    var colgroup = '<colgroup><col class="pg-col-no"><col class="pg-col-name" style="width:__NAMEW__%"><col class="pg-col-rate">' + colDays +
      (oneCnt ? '<col class="pg-col-cnt">' : '<col class="pg-col-cnt"><col class="pg-col-cnt">') + '<col class="pg-col-amt"><col class="pg-col-date"><col class="pg-col-sig"><col class="pg-col-rem"></colgroup>';
    var thead = '<thead><tr><th rowspan="2">ลำดับ<br>ที่</th><th rowspan="2">ชื่อ</th><th rowspan="2">อัตรา<br>จ่าย</th>' +
      '<th colspan="' + N + '">วันที่ปฏิบัติงาน</th>' + (oneCnt ? '<th rowspan="2">รวมเวลา</th>' : '<th colspan="2">รวมเวลา</th>') +
      '<th rowspan="2">จำนวนเงิน</th><th rowspan="2">วัน&nbsp;เดือน&nbsp;ปี<br>ที่รับเงิน</th><th rowspan="2">ลายมือชื่อ<br>ผู้รับเงิน</th><th rowspan="2">หมายเหตุ</th></tr>' +
      '<tr>' + dayHead + (oneCnt ? '' : '<th>วันปกติ</th><th>วันหยุด</th>') + '</tr></thead>';
    var i = 0, tot = 0, totN = 0, totH = 0, totCnt = 0, body = '', nameMax = 0;
    people.forEach(function (p) {
      var rp = r[p.id] || {}, byRate = {};
      /* แยกแถวตามอัตรา (ตามฟีดแบ็ก/แบบฟอร์มราชการ) — เช่น MT ที่ขึ้น บ1 (325) ได้แถว 650 กับแถว 325 แยกกัน
         รวมเวลานับเป็นจำนวนเวร (เวร-วัน) ไม่ใช่จำนวนวัน — วันหยุดที่ขึ้นทั้ง ช+บ นับ 2 / On call นับรายช่วงที่ถูกตาม
         ให้ อัตรา × รวมเวลา = จำนวนเงิน ทุกแถว ส่วนช่องติ๊กยังติ๊กวันละ 1 ช่องต่อแถว */
      shifts.forEach(function (sd) {
        if (p.role === 'LA' && !sd[1]) return;
        (rp[sd[0]] || []).forEach(function (dy) {
          var v = BusinessService.rateFor_(rateOvr, rates, p, sd[0], dy);
          var g = byRate[v] || (byRate[v] = { on: {}, amt: 0, cnt: 0, nOff: 0 });
          g.on[dy] = true; g.amt += v; g.cnt++;
          if (isOffDay(dy)) g.nOff++;
        });
      });
      var lines = Object.keys(byRate).map(Number).sort(function (a, b) { return b - a; });
      if (!lines.length) return;
      i++;
      nameMax = Math.max(nameMax, (civPfx_(p) + p.name).replace(/[ัิ-ฺ็-๎]/g, '').length);
      var span = lines.length > 1 ? ' rowspan="' + lines.length + '"' : '';
      lines.forEach(function (v, k) {
        var g = byRate[v], nNorm = g.cnt - g.nOff;
        tot += g.amt; totN += nNorm; totH += g.nOff; totCnt += g.cnt;
        var cells = '';
        for (var d = 1; d <= N; d++) cells += '<td class="c' + (isOffDay(d) ? ' pg-off' : '') + '">' + (g.on[d] ? '&#10003;' : '') + '</td>';
        body += '<tr>' + (k === 0 ? '<td class="c"' + span + '>' + i + '</td><td class="l pg-name"' + span + '>' + civPfx_(p) + p.name + '</td>' : '') +
          '<td class="c">' + v + '</td>' + cells +
          (oneCnt ? '<td class="c">' + g.cnt + '</td>' : '<td class="c">' + nNorm + '</td><td class="c">' + g.nOff + '</td>') + '<td class="r">' + money_(g.amt) + '</td>' +
          '<td></td><td></td><td></td></tr>'; /* วันที่รับเงิน/ลายมือชื่อ/หมายเหตุ แยกช่องทุกแถว (ตามฟีดแบ็ก) */
      });
    });
    body += '<tr class="tot"><td colspan="' + (3 + N) + '" class="l">รวมเงินจ่ายทั้งสิ้น (ตัวอักษร) &nbsp; <b>' + bahtText_(tot) + '</b>' +
      '<span style="float:right;padding-right:6px">รวม</span></td>' + (oneCnt ? '<td class="c">' + totCnt + '</td>' : '<td class="c">' + totN + '</td><td class="c">' + totH + '</td>') +
      '<td class="r">' + money_(tot) + '</td><td></td><td></td><td></td></tr>';
    /* คอลัมน์ชื่อกว้างพอดีชื่อยาวสุด (ประมาณจากจำนวนตัวอักษรที่กินที่ ไม่นับสระบน/ล่าง/วรรณยุกต์ ~5.6px ที่ฟอนต์ 10.5px
       บนหน้า 1077px) ที่เหลือยกให้ช่องลายมือชื่อ (width:auto) ตามฟีดแบ็ก */
    colgroup = colgroup.replace('__NAMEW__', Math.max(8, (nameMax * 5.6 + 12) / 1077 * 100).toFixed(2));
    var h = payFormHeader_(titleFor_(settings, kind), settings, year, month) + '<div class="rep-tbl-wrap"><table class="rep-tbl paygrid-tbl">' + colgroup + thead + '<tbody>' + body + '</tbody></table></div>';
    h += '<div style="font-size:13.5px;margin-top:6px">ขอรับรองว่า ผู้มีรายชื่อข้างต้นปฏิบัติงานนอกเวลาจริง</div>' +
    sigRow_(settings);
    /* หมายเหตุท้ายแบบฟอร์ม (ตามแบบฟอร์มราชการ) — ช่วงเวลาแต่ละเวรดึงจาก ตั้งค่า > เวลาปฏิบัติงานแต่ละเวร */
    function tm(key) { var t = shiftTime_(settings, key); return 'ตั้งแต่เวลา ' + t.s + ' น.-' + t.e + ' น.'; }
    /* On call แยกบรรทัดตามช่วงเวลา พร้อมอัตรา (ตามฟีดแบ็ก) — อัตราจาก ตั้งค่า > อัตราค่าตอบแทน (MT) */
    var rMT = (rates || {}).MT || {};
    var notes = kind === 'payGridOncall' ? [['ด', 'เวรดึก on call (' + (rMT.d0 || 325) + ' บาท)', 'ตั้งแต่เวลา 00.00 น.-04.00 น.'],
      ['ด', 'เวรดึก on call (' + (rMT.d1 || 325) + ' บาท)', 'ตั้งแต่เวลา 04.01 น.-08.00 น.']] :
      null;
    h += '<div class="pg-notes"><div><u>หมายเหตุ</u> ส่วนราชการสามารถเพิ่มเติมรายละเอียดอื่น ๆ ได้ตามความจำเป็นและเหมาะสม</div>';
    if (notes) {
      h += notes.map(function (n) { return '<div class="pg-note-row"><span>' + n[0] + ' ' + n[1] + '</span><span>' + n[2] + '</span></div>'; }).join('');
    } else {
      /* เวรปกติ: อธิบายแต่ละเวร ช่วงเวลา และอัตราจ่าย (ต่อเวร/ต่อชั่วโมง) ตามบทบาท (ตามฟีดแบ็ก) — อัตราจาก ตั้งค่า > อัตราค่าตอบแทน
         (รวม Override รายบทบาท) ชั่วโมงจาก ตั้งค่า > เวลาปฏิบัติงานแต่ละเวร ข้ามบรรทัดที่อัตราเป็น 0 */
      var ROLE_ = [['MT', 'นักเทคนิคการแพทย์'], ['LA', 'ผู้ช่วยห้องปฏิบัติการ']];
      function rateLines(key, roles, extra) {
        var hr = shiftHours_(settings, key);
        return ROLE_.filter(function (rr) { return roles.indexOf(rr[0]) > -1; }).map(function (rr) {
          var v = BusinessService.rateFor_(rateOvr, rates, { id: '', role: rr[0] }, key);
          return v ? [rr[1] + (extra || '') + ' เวรละ ' + v + ' บาท (อัตราจ่ายชั่วโมงละ ' + (v / hr).toFixed(2) + ' บาท)'] : [];
        }).reduce(function (a, x) { return a.concat(x); }, []);
      }
      var tCh = shiftTime_(settings, 'ch'), tB = shiftTime_(settings, 'b');
      var items = [
        ['เวรบ่าย (บ) นอกเวลาราชการ ' + tm('b').replace('ตั้งแต่เวลา ', '') + ' (' + shiftHours_(settings, 'b') + ' ชั่วโมง)', rateLines('b', ['MT'])],
        ['เวรเช้า (ช) และเวรบ่าย (บ) วันหยุดราชการ ' + tCh.s + ' น.-' + tB.e + ' น. (' + (shiftHours_(settings, 'ch') + shiftHours_(settings, 'b')) + ' ชั่วโมง)',
          rateLines('ch', ['MT']).concat(rateLines('ch', ['LA'], ' (เฉพาะเวรเช้า ' + tCh.s + ' น.-' + tCh.e + ' น.)'))],
        ['เวรบ่าย (<u>บ</u>) นอกเวลาราชการ ' + tm('b1').replace('ตั้งแต่เวลา ', '') + ' (' + shiftHours_(settings, 'b1') + ' ชั่วโมง)', rateLines('b1', ['MT', 'LA'])]
      ];
      items.forEach(function (it, k) {
        h += '<div class="pg-note-h">' + (k + 1) + '. ' + it[0] + '</div>' +
          it[1].map(function (line, j) { return '<div class="pg-note-sub">' + (k + 1) + '.' + (j + 1) + ' ' + line + '</div>'; }).join('');
      });
    }
    h += '</div>';
    return h;
  }

  function repPayPerson_(r, pid, people, rateOvr, rates, settings) {
    var p = people.filter(function (x) { return x.id === pid; })[0];
    var d = r[pid];
    if (!p || !d) return '<div style="padding:20px;color:var(--mut)">ไม่พบข้อมูล</div>';
    var isLA = roleOf_(p) === 'LA';
    var rows = isLA ? [['ch', d.ch], ['b1', d.b1], ['n', d.n], ['n1', d.n1]] : [['ch', d.ch], ['b', d.b], ['n', d.n], ['n1', d.n1], ['d0', d.d0], ['d1', d.d1]];
    /* เวรข้ามบทบาทจาก Override (เช่น MT ได้ บ1, LA ได้ บ) ไม่อยู่ในลิสต์ข้างบนตามปกติ — เพิ่มแถวให้เฉพาะ
       ตอนมีข้อมูลจริงเท่านั้น ไม่งั้นทุกคนจะโผล่แถว 0 วัน/0 บาท ที่ไม่มีความหมายเต็มรายงาน */
    if (isLA && (d.b || []).length) rows.push(['b', d.b]);
    if (!isLA && (d.b1 || []).length) rows.push(['b1', d.b1]);
    var tot = 0;
    var h = '<div style="margin:8px 0;font-size:13.5px">ชื่อ <b>' + fullN_(p) + '</b> · ตำแหน่ง ' + p.title + '</div>';
    h += '<div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th>ประเภทเวร</th><th>อัตรา</th><th>วันที่</th><th>จำนวน</th><th>รวมเงิน</th></tr></thead><tbody>';
    rows.forEach(function (pair) {
      var sh = pair[0], days = pair[1];
      if (!days) return;
      var rate = days.length ? BusinessService.rateFor_(rateOvr, rates, p, sh, days[0]) : BusinessService.rateFor_(rateOvr, rates, p, sh);
      var amt = days.reduce(function (s, dy) { return s + BusinessService.rateFor_(rateOvr, rates, p, sh, dy); }, 0);
      tot += amt;
      h += '<tr><td class="l">' + shiftName_(settings, sh) + '</td><td class="c">' + rate + '</td><td class="l" style="white-space:normal">' + (days.join(', ') || '—') + '</td><td class="c">' + days.length + '</td><td class="r">' + money_(amt) + '</td></tr>';
    });
    h += '<tr class="tot"><td colspan="4" class="r">รวมทั้งสิ้น</td><td class="r">' + money_(tot) + '</td></tr></tbody></table></div>';
    h += '<div style="font-size:12.5px;margin-top:5px">(ตัวอักษร) <b>' + bahtText_(tot) + '</b></div>';
    h += '<div class="sig-row"><div class="sig">(ลงชื่อ)..................................................<br>(' + fullN_(p) + ')<br>ผู้รับเงิน</div>' +
      '<div class="sig">(ลงชื่อ)..................................................<br>(' + settings.signH + ')<br>' + settings.signHT + '</div></div>';
    return h;
  }

  /** Ported from repShiftSummary() (2793-2833). */
  function repShiftSummary_(r, pid, people, rateOvr, rates, settings, stations, year, month) {
    var p = people.filter(function (x) { return x.id === pid; })[0];
    var d = r[pid];
    if (!p || !d) return '<div style="padding:20px;color:var(--mut)">ไม่พบข้อมูล</div>';
    var isLA = roleOf_(p) === 'LA';
    var shiftIds = isLA ? ['ch', 'b1', 'n', 'n1'] : ['ch', 'b', 'n', 'n1', 'd'];
    /* เวรข้ามบทบาทจาก Override (เช่น MT ได้ บ1, LA ได้ บ) ไม่อยู่ใน list ข้างบนตามปกติ — เพิ่มการ์ดให้
       เฉพาะตอนมีข้อมูลจริงเท่านั้น เหมือน repPayPerson_ ด้านบน */
    if (isLA && (d.b || []).length) shiftIds.push('b');
    if (!isLA && (d.b1 || []).length) shiftIds.push('b1');
    var totalAmt = 0, totalDays = 0;
    var cards = shiftIds.map(function (id) {
      var sd = SHIFT_DEFS[id];
      var days = d[id] || [];
      var amt, rate;
      if (id === 'd') {
        amt = (d.d0 || []).reduce(function (s, dy) { return s + BusinessService.rateFor_(rateOvr, rates, p, 'd0', dy); }, 0) +
          (d.d1 || []).reduce(function (s, dy) { return s + BusinessService.rateFor_(rateOvr, rates, p, 'd1', dy); }, 0);
        var r0 = BusinessService.rateFor_(rateOvr, rates, p, 'd0', 1), r1 = BusinessService.rateFor_(rateOvr, rates, p, 'd1', 1);
        rate = r0 === r1 ? r0 : (r0 + '/' + r1 + ' ตามช่วงเวลา');
      } else {
        amt = days.reduce(function (s, dy) { return s + BusinessService.rateFor_(rateOvr, rates, p, id, dy); }, 0);
        rate = days.length ? BusinessService.rateFor_(rateOvr, rates, p, id, days[0]) : BusinessService.rateFor_(rateOvr, rates, p, id);
      }
      totalAmt += amt; totalDays += days.length;
      var daysStr = days.length ? days.join(', ') : 'ยังไม่มี';
      return '<div style="border:1px solid ' + sd.color + '22;border-radius:10px;padding:12px 14px;background:' + sd.bg + '22;margin-bottom:10px">' +
        '<div style="display:flex;align-items:center;gap:10px;margin-bottom:6px">' +
        '<span style="background:' + sd.bg + ';color:' + sd.color + ';padding:2px 10px;border-radius:6px;font-weight:700;font-size:13px">' + sd.short + '</span>' +
        '<span style="font-weight:600;font-size:13.5px">' + shiftName_(settings, id) + '</span>' +
        '<span style="margin-left:auto;font-size:22px;font-weight:700;color:' + sd.color + '">' + days.length + '<span style="font-size:12px;font-weight:400;margin-left:2px">วัน</span></span></div>' +
        '<div style="font-size:12px;color:#555;margin-bottom:4px">วันที่: ' + daysStr + '</div>' +
        '<div style="display:flex;justify-content:space-between;font-size:12.5px"><span>อัตรา ' + rate + ' บาท/วัน</span>' +
        '<span style="font-weight:700;color:' + sd.color + '">' + money_(amt) + ' บาท</span></div></div>';
    }).join('');
    var st = (stations || []).filter(function (s) { return (s.assigned || []).indexOf(p.id) > -1; })[0];
    var h = '<div style="border:2px solid var(--pri);border-radius:12px;padding:16px;margin-bottom:16px;background:var(--pri-vl)">' +
      '<div style="font-size:16px;font-weight:700">' + fullN_(p) + '</div>' +
      '<div style="font-size:12.5px;color:var(--mut);margin-top:2px">' + p.title + ' · ' + (st ? st.name : '—') + ' · เดือน ' + TH_M[month] + ' ' + year + '</div>' +
      '<div style="display:flex;gap:20px;margin-top:10px;flex-wrap:wrap">' +
      '<div style="text-align:center"><div style="font-size:26px;font-weight:700;color:var(--pri-d)">' + totalDays + '</div><div style="font-size:11px;color:var(--mut)">วันปฏิบัติงานรวม</div></div>' +
      '<div style="text-align:center"><div style="font-size:26px;font-weight:700;color:var(--acc)">' + money_(totalAmt) + '</div><div style="font-size:11px;color:var(--mut)">ยอดรวม (บาท)</div></div>' +
      '<div style="text-align:center"><div style="font-size:26px;font-weight:700;color:var(--ok)">' + (d.d || []).length + '</div><div style="font-size:11px;color:var(--mut)">คืน On call</div></div></div></div>';
    h += cards;
    h += '<div style="text-align:right;font-size:12.5px;color:var(--mut);margin-top:4px"><b>' + bahtText_(totalAmt) + '</b></div>';
    return h;
  }

  /** Ported from repTeamOverview() (2835-2888), excluding calendar heatmap (kept as separate frontend grid view). */
  function repTeamOverview_(r, people, rateOvr, rates, year, month) {
    var shiftIds = ['ch', 'b', 'b1', 'n', 'n1', 'd'];
    var h = '<div style="font-size:13.5px;font-weight:600;margin-bottom:10px">ภาพรวมการขึ้นเวร เดือน ' + TH_M[month] + ' ' + year + ' — ทุกคน</div>';
    var totByShift = {}; shiftIds.forEach(function (s) { totByShift[s] = 0; });
    people.forEach(function (p) { shiftIds.forEach(function (s) { totByShift[s] += ((r[p.id] || {})[s] || []).length; }); });
    h += '<div style="display:flex;gap:9px;flex-wrap:wrap;margin-bottom:14px">';
    shiftIds.forEach(function (s) {
      var sl = SHIFT_DEFS[s];
      h += '<div style="background:' + sl.bg + ';color:' + sl.color + ';border-radius:9px;padding:8px 14px;text-align:center;min-width:70px">' +
        '<div style="font-size:20px;font-weight:700">' + totByShift[s] + '</div><div style="font-size:11px">' + sl.short + ' รวม</div></div>';
    });
    h += '</div><div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th>ชื่อ-สกุล</th><th>ตำแหน่ง</th>';
    shiftIds.forEach(function (s) {
      var sl = SHIFT_DEFS[s];
      h += '<th><span style="background:' + sl.bg + ';color:' + sl.color + ';padding:1px 6px;border-radius:4px">' + sl.short + '</span></th>';
    });
    h += '<th>รวมวัน</th><th>รวมเงิน</th></tr></thead><tbody>';
    var grandTotal = 0;
    people.forEach(function (p) {
      var rowTotal = 0, rowAmt = 0;
      var row = '<tr><td class="l">' + fullN_(p) + '</td><td class="l" style="font-size:11px">' + p.title + '</td>';
      /* เดิมซ่อนคอลัมน์ที่ไม่ตรงบทบาท (LA→ไม่โชว์ บ/ด, MT→ไม่โชว์ บ1) เป็น "—" เสมอ ทำให้เวรข้ามบทบาท
         จาก Override (เช่น MT ได้ บ1) หายทั้งจำนวนวันและเงินไปจากแถวและยอดรวมทั้งหมด — ตอนนี้แสดงตาม
         ข้อมูลจริง (days.length) แทน ถ้าไม่มีจริงก็ยังเป็น "—" เหมือนเดิมอยู่ดี */
      shiftIds.forEach(function (s) {
        var days = (r[p.id] || {})[s] || [];
        var rp = r[p.id] || {};
        var amt = s === 'd'
          ? (rp.d0 || []).reduce(function (sum, dy) { return sum + BusinessService.rateFor_(rateOvr, rates, p, 'd0', dy); }, 0) +
            (rp.d1 || []).reduce(function (sum, dy) { return sum + BusinessService.rateFor_(rateOvr, rates, p, 'd1', dy); }, 0)
          : days.reduce(function (sum, dy) { return sum + BusinessService.rateFor_(rateOvr, rates, p, s, dy); }, 0);
        rowTotal += days.length; rowAmt += amt;
        row += '<td style="text-align:center">';
        if (days.length) row += '<div style="font-weight:700">' + days.length + '</div><div style="font-size:10px;color:var(--mut)">' + money_(amt) + '</div>';
        else row += '<span style="color:#ccc">—</span>';
        row += '</td>';
      });
      row += '<td style="text-align:center;font-weight:700">' + rowTotal + '</td><td style="text-align:right;font-weight:700">' + money_(rowAmt) + '</td></tr>';
      h += row;
      grandTotal += rowAmt;
    });
    h += '<tr class="tot"><td colspan="2" class="r">รวมทั้งสิ้น</td>';
    shiftIds.forEach(function (s) { h += '<td class="c">' + totByShift[s] + '</td>'; });
    h += '<td class="c"></td><td class="r">' + money_(grandTotal) + '</td></tr></tbody></table></div>';
    h += '<div style="margin-top:6px;font-size:12px">รวมเป็นเงิน <b>' + bahtText_(grandTotal) + '</b></div>';
    return h;
  }

  /* เวลาในวัน (นาที) ของบันทึก on-call สำหรับเรียงลำดับ — รับ "04:31" / "4.31"; ไม่มีเวลาหรืออ่านไม่ได้ให้ไปท้ายสุดของวันนั้น */
  function ocTimeKey_(o) {
    var m = String((o && o.time) || '').trim().split(/[.:]/);
    var h = parseInt(m[0], 10), mi = parseInt(m[1], 10);
    return isNaN(h) ? Infinity : h * 60 + (isNaN(mi) ? 0 : mi);
  }
  function ocTimeCmp_(a, b) {
    var x = ocTimeKey_(a), y = ocTimeKey_(b);
    return x === y ? 0 : (x < y ? -1 : 1);
  }

  /** Ported from repOcRec() (3109-3123). */
  function repOcRec_(pid, oncall, people, year, month, settings) {
    function ocDayOf(o) {
      var dt = new Date(o.date);
      return (dt.getFullYear() === year - 543 && dt.getMonth() === month) ? dt.getDate() : null;
    }
    var list = oncall.filter(function (o) { return ocDayOf(o); });
    if (pid !== 'all') list = list.filter(function (o) { return o.pid === pid; });
    list.sort(function (a, b) {
      var da = ocDayOf(a), db = ocDayOf(b);
      return (da - db) || ocTimeCmp_(a, b) || String(a.pid).localeCompare(String(b.pid));
    });
    var byPer = pid === 'all' ? null : people.filter(function (p) { return p.id === pid; })[0];
    var h = byPer
      ? '<div style="margin:8px 0;font-size:13.5px">เจ้าหน้าที่: <b>' + fullN_(byPer) + '</b> · ตำแหน่ง <b>' + byPer.title + '</b></div>'
      : '<div style="margin:8px 0;font-size:13.5px">บันทึก On Call <b>ทุกคน</b></div>';
    if (!list.length) return h + '<div style="padding:20px;color:var(--mut)">ยังไม่มีข้อมูล On Call</div>';
    h += '<div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th>วัน เดือน ปี</th><th>เจ้าหน้าที่</th><th>เวลา</th><th>HN</th><th>ชื่อผู้ป่วย</th><th>LAB ที่ตรวจ</th><th>หน่วยงาน</th></tr></thead><tbody>';
    list.forEach(function (o) {
      var d = ocDayOf(o);
      var per = people.filter(function (p) { return p.id === o.pid; })[0];
      h += '<tr><td class="c">' + d + ' ' + TH_M[month] + ' ' + year + '</td><td class="l">' + (per ? fullN_(per) : '?') + '</td>' +
        '<td class="c">' + (o.time || '') + '</td><td class="c">' + (o.hn || '') + '</td><td class="l">' + (o.name || '') + '</td>' +
        '<td class="l" style="white-space:normal;word-break:break-word;max-width:240px">' + (o.labs || []).join(', ') + '</td><td class="c">' + (o.unit || '') + '</td></tr>';
    });
    var nightsSet = {};
    list.forEach(function (o) { nightsSet[o.pid + '_' + ocDayOf(o)] = true; });
    h += '</tbody></table></div><div style="text-align:right;margin-top:5px;font-size:12px">รวม ' + Object.keys(nightsSet).length + ' คืน · ' + list.length + ' ราย</div>';
    return h;
  }

  function periodCheckbox_(on, label) {
    /* vertical-align ใส่ที่กล่อง inline-block ข้างในไม่มีผล เพราะมันเป็น flex item ของ span ครอบ (inline-flex)
       — vertical-align ถูก browser ignore ทั้งหมดสำหรับ flex item ต้องใส่ที่ span ครอบ (ตัวที่เป็น inline box
       จริงในสายตาของบรรทัดข้อความรอบๆ) ถึงจะจัดให้กึ่งกลางบรรทัดเดียวกับตัวอักษรอื่นได้ */
    return '<span style="display:inline-flex;vertical-align:middle;align-items:center;gap:5px;margin-right:14px;' + (on ? 'font-weight:700' : '') + '">' +
      '<span style="display:inline-block;width:15px;height:15px;border:1.5px solid #555;text-align:center;line-height:13px;font-size:12px;flex-shrink:0">' +
      (on ? '✓' : '') + '</span>' + label + '</span>';
  }

  /** แบบบันทึกขอเบิกเงินนอกเวลาราชการ On Call (รายละเอียดผู้ป่วย) — 1 บล็อกต่อ 1 ครั้งที่ on call
   *  ตามฟอร์มที่หน่วยงานแนบมา (วัน/เวลา/ชื่อผู้ป่วย/HN/LAB ที่ตรวจ/หน่วยงานที่ส่งตรวจ ER/IPD) */
  function repOcClaim_(pid, oncall, people, year, month, settings) {
    function ocDayOf(o) {
      var dt = new Date(o.date);
      return (dt.getFullYear() === year - 543 && dt.getMonth() === month) ? dt.getDate() : null;
    }
    var per = people.filter(function (p) { return p.id === pid; })[0];
    if (!per) return reportHeader_(settings, year, month) + '<div style="padding:20px;color:var(--mut)">กรุณาเลือกเจ้าหน้าที่</div>';
    var list = oncall.filter(function (o) { return o.pid === pid && ocDayOf(o); });
    list.sort(function (a, b) { return (ocDayOf(a) - ocDayOf(b)) || ocTimeCmp_(a, b); });
    var whoRow = '<tr class="rt-head-row"><th class="dline oc-claim-who">ชื่อเจ้าหน้าที่ <b>' + fullN_(per) + '</b> &nbsp; ตำแหน่ง <b>' + per.title + '</b></th></tr>';
    if (!list.length) {
      return reportHeader_(settings, year, month) +
        '<div style="text-align:center;font-size:14px;margin-bottom:10px">ชื่อเจ้าหน้าที่ <b>' + fullN_(per) + '</b> &nbsp; ตำแหน่ง <b>' + per.title + '</b></div>' +
        '<div style="padding:20px;color:var(--mut)">ยังไม่มีข้อมูล On Call</div>';
    }
    /* หัวรายงาน + ชื่อเจ้าหน้าที่ ฝังไว้ใน <thead> ของตาราง 1 คอลัมน์ที่ครอบทุกบล็อก (ไม่ใช่ div นอกตาราง)
       เพื่อให้เบราว์เซอร์พิมพ์หัวซ้ำทุกหน้าเมื่อรายการยาวเกิน 1 แผ่น — วิธีเดียวกับ .rep-tbl-sig ของ OT timesheet */
    var h = '<table class="oc-claim-tbl"><thead>' + reportHeaderRows_(settings, year, month, 1) + whoRow + '</thead><tbody>';
    list.forEach(function (o, i) {
      var d = ocDayOf(o);
      var period = BusinessService.onCallPeriod_(o.time);
      h += '<tr><td><div class="oc-claim-blk" style="border-bottom:1px dashed var(--border);padding:10px 0;font-size:14px;line-height:1.9">' +
        '<div style="margin-bottom:3px"><b>' + (i + 1) + '.</b> วัน เดือน ปี <span class="oc-uline">' + d + ' ' + TH_M[month] + ' ' + year + '</span> &nbsp; เวลา <b class="oc-uline">' + (o.time || '............') + '</b> น.' +
        ' &nbsp; ' + periodCheckbox_(period === 'd0', '00.00-04.00') + periodCheckbox_(period === 'd1', '04.01-08.00') + '</div>' +
        '<div style="margin-bottom:3px">ชื่อผู้ป่วย <span class="oc-uline">' + (o.name || '......................................') + '</span> &nbsp; HN <span class="oc-uline">' + (o.hn || '............') + '</span></div>' +
        '<div style="margin-bottom:3px">ส่วนที่ตรวจ/LAB ที่ตรวจ <span class="oc-uline">' + ((o.labs || []).join(', ') || '......................................') + '</span></div>' +
        '<div>หน่วยงานที่ส่งตรวจ <span class="oc-uline">' + (o.unit || 'ER/IPD') + '</span></div></div></td></tr>';
    });
    return h + '</tbody></table>';
  }

  /* สถิติเวรดึก On Call หลายมิติ จากข้อมูลที่บันทึกจริง (วันที่/เวลา/เจ้าหน้าที่/HN/LAB/หน่วยงาน)
     — ทุกตารางใช้ .rep-tbl เดิมเพื่อให้หน้าตา/การพิมพ์เหมือนรายงานอื่นในระบบ (mirror ของ repOcStats ใน lib/reportService.js) */
  function repOcStats_(oncall, people, year, month) {
    function ocDayOf(o) {
      var dt = new Date(o.date);
      return (dt.getFullYear() === year - 543 && dt.getMonth() === month) ? dt.getDate() : null;
    }
    var list = oncall.filter(function (o) { return ocDayOf(o); });
    if (!list.length) return '<div style="padding:20px;color:var(--mut)">ยังไม่มีข้อมูล On Call เดือนนี้</div>';

    function pct(n, total) { return total ? (n * 100 / total).toFixed(1) + '%' : '-'; }
    /* แถบสัดส่วนเป็นอักขระ █ แทน div สี — เพราะรายงานนี้ถูกฝังลงไฟล์ exportExcel/exportWord ตรงๆ
       ซึ่ง Excel/Word ไม่ render div ซ้อนใน cell และไม่รู้จัก var(--...) (แถบจะหายทั้งแถบ)
       อักขระบล็อกสี literal แสดงผลเหมือนกันทั้งหน้าเว็บและไฟล์ export */
    function bar(n, max) {
      var w = max ? Math.max(1, Math.round(n * 20 / max)) : 0;
      var s = '';
      for (var i = 0; i < w; i++) s += '█';
      return '<span style="color:#138577;font-size:10px;letter-spacing:1px">' + s + '</span>';
    }
    function section(title) { return '<div style="font-weight:700;font-size:13px;margin:16px 0 6px">' + title + '</div>'; }
    function countTable(counts, colName, total) {
      var keys = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
      var max = keys.length ? counts[keys[0]] : 0;
      var t = '<div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th style="width:36px">ลำดับ</th><th>' + colName + '</th><th style="width:70px">จำนวน</th><th style="width:70px">ร้อยละ</th><th style="width:30%">สัดส่วน</th></tr></thead><tbody>';
      keys.forEach(function (k, i) {
        t += '<tr><td class="c">' + (i + 1) + '</td><td class="l">' + k + '</td><td class="c">' + counts[k] + '</td><td class="c">' + pct(counts[k], total) + '</td><td>' + bar(counts[k], max) + '</td></tr>';
      });
      return t + '</tbody></table></div>';
    }

    var nightsSet = {}, hnSet = {}, labCounts = {}, unitCounts = {}, dowCounts = {}, hourCounts = {};
    var perStaff = {};
    var totalLabs = 0;
    var periodCounts = { d0: 0, d1: 0 };
    var DOW_TH = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
    list.forEach(function (o) {
      var d = ocDayOf(o);
      nightsSet[d] = true;
      if (o.hn) hnSet[o.hn] = true;
      (o.labs || []).forEach(function (lab) {
        var k = String(lab).trim();
        if (!k) return;
        labCounts[k] = (labCounts[k] || 0) + 1;
        totalLabs++;
      });
      var unit = (o.unit || 'ไม่ระบุ').trim() || 'ไม่ระบุ';
      unitCounts[unit] = (unitCounts[unit] || 0) + 1;
      periodCounts[BusinessService.onCallPeriod_(o.time)]++;
      var dow = DOW_TH[new Date(year - 543, month, d).getDay()];
      dowCounts[dow] = (dowCounts[dow] || 0) + 1;
      var hh = parseInt(String(o.time || '').replace('.', ':').split(':')[0], 10);
      var hh2 = ('0' + hh).slice(-2);
      var hourKey = isNaN(hh) ? 'ไม่ระบุ' : (hh2 + '.00-' + hh2 + '.59 น.');
      hourCounts[hourKey] = (hourCounts[hourKey] || 0) + 1;
      if (!perStaff[o.pid]) perStaff[o.pid] = { cases: 0, labs: 0, nights: {} };
      perStaff[o.pid].cases++;
      perStaff[o.pid].labs += (o.labs || []).length;
      perStaff[o.pid].nights[d] = true;
    });
    var totalCases = list.length;
    var nights = Object.keys(nightsSet).length;

    var h = section('1. ภาพรวมประจำเดือน');
    h += '<div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th>จำนวนครั้งที่บันทึก (ราย)</th><th>จำนวนคืนที่มีการตรวจ</th><th>ผู้ป่วยไม่ซ้ำ (HN)</th><th>รายการ LAB รวม</th><th>เฉลี่ยราย/คืน</th><th>เฉลี่ย LAB/ราย</th></tr></thead><tbody><tr>' +
      '<td class="c"><b>' + totalCases + '</b></td><td class="c">' + nights + '</td><td class="c">' + Object.keys(hnSet).length + '</td><td class="c">' + totalLabs + '</td>' +
      '<td class="c">' + (nights ? (totalCases / nights).toFixed(1) : '-') + '</td><td class="c">' + (totalCases ? (totalLabs / totalCases).toFixed(1) : '-') + '</td></tr></tbody></table></div>';

    h += section('2. จำแนกตามช่วงเวลา');
    h += countTable({ '00.00-04.00 น.': periodCounts.d0, '04.01-08.00 น.': periodCounts.d1 }, 'ช่วงเวลา', totalCases);

    h += section('3. รายการ LAB ที่ตรวจ (เรียงตามความถี่)');
    h += Object.keys(labCounts).length ? countTable(labCounts, 'รายการตรวจ', totalLabs) : '<div style="color:var(--mut)">ไม่มีการบันทึกรายการ LAB</div>';

    h += section('4. จำแนกตามหน่วยงานที่ส่งตรวจ');
    h += countTable(unitCounts, 'หน่วยงาน', totalCases);

    h += section('5. จำแนกตามเจ้าหน้าที่');
    h += '<div class="rep-tbl-wrap"><table class="rep-tbl"><thead><tr><th>เจ้าหน้าที่</th><th style="width:80px">คืนที่ on call</th><th style="width:80px">จำนวนราย</th><th style="width:80px">รายการ LAB</th><th style="width:90px">เฉลี่ยราย/คืน</th></tr></thead><tbody>';
    Object.keys(perStaff).sort(function (a, b) { return perStaff[b].cases - perStaff[a].cases; }).forEach(function (sPid) {
      var st = perStaff[sPid];
      var per = people.filter(function (p) { return p.id === sPid; })[0];
      var n = Object.keys(st.nights).length;
      h += '<tr><td class="l">' + (per ? fullN_(per) : sPid) + '</td><td class="c">' + n + '</td><td class="c">' + st.cases + '</td><td class="c">' + st.labs + '</td><td class="c">' + (n ? (st.cases / n).toFixed(1) : '-') + '</td></tr>';
    });
    h += '</tbody></table></div>';

    h += section('6. จำแนกตามวันในสัปดาห์');
    h += countTable(dowCounts, 'วัน', totalCases);

    h += section('7. จำแนกตามชั่วโมงที่บันทึก');
    h += countTable(hourCounts, 'ช่วงชั่วโมง', totalCases);

    return h;
  }

  var REPORT_TITLES = {
    otsheet: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ  เวรเช้าบ่าย',
    otsheetb1: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ เวรเสริมบ่าย',
    otsheetb1la: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ 16.00-20.00 (ผู้ช่วยห้องปฏิบัติการ)',
    otsheetb1mt: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ 16.00-20.00 (นักเทคนิคการแพทย์)',
    otsheetd: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ  เวรดึก On call',
    otsheetall: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ (รวมทุกเวร)',
    nsheet: 'บัญชีลงเวลาการปฏิบัติงานนอกเวลาราชการ เวรคลินิกนอกเวลา 2',
    pay: 'หลักฐานการจ่ายเงินค่าตอบแทนปฏิบัติงานนอกเวลาราชการและในวันหยุดราชการ',
    payLandscape: 'หลักฐานการจ่ายเงินค่าตอบแทนปฏิบัติงานนอกเวลาราชการและในวันหยุดราชการ',
    payForm: 'หลักฐานการเบิกจ่ายเงินตอบแทนการปฏิบัติงานนอกเวลาราชการ',
    payFormPortrait: 'หลักฐานการเบิกจ่ายเงินตอบแทนการปฏิบัติงานนอกเวลาราชการ',
    payGrid: 'หลักฐานการเบิกจ่ายเงินตอบแทนการปฏิบัติงานนอกเวลาราชการ',
    payGridOncall: 'หลักฐานการเบิกจ่ายเงินตอบแทนการปฏิบัติงานนอกเวลาราชการ (เวรดึก On call)',
    payperson: 'หลักฐานการจ่ายเงิน (รายบุคคล)',
    shiftsummary: 'สรุปเวรรายบุคคล',
    teamoverview: 'ภาพรวมการขึ้นเวรทั้งทีม',
    ocrec: 'แบบบันทึกขอเบิกเงินนอกเวลาราชการ On Call',
    occlaim: 'แบบบันทึกขอเบิกเงินนอกเวลาราชการ On Call',
    ocstats: 'รายงานสถิติการตรวจ LAB เวรดึก On Call'
  };

  /** Ported from renderRep() dispatcher (2703-2731). */
  function renderReport(kind, year, month, pid) {
    var settings = DataService.getSettings();
    var people = sortByGroupPriority_(DataService.getActivePeople());
    var rateOvr = DataService.getRateOverrides();
    var rates = DataService.getRates();
    var stations = BusinessService.rotateStationsForMonth_(DataService.getStations(), year, month);
    var header = reportHeader_(settings, year, month);

    if (kind === 'ocrec') {
      return { title: titleFor_(settings, kind), html: header + repOcRec_(pid || 'all', DataService.getOnCallRecords(year, month), people, year, month, settings) };
    }
    if (kind === 'occlaim') {
      return { title: titleFor_(settings, kind), html: repOcClaim_(pid, DataService.getOnCallRecords(year, month), people, year, month, settings) };
    }
    if (kind === 'ocstats') {
      return { title: titleFor_(settings, kind), html: header + repOcStats_(DataService.getOnCallRecords(year, month), people, year, month) };
    }
    if (kind === 'otsheetd') {
      return { title: titleFor_(settings, kind), html: repOTD_(year, month, DataService.getOnCallRecords(year, month), people, settings) };
    }
    if (kind === 'otsheetall') {
      var oncallAll = DataService.getOnCallRecords(year, month);
      var calAll = BusinessService.loadCalendar(year, month);
      var hasCal = calAll.status && calAll.status !== 'none';
      var wlAll = hasCal ? BusinessService.calculateWorkload(year, month) : null;
      return { title: titleFor_(settings, kind), html: repOTAll_(hasCal ? wlAll.people : [], people, year, month, hasCal ? calAll : null, oncallAll, settings) };
    }

    var calendar = BusinessService.loadCalendar(year, month);
    if (!calendar.status || calendar.status === 'none') {
      return { title: titleFor_(settings, kind), html: header + '<div style="padding:30px;text-align:center;color:var(--mut)">ยังไม่มีตารางเวร — สร้างก่อน</div>' };
    }
    var workload = BusinessService.calculateWorkload(year, month);
    var r = workload.byPerson;
    if (kind === 'otsheet') return { title: titleFor_(settings, kind), html: repOT_(workload, year, month, calendar.assign, calendar.N, settings, calendar.holidays) };
    if (kind === 'otsheetb1') return { title: titleFor_(settings, kind), html: repOTB1_(workload, year, month, calendar.laB, calendar.N, settings) };
    if (kind === 'otsheetb1la') return { title: titleFor_(settings, kind), html: repOTB1ByRole_(workload, year, month, calendar.laB, calendar.N, settings, 'LA') };
    if (kind === 'otsheetb1mt') return { title: titleFor_(settings, kind), html: repOTB1ByRole_(workload, year, month, calendar.laB, calendar.N, settings, 'MT') };
    if (kind === 'nsheet') return { title: titleFor_(settings, kind), html: repN_(workload, year, month, calendar.clinicMt, calendar.clinicLa, calendar.N, settings) };
    if (kind === 'pay') return { title: titleFor_(settings, 'pay'), html: '<div class="pay-portrait">' + repPay_(r, people, rateOvr, rates, settings, year, month) + '</div>' };
    if (kind === 'payLandscape') return { title: titleFor_(settings, 'payLandscape'), html: '<div class="pay-landscape">' + repPay_(r, people, rateOvr, rates, settings, year, month) + '</div>' };
    if (kind === 'payForm') return { title: titleFor_(settings, 'payForm'), html: '<div class="pay-form">' + repPayForm_(r, people, rateOvr, rates, settings, year, month, calendar.holidays) + '</div>' };
    if (kind === 'payFormPortrait') return { title: titleFor_(settings, 'payFormPortrait'), html: '<div class="pay-form pay-form-portrait">' + repPayForm_(r, people, rateOvr, rates, settings, year, month, calendar.holidays, 'payFormPortrait') + '</div>' };
    if (kind === 'payGrid' || kind === 'payGridOncall') return { title: titleFor_(settings, kind), html: '<div class="pay-form pay-grid">' + repPayGrid_(r, people, rateOvr, rates, settings, year, month, calendar.holidays, calendar.N, kind) + '</div>' };
    if (kind === 'payperson') return { title: titleFor_(settings, kind), html: header + repPayPerson_(r, pid, people, rateOvr, rates, settings) };
    if (kind === 'shiftsummary') return { title: titleFor_(settings, kind), html: header + repShiftSummary_(r, pid, people, rateOvr, rates, settings, stations, year, month) };
    if (kind === 'teamoverview') return { title: titleFor_(settings, kind), html: header + repTeamOverview_(r, people, rateOvr, rates, year, month) };
    throw new Error('ไม่รู้จักประเภทรายงาน: ' + kind);
  }

  /**
   * exportExcel(kind, year, month, pid) — ported from exportExcel() (line 3150).
   * Original built an .xls-mime HTML blob client-side from #repBody.innerHTML;
   * here the server renders the same HTML and returns it base64-encoded so the
   * frontend can recreate the identical Blob-download (dl()) behavior.
   */
  /* CSS ขั้นต่ำที่ Excel/Word เข้าใจ ฝังลงไฟล์ export ให้หน้าตาใกล้หน้าเว็บ — ปกติ report.html พึ่งคลาส
     .rep-tbl ฯลฯ จาก stylesheet ของแอปซึ่งไม่ได้ติดไปกับไฟล์ ตารางเลยออกมาไม่มีเส้นขอบ/หัวตารางไม่เด่น */
  var EXPORT_CSS = '<style>table{border-collapse:collapse}th,td{border:1px solid #999;padding:4px 8px;font-family:"TH Sarabun New","Sarabun",sans-serif;font-size:14px}th{background:#F5F3EE;font-weight:bold;text-align:center}td.l{text-align:left}td.c{text-align:center}td.r{text-align:right}' +
    /* ตารางครอบบล็อก on-call (รายละเอียด) เป็นแค่โครงให้หัวรายงานซ้ำทุกหน้า ไม่ใช่ตารางข้อมูล — ไม่ต้องมีเส้น/พื้นหลัง */
    '.oc-claim-tbl th,.oc-claim-tbl td{border:none;background:none;text-align:left}</style>';

  function exportExcel(kind, year, month, pid) {
    var report = renderReport(kind, year, month, pid);
    var html = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8">' + EXPORT_CSS + '</head><body>' + report.html + '</body></html>';
    var settings = DataService.getSettings();
    var fname = 'รายงาน_' + kind + '_' + TH_M[month] + year + '.xls';
    return {
      filename: fname,
      mimeType: 'application/vnd.ms-excel',
      base64: Utilities.base64Encode('﻿' + html, Utilities.Charset.UTF_8)
    };
  }

  function exportWord(kind, year, month, pid) {
    var report = renderReport(kind, year, month, pid);
    var html = '<html xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8">' + EXPORT_CSS + '</head><body>' + report.html + '</body></html>';
    var fname = 'รายงาน_' + kind + '_' + TH_M[month] + year + '.doc';
    return {
      filename: fname,
      mimeType: 'application/msword',
      base64: Utilities.base64Encode('﻿' + html, Utilities.Charset.UTF_8)
    };
  }

  /* ---------------- New reports (additive, do not replace originals) ---------------- */

  function monthlySummary(year, month) {
    var calendar = BusinessService.loadCalendar(year, month);
    var workload = BusinessService.calculateWorkload(year, month);
    return {
      year: year, month: month, N: calendar.N, status: calendar.status,
      holidays: calendar.holidays.length, ruleViolations: calendar.ruleViolations.length,
      totalMoney: Object.keys(workload.money).reduce(function (s, k) { return s + workload.money[k]; }, 0)
    };
  }

  function workloadAnalysis(year, month) {
    var workload = BusinessService.calculateWorkload(year, month);
    return workload.people.map(function (p) {
      var d = workload.byPerson[p.id];
      var totalDays = ['ch', 'b', 'b1', 'n', 'n1', 'd'].reduce(function (s, k) { return s + (d[k] || []).length; }, 0);
      return { pid: p.id, name: fullN_(p), role: p.role, totalDays: totalDays, money: workload.money[p.id] };
    });
  }

  function ruleViolationReport(year, month) {
    return DataService.getRuleViolations(year, month);
  }

  return {
    renderReport: renderReport,
    exportExcel: exportExcel,
    exportWord: exportWord,
    monthlySummary: monthlySummary,
    workloadAnalysis: workloadAnalysis,
    ruleViolationReport: ruleViolationReport
  };
})();
